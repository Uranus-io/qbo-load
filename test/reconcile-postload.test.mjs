import assert from "node:assert/strict";
import test from "node:test";
import { reconcile } from "../nimbusstack/full-load/reconcile-postload.mjs";

const sheet = (header, ...rows) => [header, ...rows];

// A miniature version of the real load: two invoices (one classed and
// located, one deliberately blank), one customer with a multi-address email.
function workbook() {
  return {
    "11_Invoices": sheet(
      ["ExternalId", "DocNumber", "TxnDate", "CustomerRef", "ClassRef", "LocationRef", "TotalAmt"],
      ["INV-1", "INV-1", "2026-01-05", "CUST-1", "CLASS-1", "LOC-1", "100"],
      ["INV-2", "INV-2", "2026-01-06", "CUST-1", "", "", "50"]
    ),
    "12_Invoice_Lines": sheet(
      ["InvoiceExternalId", "LineNum", "ItemRef", "Qty", "UnitPrice", "Amount"],
      ["INV-1", "1", "ITEM-1", "1", "100", "100"],
      ["INV-2", "1", "ITEM-1", "1", "50", "50"]
    ),
    "07_Customers": sheet(
      ["ExternalId", "DisplayName", "PrimaryEmailAddr", "PrimaryPhone"],
      ["CUST-1", "Smith Roth", "kevin@smithroth.com;billing@smithroth.com", "555-0100"]
    ),
    "03A_Classes": sheet(["ExternalId", "Name"], ["CLASS-1", "Enterprise"]),
    "03B_Locations": sheet(["ExternalId", "Name"], ["LOC-1", "West"]),
    _Reconciliation: sheet(
      ["Metric", "Value", "Notes"],
      ["Total invoiced (12_Invoice_Lines)", "150", ""]
    ),
  };
}

const idMap = {
  "INV-1": { qbo_id: "1001", type: "Invoice" },
  "INV-2": { qbo_id: "1002", type: "Invoice" },
  "CUST-1": { qbo_id: "2001", type: "Customer" },
  "CLASS-1": { qbo_id: "3001", type: "Class" },
  "LOC-1": { qbo_id: "4001", type: "Department" },
};

// Builds the byType index the reconciler consumes, letting each test state
// exactly what QBO stored.
function qboIndex({ invoice1, customer1 }) {
  return new Map([
    ["Invoice", new Map([
      ["1001", invoice1],
      ["1002", { Id: "1002", DocNumber: "INV-2", TotalAmt: 50, Line: [{ DetailType: "SalesItemLineDetail", Amount: 50, SalesItemLineDetail: {} }] }],
    ])],
    ["Customer", new Map([["2001", customer1]])],
    ["Class", new Map([["3001", { Id: "3001", Name: "Enterprise" }]])],
    ["Department", new Map([["4001", { Id: "4001", Name: "West" }]])],
  ]);
}

const HEALTHY_INVOICE = {
  Id: "1001", DocNumber: "INV-1", TotalAmt: 100,
  DepartmentRef: { value: "4001" },
  Line: [{ DetailType: "SalesItemLineDetail", Amount: 100, SalesItemLineDetail: { ClassRef: { value: "3001" } } }],
};
const HEALTHY_CUSTOMER = { Id: "2001", DisplayName: "Smith Roth", PrimaryEmailAddr: { Address: "kevin@smithroth.com" } };
const CAPABLE = { classTracking: true, classPerLine: true, classPerTxn: false, trackDepartments: true };

const find = (report, name) => report.checks.find((check) => check.name === name);

test("a correct load passes class, location and email fidelity", () => {
  const { report, classTotals, locationTotals } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "11_Invoices classes landed").pass, true);
  assert.equal(find(report, "11_Invoices locations landed").pass, true);
  assert.equal(find(report, "07_Customers emails landed").pass, true);
  // The blank second invoice is a seeded gap, counted but never a failure.
  assert.deepEqual(classTotals, { ...classTotals, expected: 1, landed: 1, seededGaps: 1 });
  assert.equal(locationTotals.seededGaps, 1);
});

// THE bug: QBO accepted the invoice, returned 200, and stored no class or
// location because the company's tracking preferences were off.
test("class and location silently dropped by QBO are caught as failures", () => {
  const stripped = {
    Id: "1001", DocNumber: "INV-1", TotalAmt: 100,
    Line: [{ DetailType: "SalesItemLineDetail", Amount: 100, SalesItemLineDetail: {} }],
  };
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: stripped, customer1: HEALTHY_CUSTOMER }),
    capabilities: { classTracking: false, classPerLine: false, classPerTxn: false, trackDepartments: false },
  });

  const classCheck = find(report, "11_Invoices classes landed");
  assert.equal(classCheck.pass, false);
  assert.match(classCheck.samples[0], /INV-1 \(source class CLASS-1\) has no class in QBO/);

  const locationCheck = find(report, "11_Invoices locations landed");
  assert.equal(locationCheck.pass, false);
  assert.match(locationCheck.samples[0], /has no location in QBO/);

  // And it names the root cause rather than only the 2 symptoms.
  const rootCause = find(report, "class tracking preference");
  assert.equal(rootCause.pass, false);
  assert.match(rootCause.detail, /per line is OFF/);
  assert.match(find(report, "location tracking preference").detail, /location tracking is OFF/);
});

test("a class that landed on the wrong QBO class is reported as wrong, not missing", () => {
  const misclassed = {
    ...HEALTHY_INVOICE,
    Line: [{ DetailType: "SalesItemLineDetail", Amount: 100, SalesItemLineDetail: { ClassRef: { value: "9999" } } }],
  };
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: misclassed, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  const check = find(report, "11_Invoices classes landed");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /expected class id 3001, QBO has 9999/);
});

// A header-level class must satisfy the check too: where QBO puts it depends
// on the company's preference, and either location is correct.
test("a header-level class counts as landed", () => {
  const headerClassed = {
    Id: "1001", DocNumber: "INV-1", TotalAmt: 100,
    ClassRef: { value: "3001" }, DepartmentRef: { value: "4001" },
    Line: [{ DetailType: "SalesItemLineDetail", Amount: 100, SalesItemLineDetail: {} }],
  };
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: headerClassed, customer1: HEALTHY_CUSTOMER }),
    capabilities: { ...CAPABLE, classPerLine: false, classPerTxn: true },
  });
  assert.equal(find(report, "11_Invoices classes landed").pass, true);
});

// The second reported bug: the multi-address cell was skipped entirely and
// QBO raised no error, so the customer landed with no email at all.
test("a customer whose email never landed is caught", () => {
  const noEmail = { Id: "2001", DisplayName: "Smith Roth" };
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: noEmail }),
    capabilities: CAPABLE,
  });
  const check = find(report, "07_Customers emails landed");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /CUST-1 source .* -> QBO has no email/);
});

test("an email stored as a different address is reported as mismatched", () => {
  const wrongEmail = { Id: "2001", DisplayName: "Smith Roth", PrimaryEmailAddr: { Address: "someone@else.com" } };
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: wrongEmail }),
    capabilities: CAPABLE,
  });
  const check = find(report, "07_Customers emails landed");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /expected kevin@smithroth.com, QBO has someone@else.com/);
});

test("unmapped source rows and mapped-but-absent QBO records both fail", () => {
  const partial = { ...idMap };
  delete partial["INV-2"];
  const { report } = reconcile({
    wb: workbook(),
    idMap: { ...partial, "INV-1": { qbo_id: "404", type: "Invoice" } },
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  const mapped = find(report, "11_Invoices mapped");
  assert.equal(mapped.pass, false);
  assert.match(mapped.samples[0], /unmapped: INV-2/);

  const present = find(report, "11_Invoices present in QBO");
  assert.equal(present.pass, false);
  assert.match(present.samples[0], /id 404 not found/);
});

test("financial totals are recomputed from QBO and compared to the workbook", () => {
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  const total = find(report, "Total invoiced (12_Invoice_Lines)");
  assert.equal(total.pass, true);
  assert.equal(total.actual, 150);
});

test("a shortfall in QBO's totals fails the money check", () => {
  const halfBilled = {
    ...HEALTHY_INVOICE,
    Line: [{ DetailType: "SalesItemLineDetail", Amount: 40, SalesItemLineDetail: { ClassRef: { value: "3001" } } }],
  };
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: halfBilled, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  const total = find(report, "Total invoiced (12_Invoice_Lines)");
  assert.equal(total.pass, false);
  assert.equal(total.actual, 90);
});

// "unmapped: ACC-1590" and "unmapped: JE-90001" look like two independent
// problems. They are one: QBO rejected the account, and the journal entry
// referencing it could not be built. The load already recorded both reasons.
test("an unmapped record reports the fault QBO returned", async () => {
  const { explainUnmapped, indexFaults } = await import("../nimbusstack/full-load/reconcile-postload.mjs");
  const faults = indexFaults([
    {
      step: "accounts-parents",
      bId: "ACC-1590",
      fault: "A business validation error has occurred while processing your request (6000): Business Validation Error: Fixed asset accounts (Accumulated Amortization, Depletion, or Depreciation) cannot be parent accounts.",
    },
  ]);
  const line = explainUnmapped("ACC-1590", faults);
  assert.match(line, /ACC-1590 — .*cannot be parent accounts/);
});

test("a record blocked by a failed dependency names the dependency", async () => {
  const { explainUnmapped, indexFaults } = await import("../nimbusstack/full-load/reconcile-postload.mjs");
  const faults = indexFaults([
    { step: "journalentries", bId: "JE-90001", fault: 'build error: No QBO id mapped for ExternalId "ACC-1590" — not created yet' },
  ]);
  assert.equal(
    explainUnmapped("JE-90001", faults),
    "unmapped: JE-90001 — blocked by ACC-1590, which never loaded"
  );
});

test("a record with no recorded fault says the step may not have run", async () => {
  const { explainUnmapped, indexFaults } = await import("../nimbusstack/full-load/reconcile-postload.mjs");
  const line = explainUnmapped("INV-9", indexFaults([]));
  assert.match(line, /no fault recorded — step may not have run/);
});

test("faults flow through reconcile into the mapping check", () => {
  const wb = workbook();
  const partial = { ...idMap };
  delete partial["INV-2"];
  const { report } = reconcile({
    wb,
    idMap: partial,
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
    faults: [{ step: "invoices", bId: "INV-2", fault: "Duplicate Document Number" }],
  });
  const check = report.checks.find((c) => c.name === "11_Invoices mapped");
  assert.equal(check.pass, false);
  assert.match(check.samples[0], /INV-2 — Duplicate Document Number/);
});

// An aggregate total off by $1,000 says nothing about WHICH record moved.
// A real edit in the QBO UI (an invoice line re-keyed as 2990 instead of
// 1990) showed up only as a wrong grand total.
test("a transaction edited in QBO is named, not just counted in the total", () => {
  const edited = {
    Id: "1001", DocNumber: "INV-1", TotalAmt: 200,
    DepartmentRef: { value: "4001" },
    Line: [{ DetailType: "SalesItemLineDetail", Amount: 200, SalesItemLineDetail: { ClassRef: { value: "3001" } } }],
  };
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: edited, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  const check = report.checks.find((c) => c.name === "11_Invoices amounts match");
  assert.equal(check.pass, false);
  assert.equal(check.detail, "1/2 match");
  assert.match(check.samples[0], /INV-1 doc=INV-1: workbook 100\.00, QBO 200\.00 \(\+100\.00\)/);
});

test("amounts matching the workbook pass", () => {
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  const check = report.checks.find((c) => c.name === "11_Invoices amounts match");
  assert.equal(check.pass, true);
  assert.equal(check.detail, "2/2 match");
});

// Payment lines are LinkedTxn applications with no DetailType, so summing
// them reads as zero — these must be compared on TotalAmt instead.
test("payments are compared on TotalAmt, not on their linked-txn lines", async () => {
  const wb = workbook();
  wb["15_Payments"] = [
    ["ExternalId", "CustomerRef", "TotalAmt"],
    ["PAY-1", "CUST-1", "100"],
  ];
  const map = { ...idMap, "PAY-1": { qbo_id: "5001", type: "Payment" } };
  const byType = qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER });
  byType.set("Payment", new Map([
    ["5001", { Id: "5001", TotalAmt: 100, Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "1001", TxnType: "Invoice" }] }] }],
  ]));

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: CAPABLE });
  const check = report.checks.find((c) => c.name === "15_Payments amounts match");
  assert.equal(check.pass, true, check.samples.join("; "));
  assert.equal(check.detail, "1/1 match");
});

// ── The six transaction types added by the extended workbook ─────────────

// Transfer and CreditCardPayment carry their value on the header Amount, with
// no TotalAmt and no Line array. Read either of them the way an Invoice is
// read and every record compares as 0.00 against a workbook that is correct —
// a whole entity type reported as lost when nothing was.
test("header-Amount transactions are compared on Amount, not TotalAmt", () => {
  const wb = {
    "29_Transfers": sheet(["ExternalId", "FromAccountRef", "ToAccountRef", "Amount"], ["TRF-1", "ACC-1", "ACC-2", "500000"]),
    "30_CreditCardPayments": sheet(["ExternalId", "BankAccountRef", "CreditCardAccountRef", "Amount"], ["CCP-1", "ACC-1", "ACC-2", "16240.55"]),
    _Reconciliation: sheet(["Metric", "Value"], ["Transfers (29)", "500000"], ["CC payments (30)", "16240.55"]),
  };
  const map = {
    "TRF-1": { qbo_id: "7001", type: "Transfer" },
    "CCP-1": { qbo_id: "8001", type: "CreditCardPayment" },
  };
  const byType = new Map([
    ["Transfer", new Map([["7001", { Id: "7001", Amount: 500000 }]])],
    // Indexed under the name the ID map records, even though QBO is queried
    // for CreditCardPaymentTxn.
    ["CreditCardPayment", new Map([["8001", { Id: "8001", Amount: 16240.55 }]])],
  ]);

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: {} });
  const amounts = report.checks.filter((c) => c.section === "Amount fidelity");
  for (const check of amounts) assert.equal(check.pass, true, `${check.name}: ${check.detail}`);

  const totals = report.checks.filter((c) => c.section === "Financial totals (QBO vs workbook)");
  assert.equal(totals.find((c) => c.name === "Transfers (29)").pass, true);
  assert.equal(totals.find((c) => c.name === "CC payments (30)").pass, true);
});

// A deposit's sweep lines are LinkedTxn applications, so summing them reads
// as zero — TotalAmt is the only meaningful figure QBO returns.
test("a deposit is compared on TotalAmt against the sum of its source lines", () => {
  const wb = {
    "27_Deposits": sheet(["ExternalId", "DepositToAccountRef", "TotalAmt"], ["DEP-1", "ACC-1", "510.36"]),
    "28_Deposit_Lines": sheet(
      ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "AccountRef", "Amount"],
      ["DEP-1", "1", "SalesReceipt", "SR-1", "", "49"],
      ["DEP-1", "2", "SalesReceipt", "SR-2", "", "49"],
      ["DEP-1", "3", "", "", "ACC-4900", "412.36"]
    ),
    _Reconciliation: sheet(["Metric", "Value"], ["Deposits (27)", "510.36"]),
  };
  const map = { "DEP-1": { qbo_id: "9001", type: "Deposit" } };
  const byType = new Map([
    ["Deposit", new Map([["9001", {
      Id: "9001",
      TotalAmt: 510.36,
      Line: [
        { Amount: 49, LinkedTxn: [{ TxnId: "1", TxnType: "SalesReceipt" }] },
        { Amount: 49, LinkedTxn: [{ TxnId: "2", TxnType: "SalesReceipt" }] },
        { Amount: 412.36, DetailType: "DepositLineDetail", DepositLineDetail: {} },
      ],
    }]])],
  ]);

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: {} });
  const amount = report.checks.find((c) => c.name === "27_Deposits amounts match");
  assert.equal(amount.pass, true, amount.detail);
  const total = report.checks.find((c) => c.name === "Deposits (27)");
  assert.equal(total.pass, true, total.detail);
});

// A deposit QBO stored short of its source is named, not just totalled.
test("a deposit that lost a line names itself", () => {
  const wb = {
    "27_Deposits": sheet(["ExternalId", "DepositToAccountRef"], ["DEP-1", "ACC-1"]),
    "28_Deposit_Lines": sheet(
      ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "AccountRef", "Amount"],
      ["DEP-1", "1", "Payment", "PAY-1", "", "913"],
      ["DEP-1", "2", "", "", "ACC-4900", "412.36"]
    ),
    _Reconciliation: sheet(["Metric", "Value"], ["Deposits (27)", "1325.36"]),
  };
  const map = { "DEP-1": { qbo_id: "9001", type: "Deposit" } };
  const byType = new Map([["Deposit", new Map([["9001", { Id: "9001", TotalAmt: 913 }]])]]);

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: {} });
  const amount = report.checks.find((c) => c.name === "27_Deposits amounts match");
  assert.equal(amount.pass, false);
  assert.match(amount.samples[0], /DEP-1.*workbook 1325\.36, QBO 913\.00/);
});

// The failure that a whole load can hide: a payment that carries the right
// amount but settles nothing, leaving the invoice open and the customer
// holding a credit. Amounts and money totals both pass on such a company.
test("a payment that applies to nothing is caught", () => {
  const wb = {
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "LinkedInvoiceExternalId"],
      ["PAY-1", "CUST-1", "100", "INV-1"],
      ["PAY-2", "CUST-1", "50", "INV-2"]
    ),
    _Reconciliation: sheet(["Metric", "Value"], ["Total payments (15_Payments)", "150"]),
  };
  const map = {
    "PAY-1": { qbo_id: "5001", type: "Payment" },
    "PAY-2": { qbo_id: "5002", type: "Payment" },
    "INV-1": { qbo_id: "1001", type: "Invoice" },
    "INV-2": { qbo_id: "1002", type: "Invoice" },
  };
  const byType = new Map([
    ["Payment", new Map([
      ["5001", { Id: "5001", TotalAmt: 100, Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "1001", TxnType: "Invoice" }] }] }],
      // Re-sent after an ambiguous failure: QBO took the cash but had nothing
      // left to apply it to, so it stored no Line at all.
      ["5002", { Id: "5002", TotalAmt: 50 }],
    ])],
  ]);

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: {} });
  const applied = report.checks.find((c) => c.name === "15_Payments applications landed");
  assert.equal(applied.pass, false);
  assert.equal(applied.detail, "1/2 applied to the right invoice");
  assert.match(applied.samples[0], /PAY-2: applies to nothing in QBO — should pay INV-2/);
  // The checks that pass regardless are exactly why this one has to exist.
  assert.equal(report.checks.find((c) => c.name === "15_Payments amounts match").pass, true);
  assert.equal(report.checks.find((c) => c.name === "Total payments (15_Payments)").pass, true);
});

test("a payment applied to the wrong invoice is distinguished from an unapplied one", () => {
  const wb = {
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "LinkedInvoiceExternalId"],
      ["PAY-1", "CUST-1", "100", "INV-1"]
    ),
  };
  const map = {
    "PAY-1": { qbo_id: "5001", type: "Payment" },
    "INV-1": { qbo_id: "1001", type: "Invoice" },
    "INV-2": { qbo_id: "1002", type: "Invoice" },
  };
  const byType = new Map([
    ["Payment", new Map([
      ["5001", { Id: "5001", TotalAmt: 100, Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "1002", TxnType: "Invoice" }] }] }],
    ])],
  ]);

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: {} });
  const applied = report.checks.find((c) => c.name === "15_Payments applications landed");
  assert.equal(applied.pass, false);
  assert.match(applied.samples[0], /applies to Invoice 1002, should pay INV-1 \(1001\)/);
});

// A source row with no linked invoice is unapplied on purpose and must not
// be counted as a failure — the workbook seeds those deliberately.
test("a payment the workbook leaves unlinked is not a failure", () => {
  const wb = {
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "LinkedInvoiceExternalId"],
      ["PAY-1", "CUST-1", "100", ""]
    ),
  };
  const map = { "PAY-1": { qbo_id: "5001", type: "Payment" } };
  const byType = new Map([["Payment", new Map([["5001", { Id: "5001", TotalAmt: 100 }]])]]);

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: {} });
  assert.equal(report.checks.find((c) => c.name === "15_Payments applications landed"), undefined);
});

test("bill payments are checked against the bill they name", () => {
  const wb = {
    "19_BillPayments": sheet(
      ["ExternalId", "VendorRef", "TotalAmt", "LinkedBillExternalId"],
      ["BP-1", "VEND-1", "500", "BILL-1"]
    ),
  };
  const map = {
    "BP-1": { qbo_id: "6001", type: "BillPayment" },
    "BILL-1": { qbo_id: "7001", type: "Bill" },
  };
  const byType = new Map([
    ["BillPayment", new Map([["6001", { Id: "6001", TotalAmt: 500 }]])],
  ]);

  const { report } = reconcile({ wb, idMap: map, byType, capabilities: {} });
  const applied = report.checks.find((c) => c.name === "19_BillPayments applications landed");
  assert.equal(applied.pass, false);
  assert.match(applied.samples[0], /BP-1: applies to nothing in QBO — should pay BILL-1/);
});

// ── Inventory fidelity ──────────────────────────────────────────────────
// The failure this section exists for: a stock purchase posted as an
// account-based expense line has exactly the right amount, so every total
// reconciles while quantity on hand never moves. Only quantity catches it.
function inventoryWorkbook() {
  const wb = workbook();
  wb["04_Items"] = sheet(
    ["ExternalId", "Name", "Type", "QtyOnHand", "PurchaseCost"],
    ["ITEM-1", "Consulting", "Service", "", ""],
    ["ITEM-30", "Edge Gateway", "Inventory", "21", "845"]
  );
  wb._InventoryLedger = sheet(
    ["ItemRef", "Item", "Date", "Event", "QtyIn", "QtyOut", "Balance"],
    ["ITEM-30", "Edge Gateway", "2025-07-01", "Opening stock", "21", "0", "21"],
    ["ITEM-30", "Edge Gateway", "2025-08-28", "Month activity", "9", "0", "30"]
  );
  wb["17_Bills"] = sheet(["ExternalId", "VendorRef", "TotalAmt"], ["BILL-1", "VEND-1", "7605"]);
  wb["18_Bill_Lines"] = sheet(
    ["BillExternalId", "LineNum", "ExpenseAccountRef", "Amount", "LineType", "ItemRef", "Qty", "UnitCost"],
    ["BILL-1", "1", "", "7605", "ItemBased", "ITEM-30", "9", "845"]
  );
  wb._Reconciliation = sheet(
    ["Metric", "Value", "Notes"],
    ["Total invoiced (12_Invoice_Lines)", "150", ""],
    ["Inventory purchased (ItemBased lines)", "7605", ""]
  );
  return wb;
}

const inventoryIdMap = { ...idMap, "ITEM-30": { qbo_id: "5001", type: "Item" }, "BILL-1": { qbo_id: "6001", type: "Bill" } };

function inventoryIndex({ qtyOnHand, billLine }) {
  const index = qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER });
  index.set("Item", new Map([["5001", { Id: "5001", Name: "Edge Gateway", Type: "Inventory", QtyOnHand: qtyOnHand }]]));
  index.set("Bill", new Map([["6001", { Id: "6001", TotalAmt: 7605, Line: [billLine] }]]));
  return index;
}

const ITEM_BILL_LINE = {
  DetailType: "ItemBasedExpenseLineDetail",
  Amount: 7605,
  ItemBasedExpenseLineDetail: { ItemRef: { value: "5001" }, Qty: 9, UnitPrice: 845 },
};

test("stock that landed at the quantity the transactions imply passes", () => {
  const { report } = reconcile({
    wb: inventoryWorkbook(),
    idMap: inventoryIdMap,
    byType: inventoryIndex({ qtyOnHand: 30, billLine: ITEM_BILL_LINE }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "04_Items quantity on hand").pass, true);
  assert.equal(find(report, "no SKU oversold").pass, true);
  assert.equal(find(report, "Inventory purchased (item-based bill lines)").pass, true);
});

// The bill is worth the right amount and bought nothing: an account-based
// line carries no ItemRef, so QBO moved no stock.
test("a stock bill posted as an account-based line is caught by quantity, not by amount", () => {
  const accountLine = {
    DetailType: "AccountBasedExpenseLineDetail",
    Amount: 7605,
    AccountBasedExpenseLineDetail: { AccountRef: { value: "9001" } },
  };
  const { report } = reconcile({
    wb: inventoryWorkbook(),
    idMap: inventoryIdMap,
    byType: inventoryIndex({ qtyOnHand: 21, billLine: accountLine }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "17_Bills amounts match").pass, true);
  const quantity = find(report, "04_Items quantity on hand");
  assert.equal(quantity.pass, false);
  assert.match(quantity.samples[0], /ITEM-30 \(Edge Gateway\) on hand 21, expected 30/);
  assert.equal(find(report, "Inventory purchased (item-based bill lines)").pass, false);
});

// QBO does not fault on a sale it had no stock for; it just goes negative.
test("negative stock on hand fails", () => {
  const { report } = reconcile({
    wb: inventoryWorkbook(),
    idMap: inventoryIdMap,
    byType: inventoryIndex({ qtyOnHand: -4, billLine: ITEM_BILL_LINE }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "no SKU oversold").pass, false);
});

test("a workbook with no Inventory items gets no inventory section at all", () => {
  const { report } = reconcile({
    wb: workbook(),
    idMap,
    byType: qboIndex({ invoice1: HEALTHY_INVOICE, customer1: HEALTHY_CUSTOMER }),
    capabilities: CAPABLE,
  });
  assert.equal(report.checks.some((check) => check.section === "Inventory fidelity"), false);
});

// A class on an item-based bill line is stored exactly like one on an
// account-based line; a reader that knows only some detail types reports a
// correct load as broken.
test("a class on an item-based expense line counts as landed", () => {
  const wb = inventoryWorkbook();
  wb["17_Bills"] = sheet(["ExternalId", "VendorRef", "ClassRef", "TotalAmt"], ["BILL-1", "VEND-1", "CLASS-1", "7605"]);
  const classed = { ...ITEM_BILL_LINE, ItemBasedExpenseLineDetail: { ...ITEM_BILL_LINE.ItemBasedExpenseLineDetail, ClassRef: { value: "3001" } } };
  const { report } = reconcile({
    wb,
    idMap: inventoryIdMap,
    byType: inventoryIndex({ qtyOnHand: 30, billLine: classed }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "17_Bills classes landed").pass, true);
});

test("a class genuinely missing from an item-based line is still caught", () => {
  const wb = inventoryWorkbook();
  wb["17_Bills"] = sheet(["ExternalId", "VendorRef", "ClassRef", "TotalAmt"], ["BILL-1", "VEND-1", "CLASS-1", "7605"]);
  const { report } = reconcile({
    wb,
    idMap: inventoryIdMap,
    byType: inventoryIndex({ qtyOnHand: 30, billLine: ITEM_BILL_LINE }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "17_Bills classes landed").pass, false);
});

// The real failure this replaces: _InventoryLedger buckets by month and
// stops at its last bucket, so a credit memo dated after it restocked a unit
// in QBO that the ledger never counted. The SKU then read as a load failure
// when the load was perfect.
function restockAfterLastLedgerBucket() {
  const wb = inventoryWorkbook();
  wb["13_CreditMemos"] = sheet(
    ["ExternalId", "DocNumber", "TxnDate", "CustomerRef", "TotalAmt"],
    ["CM-1", "CM-1", "2025-10-05", "CUST-1", "1450"]
  );
  wb["14_CreditMemo_Lines"] = sheet(
    ["CreditMemoExternalId", "LineNum", "ItemRef", "Description", "Qty", "UnitPrice", "Amount"],
    ["CM-1", "1", "ITEM-30", "Edge Gateway — returned to stock", "1", "1450", "1450"]
  );
  return wb;
}

const restockIdMap = { ...inventoryIdMap, "CM-1": { qbo_id: "7001", type: "CreditMemo" } };

function restockIndex(qtyOnHand) {
  const index = inventoryIndex({ qtyOnHand, billLine: ITEM_BILL_LINE });
  index.set("CreditMemo", new Map([["7001", {
    Id: "7001", DocNumber: "CM-1", TotalAmt: 1450,
    Line: [{ DetailType: "SalesItemLineDetail", Amount: 1450, SalesItemLineDetail: { ItemRef: { value: "5001" } } }],
  }]]));
  return index;
}

test("a restock the ledger never bucketed is still expected, and QBO holding it passes", () => {
  const { report } = reconcile({
    wb: restockAfterLastLedgerBucket(),
    idMap: restockIdMap,
    // 21 opening + 9 bought + 1 returned. The ledger still says 30.
    byType: restockIndex(31),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "04_Items quantity on hand").pass, true);
});

// The ledger closes at its last bucket, so it is only answerable for the
// movements up to that date. A later restock being absent from it is the
// sheet doing its job, not lagging behind.
test("and a movement dated past the last bucket is no complaint against the ledger", () => {
  const { report } = reconcile({
    wb: restockAfterLastLedgerBucket(),
    idMap: restockIdMap,
    byType: restockIndex(31),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "_InventoryLedger agrees with the transaction sheets").pass, true);
});

// The teeth the check keeps: a bucket that miscounts the window it does
// cover, which no amount of later activity can explain away.
test("a ledger that miscounts the window it covers is still reported", () => {
  const wb = restockAfterLastLedgerBucket();
  wb._InventoryLedger = sheet(
    ["ItemRef", "Item", "Date", "Event", "QtyIn", "QtyOut", "Balance"],
    ["ITEM-30", "Edge Gateway", "2025-07-01", "Opening stock", "21", "0", "21"],
    ["ITEM-30", "Edge Gateway", "2025-08-28", "Month activity", "8", "0", "29"]
  );
  const { report } = reconcile({
    wb,
    idMap: restockIdMap,
    byType: restockIndex(31),
    capabilities: CAPABLE,
  });
  const ledgerCheck = find(report, "_InventoryLedger agrees with the transaction sheets");
  assert.equal(ledgerCheck.pass, false);
  assert.match(
    ledgerCheck.samples[0],
    /ITEM-30 \(Edge Gateway\) ledger closes at 29, its own transactions through 2025-08-28 imply 30/
  );
});

test("a ledger that matches its transactions raises no dataset complaint", () => {
  const { report } = reconcile({
    wb: inventoryWorkbook(),
    idMap: inventoryIdMap,
    byType: inventoryIndex({ qtyOnHand: 30, billLine: ITEM_BILL_LINE }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "_InventoryLedger agrees with the transaction sheets").pass, true);
});

// Non-posting by definition: QBO moves no stock for either, so neither may
// enter the expectation.
test("estimates and purchase orders do not move the expected quantity", () => {
  const wb = inventoryWorkbook();
  wb["24_PurchaseOrder_Lines"] = sheet(
    ["POExternalId", "LineNum", "Amount", "LineType", "ItemRef", "Qty", "UnitCost"],
    ["PO-1", "1", "8450", "ItemBased", "ITEM-30", "10", "845"]
  );
  wb["10_Estimate_Lines"] = sheet(
    ["EstimateExternalId", "LineNum", "ItemRef", "Qty", "UnitPrice", "Amount"],
    ["EST-1", "1", "ITEM-30", "4", "1450", "5800"]
  );
  const { report } = reconcile({
    wb,
    idMap: inventoryIdMap,
    byType: inventoryIndex({ qtyOnHand: 30, billLine: ITEM_BILL_LINE }),
    capabilities: CAPABLE,
  });
  assert.equal(find(report, "04_Items quantity on hand").pass, true);
});
