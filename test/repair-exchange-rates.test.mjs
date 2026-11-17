import { test } from "node:test";
import assert from "node:assert/strict";
import { planRepairs } from "../nimbusstack/full-load/repair-exchange-rates.mjs";

const sheet = (header, ...rows) => [header, ...rows];
const FEATURES = { multiCurrency: true, homeCurrency: "USD", currencies: ["USD", "CAD", "EUR"] };

function workbook() {
  return {
    "20_Expenses": sheet(
      ["ExternalId", "Amount", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
      ["EXP-1", "100", "USD", "1", "100"],
      ["EXP-2", "100", "EUR", "1.0782", "107.82"],
      ["EXP-3", "100", "CAD", "0.7437", "74.37"]
    ),
  };
}

const idMap = {
  "EXP-1": { qbo_id: "1", type: "Purchase" },
  "EXP-2": { qbo_id: "2", type: "Purchase" },
  "EXP-3": { qbo_id: "3", type: "Purchase" },
};

const fetched = (overrides) =>
  new Map(Object.entries({
    "EXP-1": { Id: "1", SyncToken: "0", ExchangeRate: 1 },
    "EXP-2": { Id: "2", SyncToken: "0", ExchangeRate: 1 },
    "EXP-3": { Id: "3", SyncToken: "0", ExchangeRate: 0.7437 },
    ...overrides,
  }));

// The exact shape the first live load left behind: created in the right
// currency, but at a rate of 1 because the payload carried none.
test("a foreign record QBO defaulted to rate 1 is picked up", () => {
  const repairs = planRepairs(workbook(), idMap, FEATURES, fetched());
  assert.deepEqual(repairs.map((r) => r.externalId), ["EXP-2"]);
  assert.equal(repairs[0].from, 1);
  assert.equal(repairs[0].to, 1.0782);
  assert.equal(repairs[0].syncToken, "0");
});

test("a record already holding the right rate is left alone", () => {
  const repairs = planRepairs(workbook(), idMap, FEATURES, fetched());
  assert.equal(repairs.some((r) => r.externalId === "EXP-3"), false);
});

// A home-currency record has no rate to be wrong about, and QBO holding 1 for
// it is correct rather than a defect.
test("home-currency records are never touched", () => {
  const repairs = planRepairs(workbook(), idMap, FEATURES, fetched());
  assert.equal(repairs.some((r) => r.externalId === "EXP-1"), false);
});

test("a rate differing below quoting precision is not a difference", () => {
  const repairs = planRepairs(
    workbook(), idMap, FEATURES,
    fetched({ "EXP-2": { Id: "2", SyncToken: "0", ExchangeRate: 1.07822 } })
  );
  assert.equal(repairs.length, 0);
});

test("an unmapped or unread record is skipped rather than guessed at", () => {
  const partial = new Map([["EXP-3", { Id: "3", SyncToken: "0", ExchangeRate: 0.7437 }]]);
  assert.deepEqual(planRepairs(workbook(), idMap, FEATURES, partial), []);
  assert.deepEqual(planRepairs(workbook(), {}, FEATURES, fetched()), []);
});

test("a sheet with no ExchangeRate column is not inspected", () => {
  const wb = { "20_Expenses": sheet(["ExternalId", "Amount"], ["EXP-2", "100"]) };
  assert.deepEqual(planRepairs(wb, idMap, FEATURES, fetched()), []);
});

test("the repair carries what an update needs: id, type and sync token", () => {
  const [repair] = planRepairs(workbook(), idMap, FEATURES, fetched());
  assert.equal(repair.qboId, "2");
  assert.equal(repair.type, "Purchase");
  assert.equal(repair.currency, "EUR");
  assert.ok(repair.record, "the fetched entity is carried for the full-update fallback");
});

// Estimates carry no rate column; their expected rate is their customer's
// currency at the month's rate, which is what repairs the rate-1 estimates.
test("a foreign estimate at rate 1 is repaired to its month's rate", () => {
  const wb = {
    "07_Customers": sheet(["ExternalId", "DisplayName", "CurrencyRef"], ["CUST-1", "Maple", "CAD"], ["CUST-2", "Globex", "USD"]),
    "09_Estimates": sheet(["ExternalId", "CustomerRef", "TxnDate"], ["EST-1", "CUST-1", "2026-01-20"], ["EST-2", "CUST-2", "2026-01-20"]),
    "01B_ExchangeRates": sheet(["Currency", "Month", "AsOfDate", "RateToUSD"], ["CAD", "2026-01", "2026-01-01", "0.73"]),
  };
  const map = { "EST-1": { qbo_id: "11", type: "Estimate" }, "EST-2": { qbo_id: "12", type: "Estimate" } };
  const records = new Map([
    ["EST-1", { Id: "11", SyncToken: "0", ExchangeRate: 1 }],
    ["EST-2", { Id: "12", SyncToken: "0", ExchangeRate: 1 }],
  ]);
  const repairs = planRepairs(wb, map, FEATURES, records);
  assert.deepEqual(repairs.map((r) => [r.externalId, r.type, r.from, r.to]), [["EST-1", "Estimate", 1, 0.73]]);
});
