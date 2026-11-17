import assert from "node:assert/strict";
import test from "node:test";
import {
  checkExtends,
  datasetChangeVerdict,
  recordsOf,
  sharedRecords,
  taintedRecords,
  timelineEnd,
} from "../nimbusstack/full-load/dataset-subset.mjs";

const sheet = (header, ...rows) => [header, ...rows];

// The same invoice as the plain workbook writes it.
const plain = () => ({
  "11_Invoices": sheet(["ExternalId", "CustomerRef", "TxnDate", "TotalAmt"], ["INV-1", "CUST-1", "2026-01-02", "10"]),
  "12_Invoice_Lines": sheet(["InvoiceExternalId", "LineNum", "ItemRef", "Amount"], ["INV-1", "1", "ITEM-1", "10"]),
});

// ...and as a multicurrency workbook writes it, months later on the calendar.
const spelledOut = () => ({
  "11_Invoices": sheet(
    ["ExternalId", "CustomerRef", "TxnDate", "TotalAmt", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
    ["INV-1", "CUST-1", "2026-08-30", "10.0", "USD", "1", "10"]
  ),
  "12_Invoice_Lines": sheet(["InvoiceExternalId", "LineNum", "ItemRef", "Amount"], ["INV-1", "1", "ITEM-1", "10"]),
});

test("dates, spelled-out defaults and float residue do not make a different record", () => {
  const result = checkExtends(plain(), spelledOut());
  assert.deepEqual(result, { ok: true, checked: 1, problems: [] });
});

test("a different amount, another currency or an extra line is a different record", () => {
  const amount = spelledOut();
  amount["11_Invoices"][1][3] = "12";
  assert.match(checkExtends(plain(), amount).problems[0], /INV-1: TotalAmt 10 vs 12/);

  const currency = spelledOut();
  currency["11_Invoices"][1][4] = "CAD";
  assert.match(checkExtends(plain(), currency).problems[0], /CurrencyRef USD vs CAD/);

  const lines = spelledOut();
  lines["12_Invoice_Lines"].push(["INV-1", "2", "ITEM-30", "400"]);
  assert.match(checkExtends(plain(), lines).problems[0], /1 line\(s\) vs 2/);
});

test("a record the full workbook does not have is reported", () => {
  const full = spelledOut();
  full["11_Invoices"].splice(1, 1);
  assert.deepEqual(checkExtends(plain(), full).problems, ["11_Invoices INV-1: not in the full workbook"]);
});

test("item-based lines are not account-based ones, however the column is spelled", () => {
  const bills = (lineType) => ({
    "17_Bills": sheet(["ExternalId", "VendorRef"], ["BILL-1", "VEND-1"]),
    "18_Bill_Lines": sheet(
      ["BillExternalId", "LineNum", "ExpenseAccountRef", "Amount", ...(lineType ? ["LineType"] : [])],
      ["BILL-1", "1", "ACC-5000", "7", ...(lineType ? [lineType] : [])]
    ),
  });
  assert.equal(checkExtends(bills(), bills("AccountBased")).ok, true);
  assert.equal(checkExtends(bills(), bills("ItemBased")).ok, false);
});

// One small company carrying both worlds: hardware sold on INV-2, paid by
// PAY-2, swept by DEP-1; and a Canadian customer with a job of its own.
function mixedCompany() {
  return {
    "01_Accounts": sheet(
      ["ExternalId", "Name", "AccountType", "AccountSubType", "CurrencyRef"],
      ["ACC-1000", "Checking", "Bank", "Checking", "USD"],
      ["ACC-1400", "Inventory Asset", "Other Current Asset", "Inventory", "USD"],
      ["ACC-4150", "Hardware Revenue", "Income", "SalesOfProductIncome", "USD"],
      ["ACC-1020", "CAD Operating", "Bank", "Checking", "CAD"]
    ),
    "04_Items": sheet(
      ["ExternalId", "Name", "Type", "IncomeAccountRef", "AssetAccountRef", "TrackQtyOnHand"],
      ["ITEM-1", "Support", "Service", "ACC-4000", "", "0"],
      ["ITEM-30", "Gateway", "Inventory", "ACC-4150", "ACC-1400", "1"]
    ),
    "07_Customers": sheet(
      ["ExternalId", "DisplayName", "CurrencyRef"],
      ["CUST-1", "Globex", "USD"],
      ["CUST-CAD", "Maple Ltd", "CAD"]
    ),
    "08_SubCustomers": sheet(["ExternalId", "DisplayName", "ParentRef"], ["SUB-1", "Maple Ltd:Job", "CUST-CAD"]),
    "11_Invoices": sheet(
      ["ExternalId", "CustomerRef", "CurrencyRef"],
      ["INV-1", "CUST-1", "USD"],
      ["INV-2", "CUST-1", "USD"],
      ["INV-3", "CUST-CAD", "CAD"]
    ),
    "12_Invoice_Lines": sheet(
      ["InvoiceExternalId", "LineNum", "ItemRef", "Amount"],
      ["INV-1", "1", "ITEM-1", "10"],
      ["INV-2", "1", "ITEM-30", "400"],
      ["INV-3", "1", "ITEM-1", "20"]
    ),
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "LinkedInvoiceExternalId", "TotalAmt"],
      ["PAY-1", "CUST-1", "INV-1", "10"],
      ["PAY-2", "CUST-1", "INV-2", "400"]
    ),
    "27_Deposits": sheet(["ExternalId", "DepositToAccountRef"], ["DEP-1", "ACC-1000"]),
    "28_Deposit_Lines": sheet(
      ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "Amount"],
      ["DEP-1", "1", "Payment", "PAY-2", "400"]
    ),
  };
}

test("taint follows references: the stock sale, its payment and the deposit sweeping it", () => {
  const tainted = taintedRecords(mixedCompany());
  for (const id of ["ITEM-30", "ACC-1400", "ACC-4150", "INV-2", "PAY-2", "DEP-1"]) {
    assert.ok(tainted.get(id)?.has("inventory"), `${id} should be inventory`);
  }
  for (const id of ["ITEM-1", "ACC-1000", "CUST-1", "INV-1", "PAY-1"]) {
    assert.equal(tainted.has(id), false, `${id} should be clean`);
  }
});

test("a foreign party taints its own transactions and its sub-customers", () => {
  const tainted = taintedRecords(mixedCompany());
  for (const id of ["ACC-1020", "CUST-CAD", "SUB-1", "INV-3"]) {
    assert.ok(tainted.get(id)?.has("foreign currency"), `${id} should be foreign`);
  }
});

test("the shared pool holds what every workbook has, identically and untainted", () => {
  const other = mixedCompany();
  other["12_Invoice_Lines"][1][3] = "11"; // INV-1 differs in the second workbook
  const shared = sharedRecords([mixedCompany(), other]);
  assert.deepEqual([...shared.get("11_Invoices")], []);
  assert.deepEqual([...shared.get("15_Payments")], ["PAY-1"]);
  assert.deepEqual([...shared.get("07_Customers")], ["CUST-1"]);
  assert.deepEqual([...shared.get("04_Items")], ["ITEM-1"]);
});

test("lines are compared in LineNum order, whatever order the sheet holds them in", () => {
  const ordered = plain();
  ordered["12_Invoice_Lines"].push(["INV-1", "2", "ITEM-2", "5"]);
  const reversed = plain();
  reversed["12_Invoice_Lines"].splice(1, 0, ["INV-1", "2", "ITEM-2", "5"]);
  assert.equal(recordsOf(ordered).get("11_Invoices").get("INV-1").signature, recordsOf(reversed).get("11_Invoices").get("INV-1").signature);
});

// ── May this ID map be used with this workbook? ─────────────────────────────

const starter = { workbook: plain(), fingerprint: { hash: "starter", count: 1 } };

test("the same dataset, or a first load, needs no verdict", () => {
  assert.deepEqual(datasetChangeVerdict({ saved: undefined, current: { hash: "x" } }), { allowed: true, changed: false });
  assert.deepEqual(datasetChangeVerdict({ saved: { hash: "x" }, current: { hash: "x" } }), { allowed: true, changed: false });
});

test("a full workbook holding every starter record may go on top of a starter map", () => {
  const verdict = datasetChangeVerdict({ saved: { hash: "starter" }, current: { hash: "full" }, starter, workbook: spelledOut() });
  assert.deepEqual(verdict, { allowed: true, changed: true, extendsStarter: true, checked: 1 });
});

test("a workbook that changes a starter record may not", () => {
  const changed = spelledOut();
  changed["11_Invoices"][1][3] = "99";
  const verdict = datasetChangeVerdict({ saved: { hash: "starter" }, current: { hash: "full" }, starter, workbook: changed });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.fromStarter, true);
  assert.match(verdict.problems[0], /TotalAmt 10 vs 99/);
});

test("a map from any other dataset, or from a starter rebuilt since, is refused", () => {
  assert.deepEqual(
    datasetChangeVerdict({ saved: { hash: "other" }, current: { hash: "full" }, starter, workbook: spelledOut() }),
    { allowed: false, changed: true }
  );
  assert.deepEqual(
    datasetChangeVerdict({ saved: { hash: "old-starter" }, current: { hash: "full" }, starter, workbook: spelledOut() }),
    { allowed: false, changed: true }
  );
  assert.deepEqual(
    datasetChangeVerdict({ saved: { hash: "starter" }, current: { hash: "full" }, starter: undefined, workbook: spelledOut() }),
    { allowed: false, changed: true }
  );
});

test("the timeline end is read from its _ReadMe row", () => {
  assert.equal(timelineEnd({ _ReadMe: [["Title"], ["Purpose", "x"], ["Timeline end", "2026-10-09"]] }), "2026-10-09");
  assert.equal(timelineEnd({ _ReadMe: [["Title"]] }), undefined);
  assert.equal(timelineEnd({}), undefined);
});
