import assert from "node:assert/strict";
import test from "node:test";
import { findCurrencyMismatches, foreignMasters, MASTER_TYPES } from "../nimbusstack/full-load/currency-guard.mjs";
import { STEPS } from "../nimbusstack/full-load/steps.mjs";

const FEATURES = { multiCurrency: true, homeCurrency: "USD", currencies: ["USD", "CAD", "EUR"] };

const sheet = (header, ...rows) => [header, ...rows];
const wb = {
  "01_Accounts": sheet(["ExternalId", "Name", "CurrencyRef"], ["ACC-1", "Bank CAD", "CAD"], ["ACC-2", "Bank", "USD"]),
  "05_Vendors": sheet(["ExternalId", "DisplayName", "CurrencyRef"], ["VEND-1", "Jordan PLC", "CAD"], ["VEND-2", "AWS", "USD"], ["VEND-3", "Unloaded", "EUR"]),
  "07_Customers": sheet(["ExternalId", "DisplayName", "CurrencyRef"], ["CUST-1", "Muller", "EUR"]),
  "08_SubCustomers": sheet(["ExternalId", "DisplayName", "ParentRef"], ["SUB-1", "Muller:Job", "CUST-1"]),
};
const idMap = {
  "ACC-1": { qbo_id: "10" }, "ACC-2": { qbo_id: "11" },
  "VEND-1": { qbo_id: "200000381" }, "VEND-2": { qbo_id: "21" },
  "CUST-1": { qbo_id: "30" }, "SUB-1": { qbo_id: "31" },
};
const parentCurrency = new Map([["SUB-1", "EUR"]]);

function fakeQb(held) {
  const queries = [];
  return {
    queries,
    async query(q) {
      queries.push(q);
      const entity = q.match(/from (\w+)/)[1];
      const ids = [...q.matchAll(/'(\d+)'/g)].map((m) => m[1]);
      return { QueryResponse: { [entity]: ids.filter((id) => held[id]).map((Id) => ({ Id, CurrencyRef: { value: held[Id] } })) } };
    },
  };
}

test("only mapped, foreign masters are checked — a sub-customer by its parent's currency", () => {
  const masters = foreignMasters(wb, idMap, FEATURES, (id) => parentCurrency.get(id));
  assert.deepEqual(masters.map((m) => [m.externalId, m.entity, m.expected]), [
    ["ACC-1", "Account", "CAD"],
    ["VEND-1", "Vendor", "CAD"],
    ["CUST-1", "Customer", "EUR"],
    ["SUB-1", "Customer", "EUR"],
  ]);
});

// The live failure: sent CAD, created USD, reported as success.
test("a vendor QBO created in the home currency is reported", async () => {
  const masters = foreignMasters(wb, idMap, FEATURES, (id) => parentCurrency.get(id));
  const qb = fakeQb({ 10: "CAD", 200000381: "USD", 30: "EUR", 31: "EUR" });
  const wrong = await findCurrencyMismatches(qb, masters);
  assert.deepEqual(wrong.map((w) => [w.externalId, w.expected, w.actual]), [["VEND-1", "CAD", "USD"]]);
  assert.equal(qb.queries.length, 3, "one query per entity type");
});

test("a record the query does not return is left to reconcile", async () => {
  const masters = foreignMasters(wb, idMap, FEATURES, (id) => parentCurrency.get(id));
  const wrong = await findCurrencyMismatches(fakeQb({ 10: "CAD" }), masters);
  assert.deepEqual(wrong, []);
});

test("large sets are queried in slices", async () => {
  const many = Array.from({ length: 250 }, (_, i) => ({ entity: "Customer", externalId: `C-${i}`, qboId: String(i + 1), expected: "CAD" }));
  const qb = fakeQb({});
  await findCurrencyMismatches(qb, many);
  assert.equal(qb.queries.length, 3);
});

// The check runs before the first step NOT in this set, so it must hold
// exactly the master-data steps that precede every transaction.
test("MASTER_TYPES ends where the transaction steps begin", () => {
  const firstTxn = STEPS.findIndex((s) => !MASTER_TYPES.has(s.batchType));
  assert.equal(STEPS[firstTxn].key, "estimates");
  assert.ok(STEPS.slice(firstTxn).every((s) => !MASTER_TYPES.has(s.batchType)));
});
