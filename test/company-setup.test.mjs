import { test } from "node:test";
import assert from "node:assert/strict";
import { sheetToObjects } from "../nimbusstack/full-load/xlsx-reader.mjs";
import {
  currencySetupPlan,
  describePlan,
  ensureCurrencies,
  postExchangeRates,
  runCompanySetup,
} from "../nimbusstack/full-load/company-setup.mjs";

const sheet = (header, ...rows) => [header, ...rows];
const MULTI = { multiCurrency: true, homeCurrency: "USD", currencies: ["USD", "CAD", "EUR"] };
const SINGLE = { multiCurrency: false, homeCurrency: "USD", currencies: ["USD"] };

function workbook() {
  return {
    "01A_Currencies": sheet(
      ["Code", "Name", "IsHomeCurrency"],
      ["USD", "US Dollar", "1"],
      ["CAD", "Canadian Dollar", "0"],
      ["EUR", "Euro", "0"]
    ),
    "01B_ExchangeRates": sheet(
      ["Currency", "Month", "AsOfDate", "RateToUSD"],
      ["CAD", "2025-07", "2025-07-01", "0.7205"],
      ["EUR", "2025-07", "2025-07-01", "1.0782"],
      ["USD", "2025-07", "2025-07-01", "1"]
    ),
  };
}

// A currency is added to a company; the home currency IS the company, and
// trying to add it would be rejected.
test("the home currency is never in the plan", () => {
  const plan = currencySetupPlan(workbook(), MULTI, { sheetToObjects });
  assert.deepEqual(plan.currencies.map((c) => c.code), ["CAD", "EUR"]);
  assert.deepEqual(plan.rates.map((r) => r.source), ["CAD", "EUR"]);
});

test("a single-currency workbook plans nothing at all", () => {
  const plan = currencySetupPlan(workbook(), SINGLE, { sheetToObjects });
  assert.deepEqual(plan, { currencies: [], rates: [] });
  assert.equal(describePlan(plan), "nothing to set up");
});

test("a workbook with no currency sheets plans nothing", () => {
  const plan = currencySetupPlan({}, MULTI, { sheetToObjects });
  assert.deepEqual(plan, { currencies: [], rates: [] });
});

test("rates that are blank, zero or unparseable are left out", () => {
  const wb = workbook();
  wb["01B_ExchangeRates"] = sheet(
    ["Currency", "Month", "AsOfDate", "RateToUSD"],
    ["CAD", "2025-07", "2025-07-01", "0.72"],
    ["CAD", "2025-08", "2025-08-01", ""],
    ["CAD", "2025-09", "2025-09-01", "0"],
    ["CAD", "2025-10", "2025-10-01", "not a number"],
    ["CAD", "2025-11", "", "0.75"]
  );
  const plan = currencySetupPlan(wb, MULTI, { sheetToObjects });
  assert.deepEqual(plan.rates.map((r) => r.asOf), ["2025-07-01"]);
});

test("only the currencies the company lacks are posted", async () => {
  const qb = {
    query: async () => ({ QueryResponse: { CompanyCurrency: [{ Code: "CAD" }] } }),
  };
  const posted = [];
  const result = await ensureCurrencies(
    qb,
    [{ code: "CAD", name: "Canadian Dollar" }, { code: "EUR", name: "Euro" }],
    { post: async (resource, body) => posted.push([resource, body.Code]) }
  );
  assert.deepEqual(result.present, ["CAD"]);
  assert.deepEqual(result.added, ["EUR"]);
  assert.deepEqual(posted, [["companycurrency", "EUR"]]);
});

test("a currency that will not post is reported rather than thrown past", async () => {
  const qb = { query: async () => ({ QueryResponse: { CompanyCurrency: [] } }) };
  const result = await ensureCurrencies(qb, [{ code: "CAD", name: "Canadian Dollar" }], {
    post: async () => {
      throw new Error("multicurrency is not enabled");
    },
  });
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].code, "CAD");
});

// Every record carrying that currency would be rejected, so there is no point
// continuing — this is the one setup failure that stops the load.
test("the load stops when a currency cannot be added", async () => {
  const qb = { query: async () => ({ QueryResponse: { CompanyCurrency: [] } }) };
  await assert.rejects(
    runCompanySetup(qb, { currencies: [{ code: "CAD" }], rates: [] }, "USD", {
      post: async () => {
        throw new Error("nope");
      },
    }),
    /Could not add the workbook's currencies/
  );
});

test("rates are quoted against the home currency", async () => {
  const bodies = [];
  await postExchangeRates(
    {},
    [{ source: "CAD", asOf: "2025-07-01", rate: 0.7205 }],
    "USD",
    { post: async (resource, body) => bodies.push([resource, body]) }
  );
  assert.equal(bodies[0][0], "exchangerate");
  assert.deepEqual(bodies[0][1], {
    SourceCurrencyCode: "CAD",
    TargetCurrencyCode: "USD",
    Rate: 0.7205,
    AsOfDate: "2025-07-01",
  });
});

// The rate table only backstops records that carry no rate of their own, so a
// rejection here is worth saying out loud but is not worth stopping for.
test("a rejected exchange rate is logged, not fatal", async () => {
  const logs = [];
  const result = await postExchangeRates(
    {},
    [{ source: "CAD", asOf: "2025-07-01", rate: 0.72 }],
    "USD",
    {
      post: async () => {
        throw new Error("rejected");
      },
      log: (m) => logs.push(m),
    }
  );
  assert.equal(result.failed.length, 1);
  assert.equal(result.posted.length, 0);
  assert.match(logs.join("\n"), /transactions carrying their own rate are unaffected/);
});

// A company that is not multicurrency has no CompanyCurrency collection to
// read. The preference gate owns that failure; this should not add a second,
// more confusing one on top of it.
test("an unreadable currency list does not crash the phase", async () => {
  const qb = {
    query: async () => {
      throw new Error("not enabled");
    },
  };
  const logs = [];
  const result = await ensureCurrencies(qb, [{ code: "CAD" }], {
    post: async () => {},
    log: (m) => logs.push(m),
  });
  assert.deepEqual(result.added, ["CAD"]);
  assert.match(logs.join("\n"), /could not read the company's currency list/);
});
