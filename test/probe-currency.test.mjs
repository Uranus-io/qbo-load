import assert from "node:assert/strict";
import test from "node:test";
import { judgeProbe, probeVendorBody, runProbe } from "../nimbusstack/full-load/probe-currency.mjs";

const PREFS = { CurrencyPrefs: { MultiCurrencyEnabled: true, HomeCurrency: { value: "USD" } } };

// A company that stores the probe as `store` says: `{ currency, id }`.
function fakeQb({ prefs = PREFS, vendors = [], currencies = ["CAD"], store = { currency: "CAD", id: "180" } } = {}) {
  const calls = { posts: [], batches: [], queries: [] };
  let vendor;
  return {
    calls,
    async query(q) {
      calls.queries.push(q);
      if (/from Preferences/.test(q)) return { QueryResponse: { Preferences: [prefs] } };
      if (/from CompanyCurrency/.test(q)) return { QueryResponse: { CompanyCurrency: currencies.map((Code) => ({ Code })) } };
      if (/from Vendor where Id/.test(q)) return { QueryResponse: { Vendor: [vendor] } };
      if (/from Vendor/.test(q)) return { QueryResponse: { Vendor: vendors.map((Id) => ({ Id })) } };
      throw new Error(`unexpected query ${q}`);
    },
    async post(resource, body) {
      calls.posts.push([resource, body]);
      return {};
    },
    batch(items, callback) {
      calls.batches.push(items);
      vendor = { Id: store.id, SyncToken: "0", DisplayName: items[0].Vendor.DisplayName, CurrencyRef: { value: store.currency } };
      callback(null, { BatchItemResponse: [{ bId: items[0].bId, Vendor: vendor }] });
    },
  };
}

// A colon in DisplayName is rejected live as 6080 "No name provided".
test("the probe vendor carries the currency and a colon-free name no workbook uses", () => {
  assert.deepEqual(probeVendorBody("CAD", "2026-09-25T10:00:00"), {
    DisplayName: "ZZ Currency Probe CAD 2026-09-25T100000",
    CurrencyRef: { value: "CAD" },
  });
});

test("a vendor kept in its currency with an in-sequence Id passes", () => {
  const result = judgeProbe({ expected: "CAD", created: { Id: "180", CurrencyRef: { value: "CAD" } }, existingIds: ["30", "57"] });
  assert.equal(result.ok, true);
});

// The live failure: sent CAD, stored USD, numbered from 200000001.
test("a vendor QBO stored in the home currency fails", () => {
  const result = judgeProbe({ expected: "CAD", created: { Id: "200000001", CurrencyRef: { value: "USD" } }, existingIds: ["30"] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.map((c) => c.ok), [true, false, false]);
});

test("a 200000xxx Id fails even when the currency held", () => {
  const result = judgeProbe({ expected: "CAD", created: { Id: "200000001", CurrencyRef: { value: "CAD" } }, existingIds: [] });
  assert.equal(result.ok, false);
});

test("existing 200000xxx vendors fail the company before the probe says anything", () => {
  const result = judgeProbe({ expected: "CAD", created: { Id: "58", CurrencyRef: { value: "CAD" } }, existingIds: ["30", "200000004"] });
  assert.equal(result.checks[0].ok, false);
  assert.equal(result.ok, false);
});

test("runProbe creates through the Batch API, reads back, then deactivates", async () => {
  const qb = fakeQb();
  const result = await runProbe(qb, { currency: "CAD", stamp: "T" });
  assert.equal(result.ok, true);
  assert.equal(qb.calls.batches.length, 1);
  assert.equal(qb.calls.batches[0][0].operation, "create");
  assert.deepEqual(qb.calls.posts, [["vendor", { Id: "180", SyncToken: "0", sparse: true, Active: false }]]);
  assert.ok(qb.calls.queries.some((q) => /Active IN \(true, false\)/.test(q)), "inactive vendors are counted too");
});

test("runProbe adds the currency when the company lacks it", async () => {
  const qb = fakeQb({ currencies: [] });
  await runProbe(qb, { currency: "CAD", stamp: "T" });
  assert.deepEqual(qb.calls.posts[0], ["companycurrency", { Code: "CAD", Name: "CAD" }]);
});

test("runProbe reports a company that drops the currency", async () => {
  const result = await runProbe(fakeQb({ store: { currency: "USD", id: "200000001" } }), { currency: "CAD", stamp: "T" });
  assert.equal(result.ok, false);
  assert.equal(result.deactivated, true);
});

test("runProbe refuses a company without multicurrency, and creates nothing", async () => {
  const qb = fakeQb({ prefs: { CurrencyPrefs: { MultiCurrencyEnabled: false } } });
  await assert.rejects(runProbe(qb, { currency: "CAD" }), /Multicurrency is OFF/);
  assert.equal(qb.calls.batches.length, 0);
});

test("runProbe refuses to probe with the home currency", async () => {
  await assert.rejects(runProbe(fakeQb(), { currency: "USD" }), /home currency/);
});
