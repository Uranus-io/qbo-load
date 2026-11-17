import assert from "node:assert/strict";
import test from "node:test";
import { datasetFingerprint } from "../nimbusstack/full-load/dataset-path.mjs";

const sheet = (...ids) => [["ExternalId", "Name", "TxnDate"], ...ids.map((id) => [id, `n-${id}`, "2026-01-01"])];
const SHEETS = ["01_Accounts", "11_Invoices"];

test("the same records fingerprint identically regardless of row order", () => {
  const a = { "01_Accounts": sheet("ACC-1", "ACC-2"), "11_Invoices": sheet("INV-1") };
  const b = { "01_Accounts": sheet("ACC-2", "ACC-1"), "11_Invoices": sheet("INV-1") };
  assert.equal(datasetFingerprint(a, SHEETS).hash, datasetFingerprint(b, SHEETS).hash);
  assert.equal(datasetFingerprint(a, SHEETS).count, 3);
});

// Re-centering dates rewrites the workbook but keeps every identifier, so it
// must not look like a different dataset.
test("changing values but not identifiers keeps the fingerprint", () => {
  const before = { "01_Accounts": sheet("ACC-1"), "11_Invoices": [["ExternalId", "TxnDate"], ["INV-1", "2025-07-01"]] };
  const after = { "01_Accounts": sheet("ACC-1"), "11_Invoices": [["ExternalId", "TxnDate"], ["INV-1", "2026-09-15"]] };
  assert.equal(datasetFingerprint(before, SHEETS).hash, datasetFingerprint(after, SHEETS).hash);
});

test("a different set of records fingerprints differently", () => {
  const full = { "01_Accounts": sheet("ACC-1", "ACC-2"), "11_Invoices": sheet("INV-1") };
  const other = { "01_Accounts": sheet("ACC-1", "ACC-9"), "11_Invoices": sheet("INV-1") };
  assert.notEqual(datasetFingerprint(full, SHEETS).hash, datasetFingerprint(other, SHEETS).hash);
});

// A smaller dataset whose ExternalIds are all present in the full one. It is still a different dataset and must be distinguishable.
test("a strict subset is distinguishable from the full dataset", () => {
  const full = { "01_Accounts": sheet("ACC-1", "ACC-2", "ACC-3"), "11_Invoices": sheet("INV-1", "INV-2") };
  const subset = { "01_Accounts": sheet("ACC-1"), "11_Invoices": sheet("INV-1") };
  const a = datasetFingerprint(full, SHEETS);
  const b = datasetFingerprint(subset, SHEETS);
  assert.notEqual(a.hash, b.hash);
  assert.equal(a.count, 5);
  assert.equal(b.count, 2);
});

test("a missing sheet contributes nothing rather than throwing", () => {
  const wb = { "01_Accounts": sheet("ACC-1") };
  assert.equal(datasetFingerprint(wb, SHEETS).count, 1);
});
