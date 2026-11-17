// What a WORKBOOK carries, as opposed to what a COMPANY can store.
//
// Those two are different questions and they were being conflated. The
// company side has had a home since the class/location work: preferences.mjs
// reads QBO's Preferences entity and describeCapabilities() normalises it
// into the flags the builders branch on. The dataset side had no equivalent —
// just `datasetNeedsInventory(itemRows)` called at two CLI entry points, plus
// half a dozen ad-hoc `if (inventoryRows.length)` sniffs scattered through the
// validator and the reconciler, each re-deriving the same fact its own way.
//
// That was serviceable while inventory was the only optional feature. It
// stopped being serviceable at four workbooks:
//
//   Clean_Extended    -            -
//   Inventory         inventory    -
//   MultiCurrency     -            multicurrency
//   MC_Inventory      inventory    multicurrency
//
// The two features are independent, and the combined workbook's schema is
// exactly the union of the other two — so what every consumer needs is one
// answer to "what does this workbook carry?", derived once, in one place.
//
// Detection rather than declaration, deliberately. A workbook with the same
// structure but different data stays a drop-in replacement (README's promise),
// and a `_Features` sheet would be one more thing a new workbook could get
// wrong while its actual contents said otherwise. The contents are the truth.
import { sheetToObjects } from "./xlsx-reader.mjs";

// QBO calls the company's own currency the home currency; every other one is
// foreign and carries an exchange rate. A workbook that names no currencies
// at all is single-currency, and this is the currency it is implicitly in.
export const DEFAULT_HOME_CURRENCY = "USD";

// Columns that hold a currency CODE (not an ExternalId — see batch-builders).
const CURRENCY_COLUMN = "CurrencyRef";

// Sheets are read through this rather than indexed directly: a workbook that
// does not carry a feature does not carry the feature's sheets either, and
// "absent" has to mean "nothing to report" rather than a crash. Same contract
// as reconcile-postload's rowsOf().
function rowsOf(wb, sheet) {
  const raw = wb?.[sheet];
  return raw ? sheetToObjects(raw) : [];
}

// Whether a workbook's items include stock QBO has to track.
//
// Kept as its own exported predicate over ROWS, not the workbook: it is the
// shape preferences.mjs re-exports to stay free of xlsx concerns, and the
// existing tests pin its exact semantics (trimming, and tolerating undefined).
export function hasInventoryItems(itemRows) {
  return (itemRows || []).some((row) => String(row?.Type || "").trim() === "Inventory");
}

// The currency list a workbook declares, from 01A_Currencies.
//
// Returns the home currency and the full set of codes. A workbook with no
// 01A_Currencies sheet returns nothing here and the caller falls back to
// sniffing CurrencyRef columns, which is what makes detection work on a
// workbook that carries currency data without the declaration sheet.
export function declaredCurrencies(currencyRows) {
  const codes = [];
  let home;
  for (const row of currencyRows || []) {
    const code = String(row?.Code || "").trim();
    if (!code) continue;
    codes.push(code);
    // openpyxl writes a boolean as 1/0, and a hand-edited sheet may say
    // TRUE/true/yes. Anything that is not an explicit falsy marker counts.
    const flag = String(row?.IsHomeCurrency ?? "").trim().toLowerCase();
    if (flag === "1" || flag === "true" || flag === "yes") home = code;
  }
  return { home, codes };
}

// Every distinct CurrencyRef value present anywhere in the workbook.
//
// This is what makes the detection independent of the declaration sheet: a
// workbook could name CAD in 01A_Currencies and never use it, or carry CAD
// transactions with no 01A_Currencies at all, and neither should fool the
// loader about whether it is about to post foreign-currency records.
export function observedCurrencies(wb) {
  const seen = new Set();
  for (const sheet of Object.keys(wb || {})) {
    const raw = wb[sheet];
    // Cheap header test first: only a handful of sheets carry the column, and
    // 07_Customers alone is 5,000 rows.
    if (!raw?.length || !raw[0].includes(CURRENCY_COLUMN)) continue;
    for (const row of sheetToObjects(raw)) {
      const code = String(row[CURRENCY_COLUMN] || "").trim();
      if (code) seen.add(code);
    }
  }
  return seen;
}

// The one answer every consumer asks for.
//
//   inventory      the workbook has items QBO must track stock for
//   multiCurrency  the workbook has records in more than one currency
//   homeCurrency   the company's own currency; everything else is foreign
//   currencies     every code in play, home first
//
// multiCurrency is deliberately NOT "has a CurrencyRef column". The combined
// workbook's USD rows carry CurrencyRef=USD, and a workbook that named its
// single currency explicitly would otherwise be treated as multicurrency and
// made to satisfy an irreversible company setting it does not need.
export function detectFeatures(wb) {
  const declared = declaredCurrencies(rowsOf(wb, "01A_Currencies"));
  const observed = observedCurrencies(wb);
  const homeCurrency = declared.home || DEFAULT_HOME_CURRENCY;

  const all = new Set([...declared.codes, ...observed]);
  all.delete("");
  // Home first, then the rest in a stable order, so output and reports read
  // the same way every run.
  const currencies = [homeCurrency, ...[...all].filter((c) => c !== homeCurrency).sort()];

  return {
    inventory: hasInventoryItems(rowsOf(wb, "04_Items")),
    multiCurrency: currencies.length > 1,
    homeCurrency,
    currencies,
  };
}

// ExternalId -> currency, for the master records a transaction can name.
//
// Needed because some payloads have to state a currency they do not carry a
// column for. A sub-customer is the case that proves it: 08_SubCustomers has
// no CurrencyRef column because a Job "inherits" its parent's currency — but
// QBO does not infer it, it VALIDATES it, and rejects the create with
// "For sub-customers, you must select the same currency as their parent."
// The child's currency therefore has to be looked up from the parent.
export function partyCurrencyIndex(wb) {
  const index = new Map();
  for (const sheet of ["05_Vendors", "07_Customers"]) {
    for (const row of rowsOf(wb, sheet)) {
      const code = String(row.CurrencyRef || "").trim();
      if (row.ExternalId && code) index.set(row.ExternalId, code);
    }
  }
  // A sub-customer's own currency is its parent's, and a sub-customer may
  // itself be named as a parent, so resolve those after the top level.
  for (const row of rowsOf(wb, "08_SubCustomers")) {
    const parent = index.get(row.ParentRef);
    if (row.ExternalId && parent) index.set(row.ExternalId, parent);
  }
  return index;
}

// Currency -> the rate its month is worth, from 01B_ExchangeRates.
//
// For the one transaction type whose sheet carries no rate of its own: the
// foreign-customer estimates. The rate table is posted to the company before
// the load, and the reasonable assumption was that QBO values a rate-less
// estimate from it. It does not. A live load posted all 28 rates correctly,
// created the 14 estimates eight minutes later, and QBO stored every one at
// ExchangeRate 1 — EUR 29,045 valued at 29,045 USD. So the rate has to be sent.
//
// Keyed by month, the same key validate-dataset's rate-drift check uses: the
// table holds one rate per currency per month, and every transaction that
// carries its own rate carries its month's.
export function monthRateLookup(wb) {
  const table = new Map();
  for (const row of rowsOf(wb, "01B_ExchangeRates")) {
    const code = String(row.Currency || "").trim();
    const month = String(row.AsOfDate || "").slice(0, 7);
    const rate = Number(row.RateToUSD);
    if (code && month && Number.isFinite(rate) && rate > 0) table.set(`${code}|${month}`, rate);
  }
  return (code, date) => table.get(`${String(code || "").trim()}|${String(date || "").slice(0, 7)}`);
}

// Is this code the company's own currency? Everything else needs a rate.
export function isHomeCurrency(features, code) {
  const value = String(code || "").trim();
  return value === "" || value === features.homeCurrency;
}

// For CLI output, mirroring preferences.mjs's formatCapabilities so the two
// lines a command prints about "the dataset" and "the company" read alike.
export function formatFeatures(features) {
  const parts = [`inventory: ${features.inventory ? "yes" : "no"}`];
  parts.push(
    features.multiCurrency
      ? `currencies: ${features.currencies.join(", ")} (home ${features.homeCurrency})`
      : `currency: ${features.homeCurrency} only`
  );
  return parts.join("; ");
}
