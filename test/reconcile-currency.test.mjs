// Post-load currency checks that read what QBO holds rather than what the
// workbook says about itself: estimate and sub-customer currencies, a record
// with no currency at all, the realized FX QBO actually posted, and where.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  expectedRealizedFx,
  ledgerPostings,
  reconcile,
} from "../nimbusstack/full-load/reconcile-postload.mjs";

const sheet = (header, ...rows) => [header, ...rows];
const FEATURES = { multiCurrency: true, homeCurrency: "USD", currencies: ["USD", "CAD"] };

// A CAD customer with a Job and an estimate, one CAD invoice paid a month
// later at a higher rate (a gain), one CAD bill paid at a higher rate (a loss).
function workbook() {
  return {
    "01A_Currencies": sheet(["Code", "Name", "IsHomeCurrency"], ["USD", "US Dollar", "1"], ["CAD", "Canadian Dollar", "0"]),
    "01B_ExchangeRates": sheet(
      ["Currency", "Month", "AsOfDate", "RateToUSD"],
      ["CAD", "2026-01", "2026-01-01", "0.73"],
      ["CAD", "2026-02", "2026-02-01", "0.74"],
      ["CAD", "2026-03", "2026-03-01", "0.75"]
    ),
    "01_Accounts": sheet(["ExternalId", "Name", "AccountType", "CurrencyRef"], ["ACC-7100", "Exchange Gain or Loss", "Other Expense", "USD"]),
    "05_Vendors": sheet(["ExternalId", "DisplayName", "CurrencyRef"], ["VEND-CAD", "Maple Supply", "CAD"]),
    "07_Customers": sheet(["ExternalId", "DisplayName", "CurrencyRef"], ["CUST-CAD", "Maple Ltd", "CAD"]),
    "08_SubCustomers": sheet(["ExternalId", "DisplayName", "ParentRef"], ["SUB-CAD", "Maple Ltd - East", "CUST-CAD"]),
    "09_Estimates": sheet(["ExternalId", "DocNumber", "CustomerRef", "TxnDate"], ["EST-CAD", "EST-1", "CUST-CAD", "2026-01-20"]),
    "11_Invoices": sheet(
      ["ExternalId", "DocNumber", "CustomerRef", "TxnDate", "CurrencyRef", "ExchangeRate"],
      ["INV-CAD", "INV-1", "CUST-CAD", "2026-01-10", "CAD", "0.73"]
    ),
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "LinkedInvoiceExternalId", "PaymentRefNum", "CurrencyRef", "ExchangeRate"],
      ["PAY-CAD", "CUST-CAD", "100", "INV-CAD", "562556.0", "CAD", "0.74"]
    ),
    "17_Bills": sheet(["ExternalId", "DocNumber", "VendorRef", "CurrencyRef", "ExchangeRate"], ["BILL-CAD", "BILL-1", "VEND-CAD", "CAD", "0.74"]),
    "19_BillPayments": sheet(
      ["ExternalId", "VendorRef", "TotalAmt", "LinkedBillExternalId", "CurrencyRef", "ExchangeRate"],
      ["BP-CAD", "VEND-CAD", "50", "BILL-CAD", "CAD", "0.75"]
    ),
    // Covers only the full invoice payment, as the real sheet does.
    _FXSummary: sheet(["InvoiceExternalId", "PaymentExternalId", "RealizedFX_USD"], ["INV-CAD", "PAY-CAD", "1"]),
    _Reconciliation: sheet(["Metric", "Value", "Notes"], ["Realized FX gain/(loss)", "1", ""]),
  };
}

const idMap = {
  "ACC-7100": { qbo_id: "7100", type: "Account" },
  "VEND-CAD": { qbo_id: "20", type: "Vendor" },
  "CUST-CAD": { qbo_id: "30", type: "Customer" },
  "SUB-CAD": { qbo_id: "31", type: "Customer" },
  "EST-CAD": { qbo_id: "40", type: "Estimate" },
  "INV-CAD": { qbo_id: "50", type: "Invoice" },
  "PAY-CAD": { qbo_id: "60", type: "Payment" },
  "BILL-CAD": { qbo_id: "70", type: "Bill" },
  "BP-CAD": { qbo_id: "80", type: "BillPayment" },
};

const CAD = { value: "CAD" };
function qbo(overrides = {}) {
  const records = {
    Account: [{ Id: "7100", Name: "Exchange Gain or Loss", CurrencyRef: { value: "USD" } }],
    Vendor: [{ Id: "20", DisplayName: "Maple Supply", CurrencyRef: CAD }],
    Customer: [
      { Id: "30", DisplayName: "Maple Ltd", CurrencyRef: CAD },
      { Id: "31", DisplayName: "Maple Ltd - East", CurrencyRef: CAD, Job: true },
    ],
    Estimate: [{ Id: "40", CurrencyRef: CAD, ExchangeRate: 0.73, Line: [] }],
    Invoice: [{ Id: "50", CurrencyRef: CAD, ExchangeRate: 0.73, Line: [] }],
    Payment: [{ Id: "60", CurrencyRef: CAD, ExchangeRate: 0.74, TotalAmt: 100, PaymentRefNum: "562556", Line: [{ LinkedTxn: [{ TxnId: "50", TxnType: "Invoice" }] }] }],
    Bill: [{ Id: "70", CurrencyRef: CAD, ExchangeRate: 0.74, Line: [] }],
    BillPayment: [{ Id: "80", CurrencyRef: CAD, ExchangeRate: 0.75, TotalAmt: 50, Line: [{ LinkedTxn: [{ TxnId: "70", TxnType: "Bill" }] }] }],
    ...overrides,
  };
  return new Map(Object.entries(records).map(([type, list]) => [type, new Map(list.map((r) => [String(r.Id), r]))]));
}

// Gain of 1.00 on the payment (74.00 - 73.00), loss of 0.50 on the bill
// payment (37.00 - 37.50). Gains post negative to an expense account.
const POSTINGS = [
  { accountId: "7100", accountName: "Exchange Gain or Loss", txnType: "Payment", txnId: "60", amount: -1 },
  { accountId: "7100", accountName: "Exchange Gain or Loss", txnType: "Bill Payment (Check)", txnId: "80", amount: 0.5 },
];

const run = (opts = {}) =>
  reconcile({ wb: workbook(), idMap, byType: qbo(opts.qbo), capabilities: {}, fxPostings: "fxPostings" in opts ? opts.fxPostings : POSTINGS }).report;
const find = (report, name) => report.checks.find((check) => check.name === name);

test("expected realized FX covers partial and bill payments, gains positive", () => {
  assert.deepEqual(
    expectedRealizedFx(workbook(), FEATURES).map((s) => [s.externalId, s.type, s.expected]),
    [["PAY-CAD", "Payment", 1], ["BP-CAD", "BillPayment", -0.5]]
  );
});

test("a correct load passes every currency check", () => {
  const report = run();
  for (const name of [
    "records are in the currency they were sent in",
    "foreign records kept their exchange rate",
    "each foreign settlement posted its realized FX",
    "realized FX posted by QBO matches the settlements",
    "realized FX is posted to the workbook's FX account",
    "15_Payments reference numbers landed",
  ]) {
    assert.equal(find(report, name)?.pass, true, name);
  }
});

// The live failure: the estimate took its customer's currency and rate 1.
test("an estimate QBO stored at rate 1 is caught", () => {
  const report = run({ qbo: { Estimate: [{ Id: "40", CurrencyRef: CAD, ExchangeRate: 1, Line: [] }] } });
  const rates = find(report, "foreign records kept their exchange rate");
  assert.equal(rates.pass, false);
  assert.deepEqual(rates.samples, ["09_Estimates EST-CAD: sent rate 0.73, QBO holds 1"]);
});

test("a sub-customer in the wrong currency is caught although its sheet has no CurrencyRef", () => {
  const report = run({ qbo: { Customer: [
    { Id: "30", CurrencyRef: CAD },
    { Id: "31", CurrencyRef: { value: "USD" }, Job: true },
  ] } });
  assert.deepEqual(find(report, "records are in the currency they were sent in").samples, [
    "08_SubCustomers SUB-CAD: expected CAD, QBO holds USD",
  ]);
});

// It used to pass: the comparison ran only when QBO returned some currency.
test("a record QBO holds with no currency fails rather than passing", () => {
  const report = run({ qbo: { Vendor: [{ Id: "20", DisplayName: "Maple Supply" }] } });
  const check = find(report, "records are in the currency they were sent in");
  assert.equal(check.pass, false);
  assert.deepEqual(check.samples, ["05_Vendors VEND-CAD: expected CAD, QBO holds no currency"]);
});

test("a settlement QBO posted no FX for is named", () => {
  const report = run({ fxPostings: [POSTINGS[0]] });
  const each = find(report, "each foreign settlement posted its realized FX");
  assert.equal(each.pass, false);
  assert.deepEqual(each.samples, ["19_BillPayments BP-CAD (CAD): expected -0.50, QBO posted 0.00"]);
  assert.equal(find(report, "realized FX posted by QBO matches the settlements").pass, false);
});

// _FXSummary's target omits the bill payment, so a correct QBO disagrees
// with it. The check judges QBO against the settlements and says why the
// workbook's figure differs.
test("the workbook's _FXSummary target is explained, not used", () => {
  const total = find(run(), "realized FX posted by QBO matches the settlements");
  assert.equal(total.pass, true);
  assert.equal(total.expected, 0.5);
  assert.match(total.detail, /_Reconciliation states 1\.00 from _FXSummary, which leaves out 0 partial payment\(s\) and 1 bill payment\(s\)/);
});

test("FX posted to an account other than the workbook's is reported", () => {
  const elsewhere = POSTINGS.map((p) => ({ ...p, accountId: "94", accountName: "Exchange Gain or Loss-1" }));
  const where = find(run({ fxPostings: elsewhere }), "realized FX is posted to the workbook's FX account");
  assert.equal(where.pass, false);
  assert.match(where.detail, /2 posting\(s\) in Exchange Gain or Loss-1, not in ACC-7100/);
});

test("offline callers that fetch no ledger get no FX checks", () => {
  const report = run({ fxPostings: undefined });
  assert.equal(find(report, "realized FX posted by QBO matches the settlements"), undefined);
});

test("a reference number QBO still holds with the float's .0 fails", () => {
  const report = run({ qbo: { Payment: [{ Id: "60", CurrencyRef: CAD, ExchangeRate: 0.74, PaymentRefNum: "562556.0", Line: [] }] } });
  assert.deepEqual(find(report, "15_Payments reference numbers landed").samples, ["PAY-CAD: expected 562556, QBO has 562556.0"]);
});

// The shape QBO's GeneralLedger report returns: columns keyed by ColKey, a
// Beginning Balance row with no transaction, the transaction id on the type.
test("ledger postings are read by column key and skip balance rows", () => {
  const col = (title, key) => ({ ColTitle: title, MetaData: [{ Name: "ColKey", Value: key }] });
  const report = {
    Columns: { Column: [col("Date", "tx_date"), col("Transaction Type", "txn_type"), col("Amount", "subt_nat_home_amount")] },
    Rows: { Row: [{
      Header: { ColData: [{ value: "Exchange Gain or Loss-1", id: "94" }] },
      Rows: { Row: [
        { ColData: [{ value: "Beginning Balance" }, { value: "" }, { value: "" }] },
        { ColData: [{ value: "2026-02-10" }, { value: "Payment", id: "60" }, { value: "-1.00" }] },
        { ColData: [{ value: "2026-01-10" }, { value: "Invoice", id: "50" }, { value: ".01" }] },
      ] },
    }] },
  };
  assert.deepEqual(ledgerPostings(report, { Id: "94", Name: "Exchange Gain or Loss-1" }), [
    { accountId: "94", accountName: "Exchange Gain or Loss-1", txnType: "Payment", txnId: "60", amount: -1 },
    { accountId: "94", accountName: "Exchange Gain or Loss-1", txnType: "Invoice", txnId: "50", amount: 0.01 },
  ]);
});
