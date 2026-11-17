// Company-level setup that has to exist before the first record is posted.
//
// Right now that means currencies and exchange rates, from 01A_Currencies and
// 01B_ExchangeRates. QBO rejects `CurrencyRef: {value: "CAD"}` on any record
// if CAD is not in the company's own currency list, so this runs ahead of the
// STEPS loop rather than inside it.
//
// ── Why this is not a STEP ─────────────────────────────────────────────────
//
// Everything in steps.mjs is keyed on ExternalId: run-load skips rows already
// in the id map, datasetFingerprint identifies a workbook by its ExternalId
// set, validate-dataset requires every row in a step's sheet to have one, and
// snapshot-counts pairs every step sheet with a countable QBO entity. Neither
// currency sheet has an ExternalId column, and neither should — a currency is
// identified by its ISO code and a rate by its currency and date. Those ARE
// their keys, which is also why both resources are naturally idempotent and
// need no id map at all: posting the same currency or the same rate twice is
// not a duplicate, it is a no-op.
//
// So this is a phase, not a step. It keeps the STEPS invariants intact and
// costs a handful of requests on the two workbooks that need it.
import { queryAll } from "./qbo-query.mjs";

// Neither resource is among the entities the Batch API accepts, so both are
// posted one at a time — the same treatment steps.mjs gives CreditCardPayment,
// and for the same reason: batching an unsupported entity faults the whole
// chunk rather than the one item.
const CURRENCY_RESOURCE = "companycurrency";
const RATE_RESOURCE = "exchangerate";

// What the workbook says the company needs. Pure, so it can be inspected by
// the dry run and tested without a network.
export function currencySetupPlan(wb, features, { sheetToObjects }) {
  if (!features.multiCurrency) return { currencies: [], rates: [] };

  const rows = (sheet) => (wb?.[sheet] ? sheetToObjects(wb[sheet]) : []);

  // The home currency is the company's own and is set when the company is
  // created — it is never added, and trying would be rejected.
  const currencies = rows("01A_Currencies")
    .map((row) => ({ code: String(row.Code || "").trim(), name: String(row.Name || "").trim() }))
    .filter((c) => c.code && c.code !== features.homeCurrency);

  // A rate is always quoted against the home currency: QBO's convention is
  // home units per one unit of the foreign currency, which is what the
  // workbook's RateToUSD column holds.
  const rates = rows("01B_ExchangeRates")
    .map((row) => ({
      source: String(row.Currency || "").trim(),
      asOf: String(row.AsOfDate || "").trim(),
      rate: Number(row.RateToUSD),
    }))
    .filter((r) => r.source && r.source !== features.homeCurrency && r.asOf && Number.isFinite(r.rate) && r.rate > 0);

  return { currencies, rates };
}

export function describePlan(plan) {
  if (!plan.currencies.length && !plan.rates.length) return "nothing to set up";
  return `${plan.currencies.length} currency/currencies, ${plan.rates.length} exchange rate(s)`;
}

// Adds the currencies the company does not already have.
//
// Checked by querying first rather than by posting and forgiving the error: a
// currency already in the list is the normal case on a re-run, and a
// duplicate-name fault is indistinguishable from several other 6240s.
export async function ensureCurrencies(qb, currencies, { post, log = () => {} } = {}) {
  if (!currencies.length) return { added: [], present: [], failed: [] };

  let existing = new Set();
  try {
    const rows = await queryAll(qb, "CompanyCurrency");
    existing = new Set(rows.map((row) => String(row.Code || "").trim()));
  } catch (error) {
    // A company without multicurrency has no CompanyCurrency collection to
    // query. That is a preference problem, reported by the gate in
    // preferences.mjs; nothing useful is added by failing differently here.
    log(`[currency] could not read the company's currency list: ${error.message}`);
  }

  const added = [];
  const present = [];
  const failed = [];
  for (const currency of currencies) {
    if (existing.has(currency.code)) {
      present.push(currency.code);
      continue;
    }
    try {
      await post(CURRENCY_RESOURCE, { Code: currency.code, Name: currency.name || currency.code });
      added.push(currency.code);
    } catch (error) {
      failed.push({ code: currency.code, error: error.message });
    }
  }
  return { added, present, failed };
}

// Posts the workbook's rate table.
//
// Every transaction carries its own ExchangeRate, so this is not what makes
// the loaded records correct. It was expected to value the foreign-customer
// estimates, which carry no rate column — and it does not: QBO stored every
// API-created estimate at rate 1 with this table already in place. The loader
// now sends estimates their month's rate itself (see buildEstimate). The
// table stays because it is the company's record of the rates, which people
// entering transactions in the UI see as the default.
//
// The endpoint is an upsert keyed on currency and date, so re-running is safe
// and a resumed load does not need to know how far it got.
export async function postExchangeRates(qb, rates, homeCurrency, { post, log = () => {} } = {}) {
  const posted = [];
  const failed = [];
  for (const rate of rates) {
    try {
      await post(RATE_RESOURCE, {
        SourceCurrencyCode: rate.source,
        TargetCurrencyCode: homeCurrency,
        Rate: rate.rate,
        AsOfDate: rate.asOf,
      });
      posted.push(`${rate.source}@${rate.asOf}`);
    } catch (error) {
      failed.push({ rate: `${rate.source}@${rate.asOf}`, error: error.message });
    }
  }
  if (failed.length) {
    // Not fatal. The rate table only backstops the transactions that carry no
    // rate of their own, so a load whose records all carry one is still
    // correct — but the operator should know the backstop is missing.
    log(`[currency] ${failed.length}/${rates.length} exchange rate(s) were not accepted; ` +
        "transactions carrying their own rate are unaffected");
  }
  return { posted, failed };
}

// The whole phase. `post` is injected so the caller's rate limiter and
// backoff apply here exactly as they do to every other write.
export async function runCompanySetup(qb, plan, homeCurrency, { post, log = () => {} }) {
  const currencies = await ensureCurrencies(qb, plan.currencies, { post, log });
  if (currencies.added.length) log(`[currency] added ${currencies.added.join(", ")} to the company`);
  if (currencies.present.length) log(`[currency] already present: ${currencies.present.join(", ")}`);
  if (currencies.failed.length) {
    throw new Error(
      "Could not add the workbook's currencies to this company: " +
      currencies.failed.map((f) => `${f.code} (${f.error})`).join("; ") +
      "\nEvery record carrying one of these would be rejected, so the load stops here."
    );
  }

  const rates = await postExchangeRates(qb, plan.rates, homeCurrency, { post, log });
  if (rates.posted.length) log(`[currency] posted ${rates.posted.length} exchange rate(s)`);

  return { currencies, rates };
}
