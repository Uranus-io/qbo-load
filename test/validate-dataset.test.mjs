import assert from "node:assert/strict";
import test from "node:test";
import { validateWorkbook } from "../nimbusstack/full-load/validate-dataset.mjs";

import { METRICS } from "../nimbusstack/full-load/reconciliation-metrics.mjs";
import { goodWorkbook, sheet } from "./helpers/workbook-fixture.mjs";

const find = (results, name) => results.find((r) => r.name === name);

test("a schema-conformant workbook passes every check", () => {
  const results = validateWorkbook(goodWorkbook());
  const failures = results.filter((r) => !r.pass);
  assert.deepEqual(failures.map((f) => `${f.name}: ${f.detail}`), []);
});

test("a missing sheet is reported and stops further checks", () => {
  const wb = goodWorkbook();
  delete wb["12_Invoice_Lines"];
  const results = validateWorkbook(wb);
  const check = find(results, "required sheets present");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /missing sheet: 12_Invoice_Lines/);
});

test("a renamed column is caught before any QBO call", () => {
  const wb = goodWorkbook();
  wb["07_Customers"] = sheet(["ExternalId", "Name"], ["CUST-1", "Globex"]);
  const check = find(validateWorkbook(wb), "required columns present");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /07_Customers: missing column "DisplayName"/);
});

// id_map.json is a flat global map keyed on ExternalId, so a collision
// between two sheets silently merges two records into one mapping.
test("an ExternalId reused across sheets is caught", () => {
  const wb = goodWorkbook();
  wb["05_Vendors"] = sheet(["ExternalId", "DisplayName"], ["CUST-1", "Acme"]);
  const check = find(validateWorkbook(wb), "ExternalIds are globally unique");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /"CUST-1" appears in both 05_Vendors and 07_Customers/);
});

test("a reference to a nonexistent row is caught", () => {
  const wb = goodWorkbook();
  wb["11_Invoices"] = sheet(["ExternalId", "CustomerRef", "TxnDate"], ["INV-1", "CUST-NOPE", "2026-01-02"]);
  const check = find(validateWorkbook(wb), "every reference resolves");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /INV-1 -> "CUST-NOPE" does not exist/);
});

test("line rows pointing at a missing parent are caught", () => {
  const wb = goodWorkbook();
  wb["12_Invoice_Lines"] = sheet(["InvoiceExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"], ["INV-GONE", "ITEM-1", "1", "10", "10"]);
  const results = validateWorkbook(wb);
  assert.equal(find(results, "no orphaned line rows").pass, false);
  assert.equal(find(results, "every parent has line rows").pass, false);
});

test("a missing reconciliation metric is caught", () => {
  const wb = goodWorkbook();
  wb._Reconciliation = sheet(["Metric", "Value"], ["Total invoiced (12_Invoice_Lines)", "0"]);
  const check = find(validateWorkbook(wb), "_Reconciliation metrics present");
  assert.equal(check.pass, false);
  assert.equal(check.detail, "1/18 matched");
});

// Excel date serials would load as garbage without failing anything.
test("dates that are not ISO strings are caught", () => {
  const wb = goodWorkbook();
  wb["11_Invoices"] = sheet(["ExternalId", "CustomerRef", "TxnDate"], ["INV-1", "CUST-1", "45678"]);
  const check = find(validateWorkbook(wb), "dates are ISO strings");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /TxnDate="45678" is not YYYY-MM-DD/);
});

// QBO enforces one namespace across Customer, Vendor and Employee.
test("a DisplayName reused across people entities is caught", () => {
  const wb = goodWorkbook();
  wb["05_Vendors"] = sheet(["ExternalId", "DisplayName"], ["VEND-1", "Globex"]);
  const check = find(validateWorkbook(wb), "DisplayNames unique across people entities");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /"Globex" in both 05_Vendors and 07_Customers/);
});

// A second workbook measured the same things under different names ("Total
// payments" vs "Total customer payments", "Bills" vs "Total billed by
// vendors", "JE debits" with no sheet suffix) and was rejected outright. The
// labels are prose for humans; the metric is what it measures.
test("metrics are matched by meaning, not by exact label", () => {
  const wb = goodWorkbook();
  wb._Reconciliation = sheet(
    ["Metric", "Value"],
    ["Total invoiced (12_Invoice_Lines)", "1"],
    ["Total payments (15_Payments)", "2"],
    ["Open AR (invoiced - payments)", "3"],
    ["Credit memos (14_CreditMemo_Lines)", "4"],
    ["Sales receipts (16_SalesReceipts)", "5"],
    ["Bills (18_Bill_Lines)", "6"],
    ["Bill payments (19_BillPayments)", "7"],
    ["Open AP", "8"],
    ["Expenses (20_Expenses)", "9"],
    ["JE debits", "10"],
    ["JE credits", "11"],
    ["JE out-of-balance", "0"],
    // The six added types, worded as the extended workbook words them —
    // terser than the canonical labels, and two of them wording that the
    // looser rules would happily have claimed.
    ["Purchase orders open (24)", "12"],
    ["Vendor credits (26)", "13"],
    ["Deposits (27)", "14"],
    ["Transfers (29)", "15"],
    ["CC payments (30)", "16"],
    ["Refund receipts (31)", "17"]
  );
  const check = find(validateWorkbook(wb), "_Reconciliation metrics present");
  assert.equal(check.pass, true, check.samples.join("; "));
  assert.equal(check.detail, "18/18 matched");
});

test("two rows measuring the same metric are reported, not silently collapsed", () => {
  const wb = goodWorkbook();
  wb._Reconciliation = sheet(
    ["Metric", "Value"],
    ...METRICS.map((m) => [m.label, "0"]),
    ["Total customer payments (duplicate)", "999"]
  );
  const check = find(validateWorkbook(wb), "_Reconciliation metrics present");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /two rows map to the same metric/);
});

test("rows no check uses are reported but do not fail the workbook", () => {
  const wb = goodWorkbook();
  wb._Reconciliation = sheet(
    ["Metric", "Value"],
    ...METRICS.map((m) => [m.label, "0"]),
    ["Headcount at year end", "42"]
  );
  const results = validateWorkbook(wb);
  assert.equal(find(results, "_Reconciliation metrics present").pass, true);
  const extra = find(results, "_Reconciliation extra rows");
  assert.equal(extra.pass, true);
  assert.match(extra.samples[0], /ignored: "Headcount at year end"/);
});

// The check had to be added three times before it said what to DO about the
// failure. Naming the candidate parents turns the report into an instruction.
test("a contra-asset account without a parent names the accounts it could use", () => {
  const wb = goodWorkbook();
  wb["01_Accounts"] = sheet(
    ["ExternalId", "Name", "AccountType", "AccountSubType", "ParentRef"],
    ["ACC-1", "Checking", "Bank", "Checking", ""],
    ["ACC-1500", "Computer Equipment", "Fixed Asset", "FurnitureAndFixtures", ""],
    ["ACC-1510", "Furniture & Fixtures", "Fixed Asset", "FurnitureAndFixtures", ""],
    ["ACC-1590", "Accumulated Depreciation", "Fixed Asset", "AccumulatedDepreciation", ""]
  );
  const check = find(validateWorkbook(wb), "contra-asset accounts have a parent");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /ACC-1590/);
  assert.match(check.samples[0], /set ParentRef to one of: ACC-1500 \(Computer Equipment\), ACC-1510 \(Furniture & Fixtures\)/);
  // The contra-asset account must never be offered as its own parent.
  assert.ok(!/ACC-1590 \(Accumulated/.test(check.samples[0].split("Fix:")[1]));
});

test("a missing ParentRef column is called out, not just the empty value", () => {
  const wb = goodWorkbook();
  wb["01_Accounts"] = sheet(
    ["ExternalId", "Name", "AccountType", "AccountSubType"],
    ["ACC-1500", "Computer Equipment", "Fixed Asset", "FurnitureAndFixtures"],
    ["ACC-1590", "Accumulated Depreciation", "Fixed Asset", "AccumulatedDepreciation"]
  );
  const check = find(validateWorkbook(wb), "contra-asset accounts have a parent");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /01_Accounts has no ParentRef column — add one/);
});

test("a contra-asset account that already has a parent passes", () => {
  const wb = goodWorkbook();
  wb["01_Accounts"] = sheet(
    ["ExternalId", "Name", "AccountType", "AccountSubType", "ParentRef"],
    ["ACC-1500", "Computer Equipment", "Fixed Asset", "FurnitureAndFixtures", ""],
    ["ACC-1590", "Accumulated Depreciation", "Fixed Asset", "AccumulatedDepreciation", "ACC-1500"]
  );
  assert.equal(find(validateWorkbook(wb), "contra-asset accounts have a parent").pass, true);
});

// A deposit line is one of exactly two things and the builder branches on
// which. Neither column can be required outright, so a line naming neither
// would pass every other check — the reference probe only inspects values
// that are PRESENT — and then post an AccountRef of undefined that QBO
// rejects mid-load.
test("a deposit line naming neither a sweep nor an account is caught", () => {
  const wb = goodWorkbook();
  wb["28_Deposit_Lines"] = sheet(
    ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "AccountRef", "Amount"],
    ["DEP-1", "1", "", "", "", "10"]
  );
  const check = find(validateWorkbook(wb), "deposit lines sweep or post, not both");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /names neither a transaction to sweep nor an account/);
});

// Naming both is ambiguous rather than impossible: the sweep wins in the
// builder and the account is discarded without a word.
test("a deposit line naming both a sweep and an account is caught", () => {
  const wb = goodWorkbook();
  wb["28_Deposit_Lines"] = sheet(
    ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "AccountRef", "Amount"],
    ["DEP-1", "1", "Payment", "PAY-1", "ACC-1", "10"]
  );
  const check = find(validateWorkbook(wb), "deposit lines sweep or post, not both");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /names both/);
});

// QBO needs to be told WHICH kind of transaction is being swept.
test("a sweep line with no LinkedTxnType is caught", () => {
  const wb = goodWorkbook();
  wb["28_Deposit_Lines"] = sheet(
    ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "AccountRef", "Amount"],
    ["DEP-1", "1", "", "PAY-1", "", "10"]
  );
  const check = find(validateWorkbook(wb), "deposit lines sweep or post, not both");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /no LinkedTxnType/);
});

// ── Inventory items ───────────────────────────────────────────────────────
// 04_Items only requires ExternalId/Name/Type, so before this check a
// workbook whose Inventory rows left the stock columns blank validated
// clean and then failed mid-load — 8 items rejected, 300 invoice lines
// referencing them unable to build.

const INVENTORY_HEADER = [
  "ExternalId", "Name", "Type", "IncomeAccountRef",
  "QtyOnHand", "InvStartDate", "AssetAccountRef", "ExpenseAccountRef",
];
const INVENTORY_ROW = ["ITEM-2", "Gateway", "Inventory", "ACC-1", "21", "2025-07-01", "ACC-1", "ACC-1"];
const inventoryCheck = (results) => find(results, "inventory items carry their stock fields");

test("a service-only workbook is not asked about stock fields at all", () => {
  assert.equal(inventoryCheck(validateWorkbook(goodWorkbook())), undefined);
});

test("a complete inventory row passes", () => {
  const wb = goodWorkbook();
  wb["04_Items"] = sheet(INVENTORY_HEADER, ["ITEM-1", "Widget", "Service", "ACC-1", "", "", "", ""], INVENTORY_ROW);
  assert.equal(inventoryCheck(validateWorkbook(wb)).pass, true);
});

test("an inventory row with blank stock fields fails, naming the row and the columns", () => {
  const wb = goodWorkbook();
  wb["04_Items"] = sheet(
    INVENTORY_HEADER,
    ["ITEM-1", "Widget", "Service", "ACC-1", "", "", "", ""],
    ["ITEM-2", "Gateway", "Inventory", "ACC-1", "21", "", "", "ACC-1"]
  );
  const check = inventoryCheck(validateWorkbook(wb));
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /ITEM-2 \(Gateway\) is missing InvStartDate, AssetAccountRef/);
});

// The Base_Clean_Extended workbook's shape: no inventory columns at all. A
// dataset that adds Inventory rows to it must add the columns too.
test("inventory rows in a workbook with no stock columns name the missing columns", () => {
  const wb = goodWorkbook();
  wb["04_Items"] = sheet(
    ["ExternalId", "Name", "Type", "IncomeAccountRef"],
    ["ITEM-1", "Widget", "Service", "ACC-1"],
    ["ITEM-2", "Gateway", "Inventory", "ACC-1"]
  );
  const check = inventoryCheck(validateWorkbook(wb));
  assert.equal(check.pass, false);
  assert.match(check.detail, /04_Items has no QtyOnHand, InvStartDate, AssetAccountRef, ExpenseAccountRef column/);
});

// ── Inventory account types ─────────────────────────────────────────────
// QBO takes any Income account on a Service item but demands
// Income/SalesOfProductIncome on an Inventory one, and says so only at load
// time, as error 6430. Eight items and everything referencing them were
// lost to a workbook that pointed hardware at the same revenue account as
// its services.
const INVENTORY_ACCOUNTS = sheet(
  ["ExternalId", "Name", "AccountType", "AccountSubType", "ParentRef"],
  ["ACC-1", "Checking", "Bank", "Checking", ""],
  ["ACC-INC", "Hardware Revenue", "Income", "SalesOfProductIncome", ""],
  ["ACC-SVC", "Service Revenue", "Income", "ServiceFeeIncome", ""],
  ["ACC-ASSET", "Inventory Asset", "Other Current Asset", "Inventory", ""],
  ["ACC-COGS", "COGS", "Cost of Goods Sold", "SuppliesMaterialsCogs", ""]
);
const accountCheck = (results) => find(results, "inventory items point at accounts QBO accepts");
const withInventory = (incomeRef) => {
  const wb = goodWorkbook();
  wb["01_Accounts"] = INVENTORY_ACCOUNTS;
  wb["04_Items"] = sheet(
    INVENTORY_HEADER,
    ["ITEM-1", "Widget", "Service", "ACC-SVC", "", "", "", ""],
    ["ITEM-2", "Gateway", "Inventory", incomeRef, "21", "2025-07-01", "ACC-ASSET", "ACC-COGS"]
  );
  return wb;
};

test("a service-only workbook is not asked about inventory account types", () => {
  assert.equal(accountCheck(validateWorkbook(goodWorkbook())), undefined);
});

test("inventory items on a product-income account pass", () => {
  assert.equal(accountCheck(validateWorkbook(withInventory("ACC-INC"))).pass, true);
});

test("inventory items on a service-income account fail, naming what QBO wants", () => {
  const check = accountCheck(validateWorkbook(withInventory("ACC-SVC")));
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /ITEM-2 .*IncomeAccountRef=ACC-SVC is Income\/ServiceFeeIncome/);
  assert.match(check.samples[0], /SalesOfProductIncome/);
});

// A broken reference and a blank field are other checks' business; this one
// must not double-report them.
test("a blank or dangling account reference is left to the checks that own it", () => {
  const wb = withInventory("");
  assert.equal(accountCheck(validateWorkbook(wb)).pass, true);
  const dangling = withInventory("ACC-NOPE");
  assert.equal(accountCheck(validateWorkbook(dangling)).pass, true);
});

// ── Expense line shapes ─────────────────────────────────────────────────
const lineCheck = (results) => find(results, "expense lines carry what their LineType needs");

test("a workbook with no LineType column is not asked about line shapes", () => {
  assert.equal(lineCheck(validateWorkbook(goodWorkbook())), undefined);
});

test("account-based and item-based lines each pass in their own shape", () => {
  const wb = goodWorkbook();
  wb["18_Bill_Lines"] = sheet(
    ["BillExternalId", "LineNum", "ExpenseAccountRef", "Amount", "LineType", "ItemRef", "Qty", "UnitCost"],
    ["BILL-1", "1", "ACC-1", "7", "AccountBased", "", "", ""],
    ["BILL-1", "2", "", "10", "ItemBased", "ITEM-1", "2", "5"]
  );
  assert.equal(lineCheck(validateWorkbook(wb)).pass, true);
});

test("an item-based line with no item is caught before QBO sees it", () => {
  const wb = goodWorkbook();
  wb["18_Bill_Lines"] = sheet(
    ["BillExternalId", "LineNum", "ExpenseAccountRef", "Amount", "LineType", "ItemRef", "Qty", "UnitCost"],
    ["BILL-1", "1", "", "10", "ItemBased", "", "", ""]
  );
  const check = lineCheck(validateWorkbook(wb));
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /18_Bill_Lines: BILL-1 line 1 is ItemBased but ItemRef, Qty, UnitCost are blank/);
});

test("an account-based line with no account is caught too", () => {
  const wb = goodWorkbook();
  wb["18_Bill_Lines"] = sheet(
    ["BillExternalId", "LineNum", "ExpenseAccountRef", "Amount", "LineType", "ItemRef", "Qty", "UnitCost"],
    ["BILL-1", "1", "", "10", "AccountBased", "", "", ""]
  );
  const check = lineCheck(validateWorkbook(wb));
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /ExpenseAccountRef is blank/);
});

test("an unknown LineType is reported rather than assumed", () => {
  const wb = goodWorkbook();
  wb["18_Bill_Lines"] = sheet(
    ["BillExternalId", "LineNum", "ExpenseAccountRef", "Amount", "LineType", "ItemRef", "Qty", "UnitCost"],
    ["BILL-1", "1", "ACC-1", "10", "Whatever", "", "", ""]
  );
  const check = lineCheck(validateWorkbook(wb));
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /unknown LineType "Whatever"/);
});

// A blank LineType means what every pre-inventory workbook meant.
test("a blank LineType is treated as account-based", () => {
  const wb = goodWorkbook();
  wb["18_Bill_Lines"] = sheet(
    ["BillExternalId", "LineNum", "ExpenseAccountRef", "Amount", "LineType", "ItemRef", "Qty", "UnitCost"],
    ["BILL-1", "1", "ACC-1", "10", "", "", "", ""]
  );
  assert.equal(lineCheck(validateWorkbook(wb)).pass, true);
});
