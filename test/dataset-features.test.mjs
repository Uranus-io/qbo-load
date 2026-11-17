import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_HOME_CURRENCY,
  declaredCurrencies,
  detectFeatures,
  formatFeatures,
  hasInventoryItems,
  isHomeCurrency,
  monthRateLookup,
  observedCurrencies,
} from "../nimbusstack/full-load/dataset-features.mjs";

const sheet = (header, ...rows) => [header, ...rows];

// The shape every workbook has: enough for detection to have something to say.
function workbook(overrides = {}) {
  return {
    "04_Items": sheet(["ExternalId", "Name", "Type"], ["ITEM-1", "Support", "Service"]),
    ...overrides,
  };
}

test("a service-only workbook carries neither feature", () => {
  const features = detectFeatures(workbook());
  assert.equal(features.inventory, false);
  assert.equal(features.multiCurrency, false);
  assert.equal(features.homeCurrency, DEFAULT_HOME_CURRENCY);
  assert.deepEqual(features.currencies, ["USD"]);
});

test("an Inventory row anywhere in 04_Items turns the inventory feature on", () => {
  const features = detectFeatures(
    workbook({
      "04_Items": sheet(
        ["ExternalId", "Name", "Type"],
        ["ITEM-1", "Support", "Service"],
        ["ITEM-2", "Gateway", "Inventory"]
      ),
    })
  );
  assert.equal(features.inventory, true);
});

test("hasInventoryItems trims and tolerates a missing sheet", () => {
  assert.equal(hasInventoryItems([{ Type: "  Inventory  " }]), true);
  assert.equal(hasInventoryItems([{ Type: "Service" }]), false);
  assert.equal(hasInventoryItems(undefined), false);
  assert.equal(hasInventoryItems([]), false);
});

test("01A_Currencies names the home currency and the full list", () => {
  const { home, codes } = declaredCurrencies([
    { Code: "USD", IsHomeCurrency: "1" },
    { Code: "CAD", IsHomeCurrency: "0" },
    { Code: "EUR", IsHomeCurrency: "0" },
  ]);
  assert.equal(home, "USD");
  assert.deepEqual(codes, ["USD", "CAD", "EUR"]);
});

test("the home flag is read from whichever truthy spelling the sheet uses", () => {
  assert.equal(declaredCurrencies([{ Code: "GBP", IsHomeCurrency: "TRUE" }]).home, "GBP");
  assert.equal(declaredCurrencies([{ Code: "GBP", IsHomeCurrency: "yes" }]).home, "GBP");
  assert.equal(declaredCurrencies([{ Code: "GBP", IsHomeCurrency: "0" }]).home, undefined);
});

test("a declared currency list makes the workbook multicurrency", () => {
  const features = detectFeatures(
    workbook({
      "01A_Currencies": sheet(
        ["Code", "Name", "IsHomeCurrency"],
        ["USD", "US Dollar", "1"],
        ["CAD", "Canadian Dollar", "0"]
      ),
    })
  );
  assert.equal(features.multiCurrency, true);
  assert.deepEqual(features.currencies, ["USD", "CAD"]);
});

test("a foreign CurrencyRef is detected with no 01A_Currencies sheet at all", () => {
  const features = detectFeatures(
    workbook({
      "11_Invoices": sheet(["ExternalId", "CurrencyRef"], ["INV-1", "USD"], ["INV-2", "EUR"]),
    })
  );
  assert.equal(features.multiCurrency, true);
  assert.equal(features.homeCurrency, "USD");
  assert.deepEqual(features.currencies, ["USD", "EUR"]);
});

// The distinction that keeps a single-currency workbook from being made to
// satisfy an irreversible company setting it does not need.
test("naming one currency explicitly is NOT multicurrency", () => {
  const features = detectFeatures(
    workbook({
      "11_Invoices": sheet(["ExternalId", "CurrencyRef"], ["INV-1", "USD"], ["INV-2", "USD"]),
    })
  );
  assert.equal(features.multiCurrency, false);
  assert.deepEqual(features.currencies, ["USD"]);
});

test("the home currency sorts first and the rest are stable", () => {
  const features = detectFeatures(
    workbook({
      "01A_Currencies": sheet(["Code", "IsHomeCurrency"], ["GBP", "1"]),
      "11_Invoices": sheet(["ExternalId", "CurrencyRef"], ["INV-1", "USD"], ["INV-2", "CAD"]),
    })
  );
  assert.equal(features.homeCurrency, "GBP");
  assert.deepEqual(features.currencies, ["GBP", "CAD", "USD"]);
});

test("observedCurrencies only reads sheets that have the column", () => {
  const seen = observedCurrencies({
    "11_Invoices": sheet(["ExternalId", "CurrencyRef"], ["INV-1", "EUR"]),
    "21_JournalEntries": sheet(["ExternalId", "DocNumber"], ["JE-1", "1001"]),
  });
  assert.deepEqual([...seen], ["EUR"]);
});

test("isHomeCurrency treats a blank code as home", () => {
  const features = { homeCurrency: "USD" };
  assert.equal(isHomeCurrency(features, "USD"), true);
  assert.equal(isHomeCurrency(features, ""), true);
  assert.equal(isHomeCurrency(features, undefined), true);
  assert.equal(isHomeCurrency(features, "CAD"), false);
});

test("a workbook with no sheets at all does not throw", () => {
  const features = detectFeatures({});
  assert.equal(features.inventory, false);
  assert.equal(features.multiCurrency, false);
});

test("formatFeatures reads differently for the two kinds of workbook", () => {
  assert.match(formatFeatures(detectFeatures(workbook())), /currency: USD only/);
  const mc = detectFeatures(
    workbook({ "01A_Currencies": sheet(["Code", "IsHomeCurrency"], ["USD", "1"], ["CAD", "0"]) })
  );
  assert.match(formatFeatures(mc), /currencies: USD, CAD \(home USD\)/);
});

test("a month's rate is looked up by currency and month, whatever the day", () => {
  const rateFor = monthRateLookup({
    "01B_ExchangeRates": sheet(
      ["Currency", "Month", "AsOfDate", "RateToUSD"],
      ["CAD", "2026-01", "2026-01-01", "0.73"],
      ["EUR", "2026-01", "2026-01-01", "1.08"]
    ),
  });
  assert.equal(rateFor("CAD", "2026-01-31"), 0.73);
  assert.equal(rateFor("EUR", "2026-01-02"), 1.08);
  assert.equal(rateFor("CAD", "2026-02-01"), undefined);
  assert.equal(monthRateLookup({})("CAD", "2026-01-01"), undefined);
});
