// Multicurrency: what the builders send, how a metric's basis is decided, and
// the offline checks that stand between a workbook and a QBO rejection.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as builders from "../nimbusstack/full-load/batch-builders.mjs";
import {
  CURRENCY_METRICS,
  METRICS,
  basisOf,
  mapMetrics,
  metricBasis,
} from "../nimbusstack/full-load/reconciliation-metrics.mjs";
import { computePreflight } from "../nimbusstack/full-load/reconcile-preflight.mjs";
import { validateWorkbook } from "../nimbusstack/full-load/validate-dataset.mjs";
import { goodWorkbook, multiCurrencyWorkbook } from "./helpers/workbook-fixture.mjs";

const sheet = (header, ...rows) => [header, ...rows];
const resolve = (id) => (id ? `QBO-${id}` : undefined);

const MULTI = {
  inventory: false,
  multiCurrency: true,
  homeCurrency: "USD",
  currencies: ["USD", "CAD", "EUR"],
};
const CAPABLE = {
  classTracking: true,
  classPerLine: true,
  trackDepartments: true,
  trackInventory: true,
  multiCurrency: true,
};
const ctx = (overrides = {}) => ({ caps: CAPABLE, features: MULTI, warn: () => {}, ...overrides });

// ── Builders ──────────────────────────────────────────────────────────────

test("a foreign transaction carries its currency and its rate", () => {
  const invoice = builders.buildInvoice(
    { ExternalId: "INV-1", CustomerRef: "CUST-1", CurrencyRef: "EUR", ExchangeRate: "1.0782" },
    [{ ItemRef: "ITEM-1", Amount: "100", Qty: "1", UnitPrice: "100" }],
    resolve,
    ctx()
  );
  assert.deepEqual(invoice.CurrencyRef, { value: "EUR" });
  assert.equal(invoice.ExchangeRate, 1.0782);
});

// A home-currency transaction is worth its face value by definition, and QBO
// rejects a rate that disagrees with that.
test("a home-currency transaction carries no exchange rate", () => {
  const invoice = builders.buildInvoice(
    { ExternalId: "INV-2", CustomerRef: "CUST-1", CurrencyRef: "USD", ExchangeRate: "1" },
    [{ ItemRef: "ITEM-1", Amount: "100" }],
    resolve,
    ctx()
  );
  assert.deepEqual(invoice.CurrencyRef, { value: "USD" });
  assert.equal("ExchangeRate" in invoice, false);
});

// The regression bar for the three workbooks that predate the feature.
test("a row with no CurrencyRef column produces no currency fields at all", () => {
  const invoice = builders.buildInvoice(
    { ExternalId: "INV-3", CustomerRef: "CUST-1" },
    [{ ItemRef: "ITEM-1", Amount: "100" }],
    resolve,
    ctx()
  );
  assert.equal("CurrencyRef" in invoice, false);
  assert.equal("ExchangeRate" in invoice, false);
});

// The trap this file's comment warns about: CurrencyRef holds an ISO code,
// not an ExternalId, so it must never reach the resolver.
test("the currency code is sent verbatim, never through resolve()", () => {
  const exploding = (id) => {
    if (id === "CAD") throw new Error("resolve() was called on a currency code");
    return `QBO-${id}`;
  };
  const payment = builders.buildPayment(
    { ExternalId: "PAY-1", CustomerRef: "CUST-1", TotalAmt: "100", CurrencyRef: "CAD", ExchangeRate: "0.73" },
    exploding,
    undefined,
    ctx()
  );
  assert.deepEqual(payment.CurrencyRef, { value: "CAD" });
});

test("an account takes a currency but never a rate", () => {
  const account = builders.buildAccount(
    { ExternalId: "ACC-1", Name: "EUR Operating", AccountType: "Bank", CurrencyRef: "EUR", ExchangeRate: "1.08" },
    resolve,
    undefined,
    ctx()
  );
  assert.deepEqual(account.CurrencyRef, { value: "EUR" });
  assert.equal("ExchangeRate" in account, false);
});

test("customers and vendors carry the currency they are created with", () => {
  const customer = builders.buildCustomer(
    { ExternalId: "CUST-1", DisplayName: "Acme", CurrencyRef: "CAD" }, resolve, undefined, ctx()
  );
  const vendor = builders.buildVendor(
    { ExternalId: "VEND-1", DisplayName: "Supplier", CurrencyRef: "EUR" }, resolve, undefined, ctx()
  );
  assert.deepEqual(customer.CurrencyRef, { value: "CAD" });
  assert.deepEqual(vendor.CurrencyRef, { value: "EUR" });
});

// QBO does NOT infer a Job's currency from its parent — it validates the
// field and rejects the create without it: "For sub-customers, you must
// select the same currency as their parent." This cost 13 of 149
// sub-customers on the first live multicurrency load, every one of them
// under a foreign parent.
test("a sub-customer states its parent's currency", () => {
  const sub = builders.buildSubCustomer(
    { ExternalId: "SUB-1", DisplayName: "Job", ParentRef: "CUST-1" },
    resolve,
    undefined,
    ctx({ currencyOf: (id) => (id === "CUST-1" ? "CAD" : undefined) })
  );
  assert.deepEqual(sub.CurrencyRef, { value: "CAD" });
});

// Which is why omitting it looked correct for so long: 136 of the 149 sit
// under USD parents, where the field QBO defaults to is the one we wanted.
test("a sub-customer of a single-currency workbook still sends no currency", () => {
  const sub = builders.buildSubCustomer(
    { ExternalId: "SUB-1", DisplayName: "Job", ParentRef: "CUST-1" },
    resolve,
    undefined,
    ctx({ currencyOf: () => undefined })
  );
  // Asserted on the serialized payload because that is what QBO receives:
  // an explicit `CurrencyRef: undefined` is a key JSON.stringify drops.
  assert.equal(JSON.parse(JSON.stringify(sub)).CurrencyRef, undefined);
});

// Unlike a class, which QBO accepts and silently drops, a CurrencyRef sent to
// a single-currency company fails the whole 30-item batch chunk.
test("a company without multicurrency is warned about, not worked around", () => {
  const warnings = [];
  const invoice = builders.buildInvoice(
    { ExternalId: "INV-4", CustomerRef: "CUST-1", CurrencyRef: "EUR", ExchangeRate: "1.08" },
    [{ ItemRef: "ITEM-1", Amount: "100" }],
    resolve,
    ctx({ caps: { ...CAPABLE, multiCurrency: false }, warn: (w) => warnings.push(w) })
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "currency-not-supported");
  assert.equal(warnings[0].externalId, "INV-4");
  // The field is still sent: omitting it would post the record in the wrong
  // currency, which is worse than being rejected.
  assert.deepEqual(invoice.CurrencyRef, { value: "EUR" });
});

test("builders with no context at all assume a single-currency workbook", () => {
  const invoice = builders.buildInvoice(
    { ExternalId: "INV-5", CustomerRef: "CUST-1", CurrencyRef: "USD", ExchangeRate: "1" },
    [{ ItemRef: "ITEM-1", Amount: "100" }],
    resolve
  );
  assert.deepEqual(invoice.CurrencyRef, { value: "USD" });
  assert.equal("ExchangeRate" in invoice, false);
});

// ── Metric basis ──────────────────────────────────────────────────────────

test("a label mentioning home asks for the home-currency basis", () => {
  assert.equal(metricBasis("Invoiced — home USD"), "home");
  assert.equal(metricBasis("Open AR (home USD)"), "home");
  assert.equal(metricBasis("Credit memos"), "txn");
  assert.equal(metricBasis("Total invoiced (12_Invoice_Lines)"), "txn");
});

test("home is matched as a word, not as a substring", () => {
  assert.equal(metricBasis("Homeoffice expenses"), "txn");
});

test("mapMetrics reports the basis alongside the target", () => {
  const mapped = mapMetrics([
    { Metric: "Invoiced — home USD", Value: "100" },
    { Metric: "Credit memos", Value: "5" },
  ]);
  assert.equal(basisOf(mapped, "totalInvoiced"), "home");
  assert.equal(basisOf(mapped, "creditMemos"), "txn");
  // A metric this workbook does not state defaults to face value.
  assert.equal(basisOf(mapped, "transfers"), "txn");
});

// Both of these stole an existing metric's target before they were given
// rules of their own — the failure mode reconciliation-metrics.mjs documents.
test("a foreign face value row does not steal the invoiced metric", () => {
  const mapped = mapMetrics([
    { Metric: "Invoiced — home USD", Value: "100" },
    { Metric: "Invoiced — foreign face value", Value: "20" },
  ]);
  assert.equal(mapped.duplicates.length, 0);
  assert.equal(mapped.targets.get("totalInvoiced"), 100);
  const currency = mapMetrics(
    [{ Metric: "Invoiced — foreign face value", Value: "20" }],
    CURRENCY_METRICS
  );
  assert.equal(currency.targets.get("foreignFaceValue"), 20);
});

test("an inventory purchase row does not steal the bills metric", () => {
  const mapped = mapMetrics([
    { Metric: "Bills — home USD", Value: "100" },
    { Metric: "Inventory purchased (item-based bill lines)", Value: "20" },
  ]);
  assert.equal(mapped.duplicates.length, 0);
  assert.equal(mapped.targets.get("totalBilled"), 100);
});

test("realized FX is matched however the workbook words it", () => {
  for (const label of ["Realized FX gain/(loss)", "Realised FX gain", "FX loss on settlement"]) {
    const mapped = mapMetrics([{ Metric: label, Value: "1" }], CURRENCY_METRICS);
    assert.equal(mapped.targets.has("realizedFx"), true, label);
  }
});

test("every currency metric's own label maps to exactly that metric", () => {
  for (const metric of CURRENCY_METRICS) {
    const mapped = mapMetrics([{ Metric: metric.label, Value: "1" }], CURRENCY_METRICS);
    assert.deepEqual([...mapped.targets.keys()], [metric.key], metric.label);
  }
});

// ── Preflight ─────────────────────────────────────────────────────────────

function currencyWorkbook() {
  return {
    "01A_Currencies": sheet(["Code", "IsHomeCurrency"], ["USD", "1"], ["EUR", "0"]),
    "04_Items": sheet(["ExternalId", "Type"], ["ITEM-1", "Service"]),
    "11_Invoices": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      ["INV-1", "CUST-1", "100", "USD", "1", "100"],
      ["INV-2", "CUST-2", "200", "EUR", "1.1", "220.01"]
    ),
    "12_Invoice_Lines": sheet(
      ["InvoiceExternalId", "Amount"],
      ["INV-1", "100"],
      ["INV-2", "200"]
    ),
  };
}

test("the home total is summed from the column, not recomputed", () => {
  // 200 x 1.1 is 220, but the workbook states 220.01. The column is what the
  // company will hold, so the column is what the home basis reports.
  const { computed } = computePreflight(currencyWorkbook());
  assert.equal(computed.totalInvoiced.home, 320.01);
  assert.equal(computed.totalInvoiced.txn, 300);
});

test("foreign face value counts only the non-home invoices", () => {
  const { computed } = computePreflight(currencyWorkbook());
  assert.equal(computed.foreignFaceValue.txn, 200);
});

test("a single-currency workbook reports the same number for both bases", () => {
  const wb = currencyWorkbook();
  delete wb["01A_Currencies"];
  wb["11_Invoices"] = sheet(
    ["ExternalId", "CustomerRef", "TotalAmt"],
    ["INV-1", "CUST-1", "100"],
    ["INV-2", "CUST-2", "200"]
  );
  const { computed, features } = computePreflight(wb);
  assert.equal(features.multiCurrency, false);
  assert.equal(computed.totalInvoiced.home, computed.totalInvoiced.txn);
  assert.equal(computed.foreignFaceValue, undefined);
});

test("computePreflight does not throw on a workbook missing most sheets", () => {
  const { computed } = computePreflight({ "04_Items": sheet(["ExternalId", "Type"]) });
  for (const metric of METRICS) {
    assert.equal(typeof computed[metric.key].txn, "number", metric.key);
  }
});

// ── Offline validation ────────────────────────────────────────────────────
//
// Each of these re-creates a defect these workbooks actually had, or that QBO
// actually rejects, and asserts the check names it.

function validationWorkbook(overrides = {}) {
  return { ...multiCurrencyWorkbook(), ...overrides };
}

// validateWorkbook bails out early when required sheets are missing, so these
// assertions look for the named check among whatever it managed to run.
function checkNamed(wb, name) {
  return validateWorkbook(wb).find((r) => r.name === name);
}

test("the multicurrency fixture passes every check as written", () => {
  const failures = validateWorkbook(validationWorkbook()).filter((r) => !r.pass);
  assert.deepEqual(failures.map((f) => `${f.name}: ${f.detail}`), []);
});

test("a cross-currency transfer is refused", () => {
  const wb = validationWorkbook({
    "29_Transfers": sheet(
      ["ExternalId", "FromAccountRef", "ToAccountRef", "Amount", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      ["TRF-1", "ACC-CAD", "ACC-USD", "100", "CAD", "0.73", "73"]
    ),
  });
  const check = checkNamed(wb, "transfers stay within one currency");
  assert.equal(check?.pass, false);
  assert.match(check.samples[0], /cannot cross currencies/);
});

test("a payment into a bank account of another currency is refused", () => {
  const wb = validationWorkbook({
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "DepositToAccountRef", "TxnDate", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      // A CAD customer's CAD payment landing in the USD operating account.
      ["PAY-CAD", "CUST-CAD", "100", "ACC-1", "2026-01-02", "CAD", "0.73", "73"]
    ),
  });
  const check = checkNamed(wb, "transactions match their bank account's currency");
  assert.equal(check?.pass, false);
  assert.match(check.samples[0], /ACC-1 \(Checking\) is USD/);
});

test("a transaction disagreeing with its customer's currency is refused", () => {
  const wb = validationWorkbook({
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "DepositToAccountRef", "TxnDate", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      // The customer is CAD; billing them in USD is a currency QBO will never
      // let the customer be converted to.
      ["PAY-CAD", "CUST-CAD", "100", "ACC-1", "2026-01-02", "USD", "1", "100"]
    ),
  });
  const check = checkNamed(wb, "transactions match their party's currency");
  assert.equal(check?.pass, false);
  assert.match(check.samples[0], /will not convert a party/);
});

test("a home-currency row carrying a rate other than 1 is refused", () => {
  const wb = validationWorkbook({
    "29_Transfers": sheet(
      ["ExternalId", "FromAccountRef", "ToAccountRef", "Amount", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      ["TRF-1", "ACC-USD", "ACC-USD", "100", "USD", "1.25", "125"]
    ),
  });
  const check = checkNamed(wb, "exchange rates and home totals agree");
  assert.equal(check?.pass, false);
  assert.match(check.samples[0], /not 1/);
});

// The half-cent tie that a round-then-compare check gets wrong: 3375 x 0.735
// is exactly 2480.625, and Python's round-half-to-even writes 2480.62.
test("a home total on a rounding tie is accepted whichever way it went", () => {
  for (const stated of ["2480.62", "2480.63"]) {
    const wb = validationWorkbook({
      "29_Transfers": sheet(
        ["ExternalId", "FromAccountRef", "ToAccountRef", "Amount", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
        ["TRF-1", "ACC-CAD", "ACC-CAD", "3375", "CAD", "0.735", stated]
      ),
    });
    const check = checkNamed(wb, "exchange rates and home totals agree");
    assert.equal(check?.pass, true, `HomeTotalAmt ${stated} should be accepted`);
  }
});

test("a home total that is simply wrong is still refused", () => {
  const wb = validationWorkbook({
    "29_Transfers": sheet(
      ["ExternalId", "FromAccountRef", "ToAccountRef", "Amount", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      ["TRF-1", "ACC-CAD", "ACC-CAD", "3375", "CAD", "0.735", "2490.00"]
    ),
  });
  assert.equal(checkNamed(wb, "exchange rates and home totals agree")?.pass, false);
});

test("a single-currency workbook is not given currency checks to pass", () => {
  const wb = goodWorkbook();
  for (const name of [
    "currency codes are declared",
    "transfers stay within one currency",
    "exchange rates and home totals agree",
  ]) {
    assert.equal(checkNamed(wb, name), undefined, name);
  }
});

// ── Rate drift ────────────────────────────────────────────────────────────
//
// The invariant a date-shift breaks: rates are bucketed by month, and every
// foreign transaction carries the rate for the month it falls in. Coverage
// alone does not catch a transaction that moved out from under its own rate.

test("a transaction carrying another month's rate is caught", () => {
  const wb = validationWorkbook({
    "01B_ExchangeRates": sheet(
      ["Currency", "Month", "AsOfDate", "RateToUSD"],
      ["CAD", "2026-01", "2026-01-01", "0.73"],
      ["CAD", "2026-02", "2026-02-01", "0.75"]
    ),
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "DepositToAccountRef", "TxnDate", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      // Dated February, but holding January's rate — the shape a day-shift
      // of a monthly rate table produces.
      ["PAY-CAD", "CUST-CAD", "100", "ACC-CAD", "2026-02-10", "CAD", "0.73", "73"]
    ),
  });
  const check = checkNamed(wb, "transactions carry their own month's rate");
  assert.equal(check?.pass, false);
  assert.match(check.samples[0], /carries 0\.73, but CAD in 2026-02 is 0\.75/);
});

test("a transaction on its own month's rate passes", () => {
  assert.equal(checkNamed(validationWorkbook(), "transactions carry their own month's rate")?.pass, true);
});

test("a single-currency workbook is not asked about rate drift", () => {
  assert.equal(checkNamed(goodWorkbook(), "transactions carry their own month's rate"), undefined);
});

// ── Deposit sweeps ────────────────────────────────────────────────────────
//
// A sweep deposits the WHOLE swept transaction (TxnLineId "0"), so the line's
// Amount is an assertion about what that record is worth rather than an
// instruction. QBO contradicts a wrong one silently.

function depositWorkbook(lineAmount, paymentTotal) {
  return {
    ...multiCurrencyWorkbook(),
    "15_Payments": sheet(
      ["ExternalId", "CustomerRef", "TotalAmt", "DepositToAccountRef", "TxnDate", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      ["PAY-1", "CUST-1", paymentTotal, "ACC-UF", "2026-01-02", "USD", "1", paymentTotal]
    ),
    "27_Deposits": sheet(["ExternalId", "DepositToAccountRef", "TxnDate"], ["DEP-1", "ACC-1", "2026-01-06"]),
    "28_Deposit_Lines": sheet(
      ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "AccountRef", "Amount"],
      ["DEP-1", "1", "Payment", "PAY-1", "", lineAmount]
    ),
  };
}

test("a sweep line claiming less than the record it sweeps is caught", () => {
  const check = checkNamed(depositWorkbook("814", "4664"), "deposit sweeps match what they sweep");
  assert.equal(check?.pass, false);
  assert.match(check.samples[0], /sweeps PAY-1 for 814, but PAY-1 is worth 4664/);
});

test("a sweep line that agrees with its source passes", () => {
  assert.equal(checkNamed(depositWorkbook("814", "814"), "deposit sweeps match what they sweep")?.pass, true);
});

// ── Estimates: currency and rate from the workbook, not from QBO ──────────
//
// 09_Estimates has no CurrencyRef or ExchangeRate column. QBO took each
// estimate's currency from its customer and then stored rate 1, with the
// company's rate table already in place — so the loader states both.
const RATES = (code, date) => ({ "CAD|2026-01": 0.73, "EUR|2026-03": 1.1095 })[`${code}|${String(date).slice(0, 7)}`];

test("a foreign customer's estimate states the customer's currency and its month's rate", () => {
  const estimate = builders.buildEstimate(
    { ExternalId: "EST-1", CustomerRef: "CUST-CAD", TxnDate: "2026-01-15" },
    [{ ItemRef: "ITEM-1", Amount: "100", Qty: "1", UnitPrice: "100" }],
    resolve,
    ctx({ currencyOf: (id) => (id === "CUST-CAD" ? "CAD" : undefined), rateFor: RATES })
  );
  assert.deepEqual(estimate.CurrencyRef, { value: "CAD" });
  assert.equal(estimate.ExchangeRate, 0.73);
});

test("a home-currency customer's estimate carries its currency and no rate", () => {
  const estimate = builders.buildEstimate(
    { ExternalId: "EST-2", CustomerRef: "CUST-1", TxnDate: "2026-01-15" },
    [{ ItemRef: "ITEM-1", Amount: "100" }],
    resolve,
    ctx({ currencyOf: () => "USD", rateFor: RATES })
  );
  assert.deepEqual(estimate.CurrencyRef, { value: "USD" });
  assert.equal("ExchangeRate" in estimate, false);
});

test("a single-currency estimate sends no currency fields at all", () => {
  const estimate = builders.buildEstimate(
    { ExternalId: "EST-3", CustomerRef: "CUST-1", TxnDate: "2026-01-15" },
    [{ ItemRef: "ITEM-1", Amount: "100" }],
    resolve,
    ctx({ features: undefined, currencyOf: () => undefined })
  );
  const sent = JSON.parse(JSON.stringify(estimate));
  assert.equal("CurrencyRef" in sent, false);
  assert.equal("ExchangeRate" in sent, false);
});

test("an estimate in a month the rate table lacks is warned about, not guessed", () => {
  const warnings = [];
  const estimate = builders.buildEstimate(
    { ExternalId: "EST-4", CustomerRef: "CUST-CAD", TxnDate: "2026-07-01" },
    [{ ItemRef: "ITEM-1", Amount: "100" }],
    resolve,
    ctx({ currencyOf: () => "CAD", rateFor: RATES, warn: (w) => warnings.push(w) })
  );
  assert.deepEqual(estimate.CurrencyRef, { value: "CAD" });
  assert.equal(JSON.parse(JSON.stringify(estimate)).ExchangeRate, undefined);
  assert.deepEqual(warnings.map((w) => w.code), ["estimate-rate-missing"]);
});

test("the validator flags a foreign estimate whose month has no rate", () => {
  const wb = multiCurrencyWorkbook();
  wb["09_Estimates"] = sheet(
    ["ExternalId", "CustomerRef", "TxnDate"],
    ["EST-1", "CUST-1", "2026-01-01"],
    ["EST-CAD", "CUST-CAD", "2026-02-10"]
  );
  wb["10_Estimate_Lines"] = sheet(
    ["EstimateExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"],
    ["EST-1", "ITEM-1", "1", "5", "5"],
    ["EST-CAD", "ITEM-1", "1", "5", "5"]
  );
  const coverage = validateWorkbook(wb).find((r) => r.name === "01B_ExchangeRates covers every foreign month");
  assert.equal(coverage.pass, false);
  assert.deepEqual(coverage.samples, ["no rate for CAD 2026-02 in 01B_ExchangeRates"]);
});
