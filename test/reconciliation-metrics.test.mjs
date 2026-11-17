import assert from "node:assert/strict";
import test from "node:test";
import { METRICS, mapMetrics, normalizeMetricLabel } from "../nimbusstack/full-load/reconciliation-metrics.mjs";

const rows = (...pairs) => pairs.map(([Metric, Value]) => ({ Metric, Value }));

// The exact failure the extended workbook produced. Both new labels satisfied
// an OLDER rule before they satisfied their own: "vendor credits" matches
// jeCredits ("credit" and not "memo"), and "cc payments" matches
// customerPayments ("payment"). Because the new rows sit ABOVE their victims
// in that sheet, jeCredits silently took 8330 as its target and the real JE
// credits row was discarded as a duplicate — so `npm run check` reported an
// $11.7M discrepancy in a workbook whose arithmetic was correct.
test("vendor credits do not steal the JE credits metric", () => {
  const mapped = mapMetrics(rows(["Vendor credits (26)", "8330"], ["JE credits", "11743752.36"]));
  assert.deepEqual(mapped.duplicates, []);
  assert.equal(mapped.targets.get("vendorCredits"), 8330);
  assert.equal(mapped.targets.get("jeCredits"), 11743752.36);
});

test("card payments do not steal the customer payments metric", () => {
  const mapped = mapMetrics(rows(["Total payments (15_Payments)", "13024950.47"], ["CC payments (30)", "50216.15"]));
  assert.deepEqual(mapped.duplicates, []);
  assert.equal(mapped.targets.get("customerPayments"), 13024950.47);
  assert.equal(mapped.targets.get("ccPayments"), 50216.15);
});

// Order within the sheet must not decide the outcome. The rules are what
// disambiguates, so reversing the rows has to give the same answer.
test("row order in the sheet does not change which metric wins", () => {
  const forward = mapMetrics(rows(["Vendor credits (26)", "1"], ["JE credits", "2"], ["CC payments (30)", "3"], ["Total payments", "4"]));
  const reversed = mapMetrics(rows(["Total payments", "4"], ["CC payments (30)", "3"], ["JE credits", "2"], ["Vendor credits (26)", "1"]));
  for (const key of ["vendorCredits", "jeCredits", "ccPayments", "customerPayments"]) {
    assert.equal(forward.targets.get(key), reversed.targets.get(key), key);
  }
});

// A workbook is free to word these however it likes.
test("the six added metrics are matched by meaning, not by wording", () => {
  const mapped = mapMetrics(
    rows(
      ["Purchase orders outstanding", "1"],
      ["Credit card payments to Brex", "2"],
      ["Vendor credit balance", "3"],
      ["Bank deposits", "4"],
      ["Inter-account transfers", "5"],
      ["Customer refunds issued", "6"]
    )
  );
  assert.deepEqual(mapped.unrecognised, []);
  assert.equal(mapped.targets.get("purchaseOrders"), 1);
  assert.equal(mapped.targets.get("ccPayments"), 2);
  assert.equal(mapped.targets.get("vendorCredits"), 3);
  assert.equal(mapped.targets.get("deposits"), 4);
  assert.equal(mapped.targets.get("transfers"), 5);
  assert.equal(mapped.targets.get("refundReceipts"), 6);
});

// "cc" has to be a word, or any label containing the letters would match.
test("a stray cc inside a word does not make a label a card payment", () => {
  assert.equal(normalizeMetricLabel("Accrued payments"), "accrued payments");
  const mapped = mapMetrics(rows(["Accrued payments", "1"]));
  assert.equal(mapped.targets.get("ccPayments"), undefined);
  assert.equal(mapped.targets.get("customerPayments"), 1);
});

// Every rule must claim its own canonical label and nothing else's: the
// cheapest guard against a seventh metric being added above the wrong one.
test("each metric's own label maps to exactly that metric", () => {
  const mapped = mapMetrics(METRICS.map((metric) => ({ Metric: metric.label, Value: "0" })));
  assert.deepEqual(mapped.duplicates, []);
  assert.deepEqual(mapped.missing, []);
  assert.deepEqual(mapped.unrecognised, []);
  for (const metric of METRICS) {
    assert.equal(mapped.sourceLabels.get(metric.key), metric.label, metric.key);
  }
});
