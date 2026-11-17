// QBO company preferences gate for class, location and inventory tracking.
//
// WHY THIS EXISTS: QBO does not reject ClassRef or DepartmentRef when the
// company has the corresponding preference switched off. It accepts the
// batch item, returns a 200 with a fully-formed entity, and simply omits the
// field. A load therefore "succeeds" with zero faults while every class and
// location silently fails to land — which is exactly what happened: invoices
// were created with no class and no location, and nothing in the run output
// said so.
//
// Two separate switches matter, and both are off by default in a new company:
//
//   AccountingInfoPrefs.ClassTrackingPerTxn      class on the whole txn
//   AccountingInfoPrefs.ClassTrackingPerTxnLine  class on each line
//   AccountingInfoPrefs.TrackDepartments         locations (API: Department)
//
// This dataset needs PER-LINE class tracking, not merely per-transaction:
// Bill, Purchase and JournalEntry have no header-level ClassRef in the QBO
// API at all, so their class can only ride on the line detail, and a
// per-transaction-only company discards it. 17_Bills, 20_Expenses and
// 22_JE_Lines all carry classes, so per-line is the requirement.
//
// A third switch matters only for workbooks that carry Inventory items:
//
//   ProductAndServicesPrefs.QuantityOnHand       "Track quantity on hand"
//
// This one fails LOUDLY rather than silently — QBO rejects the item with
// business validation error 6000, "if Track quantity on hand is turned off,
// the item cannot be of type Inventory" — but the damage is the same shape,
// because every invoice line referencing a rejected item then fails to
// build. One unmet preference cost 8 items and cascaded into 300 invoices.
// It is checked only when the dataset actually contains Inventory rows; a
// Service-only workbook has no reason to demand it.

// A fourth switch matters only for workbooks carrying more than one
// currency, and it is unlike the other three in a way that governs how this
// module treats it:
//
//   CurrencyPrefs.MultiCurrencyEnabled           "Multicurrency"
//
// It is IRREVERSIBLE. QuickBooks will not turn it back off once a company has
// it on, at any price, so enableTracking() refuses to set it — see the
// comment there. The other three are settings; this one is a decision about
// the company, and it belongs to the person who owns the company.
//
// The home currency matters too, and is equally permanent: every foreign
// amount is converted into it, so a company whose home currency is not the
// one the workbook's HomeTotalAmt column was computed in cannot reconcile,
// however cleanly the records load.
export const REQUIRED = {
  classPerLine: "AccountingInfoPrefs.ClassTrackingPerTxnLine",
  trackDepartments: "AccountingInfoPrefs.TrackDepartments",
  trackInventory: "ProductAndServicesPrefs.QuantityOnHand",
  multiCurrency: "CurrencyPrefs.MultiCurrencyEnabled",
};

// Whether a workbook needs the inventory preference at all. Takes the item
// rows rather than the workbook so this module stays free of xlsx concerns.
//
// The detection itself now lives in dataset-features.mjs alongside the
// currency detection, because "what does this workbook carry?" is one
// question with several answers rather than several unrelated ones. This
// stays exported, and still takes rows, because it is the shape the CLI
// entry points and the existing tests are written against.
export { hasInventoryItems as datasetNeedsInventory } from "./dataset-features.mjs";

import { DEFAULT_HOME_CURRENCY } from "./dataset-features.mjs";

export async function readPreferences(qb) {
  const response = await qb.query("select * from Preferences");
  const prefs = response?.QueryResponse?.Preferences?.[0];
  if (!prefs) throw new Error("Could not read QBO Preferences for this company");
  return prefs;
}

// Normalizes the raw Preferences entity into the handful of flags the loader
// actually branches on.
export function describeCapabilities(prefs) {
  const accounting = prefs?.AccountingInfoPrefs || {};
  const currency = prefs?.CurrencyPrefs || {};
  const classPerTxn = accounting.ClassTrackingPerTxn === true;
  const classPerLine = accounting.ClassTrackingPerTxnLine === true;
  return {
    classPerTxn,
    classPerLine,
    // Either switch means the company tracks classes at all; only the
    // per-line switch makes bill/expense/JE classes reachable.
    classTracking: classPerTxn || classPerLine,
    trackDepartments: accounting.TrackDepartments === true,
    departmentTerminology: accounting.DepartmentTerminology || "Department",
    trackInventory: (prefs?.ProductAndServicesPrefs || {}).QuantityOnHand === true,
    multiCurrency: currency.MultiCurrencyEnabled === true,
    // A single-currency company still has a home currency; QBO just does not
    // always state it, and undefined here means "unknown", not "wrong".
    homeCurrency: currency.HomeCurrency?.value,
    syncToken: prefs?.SyncToken,
  };
}

// Returns the list of unmet requirements for a full load of this dataset.
//
// The conditional requirements come from the workbook, via
// dataset-features.mjs: the inventory preference is only a requirement for a
// workbook that has Inventory items to load, and the multicurrency ones only
// for a workbook carrying more than one currency. A requirement carrying
// `irreversible: true` is one the caller must NOT offer to turn on — see
// enableTracking.
export function missingRequirements(
  caps,
  { needsInventory = false, needsMultiCurrency = false, homeCurrency = DEFAULT_HOME_CURRENCY } = {}
) {
  const missing = [];
  if (!caps.classPerLine) {
    missing.push({
      key: "classPerLine",
      field: REQUIRED.classPerLine,
      impact:
        "Classes on invoices, bills, expenses and journal entries would be accepted and silently discarded by QBO.",
      uiPath: 'Settings > Account and settings > Advanced > Categories > "Track classes" + Assign classes: "One to each row in transaction"',
    });
  }
  if (!caps.trackDepartments) {
    missing.push({
      key: "trackDepartments",
      field: REQUIRED.trackDepartments,
      impact:
        "Locations on invoices, bills and expenses would be accepted and silently discarded by QBO.",
      uiPath: 'Settings > Account and settings > Advanced > Categories > "Track locations"',
    });
  }
  if (needsInventory && !caps.trackInventory) {
    missing.push({
      key: "trackInventory",
      field: REQUIRED.trackInventory,
      impact:
        "Every Inventory item would be rejected by QBO, and every invoice line referencing one would fail to build.",
      uiPath: 'Settings > Account and settings > Sales > Products and services > "Track inventory quantity on hand"',
    });
  }
  if (needsMultiCurrency && !caps.multiCurrency) {
    missing.push({
      key: "multiCurrency",
      field: REQUIRED.multiCurrency,
      // Not a silent drop and not a clean rejection either: QBO refuses the
      // CurrencyRef property outright on a single-currency company, so the
      // whole batch chunk fails rather than the one field going missing.
      impact:
        "QBO would reject every record carrying a CurrencyRef, failing whole batch chunks rather than one field.",
      uiPath: 'Settings > Account and settings > Advanced > Currency > "Multicurrency" (IRREVERSIBLE)',
      irreversible: true,
    });
  }
  // Only worth asking once multicurrency is actually on: a single-currency
  // company often reports no home currency at all, and that is not a fault.
  if (needsMultiCurrency && caps.multiCurrency && caps.homeCurrency && caps.homeCurrency !== homeCurrency) {
    missing.push({
      key: "homeCurrency",
      field: "CurrencyPrefs.HomeCurrency",
      impact:
        `This company's home currency is ${caps.homeCurrency}, but the workbook's HomeTotalAmt column is in ` +
        `${homeCurrency}. Records would load and no total would reconcile.`,
      uiPath: "Set when the company is created — it cannot be changed afterwards. Use a company whose home currency matches.",
      irreversible: true,
    });
  }
  return missing;
}

export const UI_INSTRUCTIONS = [
  "Enable both settings in the QuickBooks UI:",
  "  Settings (gear) > Account and settings > Advanced > Categories",
  '    - "Track classes"  ON, and Assign classes: "One to each row in transaction"',
  '    - "Track locations" ON',
  "  Save, then re-run: npm run preferences",
].join("\n");

export class PreferencesNotWritableError extends Error {
  constructor(detail) {
    super(`QBO refused the preferences update (${detail}).\n\n${UI_INSTRUCTIONS}`);
    this.name = "PreferencesNotWritableError";
    this.uiInstructions = UI_INSTRUCTIONS;
  }
}

// Turning class/location tracking on through the API.
//
// The Preferences entity echoes back many read-only sub-objects, and posting
// the whole thing straight back is rejected with "Request has invalid or
// unsupported property" (code 2010) — QBO validates every property in the
// payload, not just the ones that changed. So try the narrowest possible
// request first: a sparse update carrying nothing but the two flags. If the
// company rejects that too, fall back to a full update with the echo-only
// envelope fields stripped, and only then give up.
//
// Not every company permits these settings over the API at all; some must be
// changed in the UI. That is why the result is verified by re-reading the
// preferences rather than trusting the response body.
const ENVELOPE_ONLY = ["domain", "sparse", "MetaData", "time"];

function fullUpdateBody(prefs, needsInventory) {
  const body = { ...prefs };
  for (const key of ENVELOPE_ONLY) delete body[key];
  body.AccountingInfoPrefs = {
    ...(prefs.AccountingInfoPrefs || {}),
    ClassTrackingPerTxnLine: true,
    TrackDepartments: true,
  };
  if (needsInventory) {
    body.ProductAndServicesPrefs = {
      ...(prefs.ProductAndServicesPrefs || {}),
      QuantityWithPriceAndRate: true,
      QuantityOnHand: true,
    };
  }
  return body;
}

// Turns on the settings that can be turned on, and only those.
//
// Multicurrency is deliberately absent from every payload below, and the
// verification at the end asks only about the reversible requirements. QBO
// cannot un-set MultiCurrencyEnabled once a company has it: there is no API
// call, no UI switch and no support path back. A loader that flipped it
// because a workbook happened to carry a CurrencyRef column would be making a
// permanent decision about someone's company on their behalf, and the whole
// point of this module is that silent, unasked-for changes are the failure
// mode worth engineering against.
//
// So it stays a REPORTED requirement: missingRequirements names it, marks it
// irreversible, and the caller tells the operator where the switch is.
export async function enableTracking(qb, prefs, { needsInventory = false } = {}) {
  // QBO will not track quantity on hand without the quantity column itself,
  // so the two go on together or the update reads as accepted-but-unapplied.
  const inventoryPrefs = needsInventory
    ? { ProductAndServicesPrefs: { QuantityWithPriceAndRate: true, QuantityOnHand: true } }
    : {};

  // Attempt 1: the minimal sparse update — only the flags we need.
  const attempts = [
    {
      label: "sparse",
      body: {
        Id: prefs.Id,
        SyncToken: prefs.SyncToken,
        sparse: true,
        AccountingInfoPrefs: {
          ClassTrackingPerTxnLine: true,
          TrackDepartments: true,
        },
        ...inventoryPrefs,
      },
    },
    // Attempt 2: a full update, minus the fields QBO only ever echoes.
    { label: "full", body: fullUpdateBody(prefs, needsInventory) },
  ];

  const failures = [];
  for (const attempt of attempts) {
    try {
      await qb.post("preferences", attempt.body);
    } catch (error) {
      failures.push(`${attempt.label}: ${error.message}`);
      continue;
    }
    // Verify against a fresh read. A 200 does not prove the flags stuck —
    // this is the same class of silent no-op the loader exists to catch.
    const caps = describeCapabilities(await readPreferences(qb));
    if (!missingRequirements(caps, { needsInventory }).length) return caps;
    failures.push(`${attempt.label}: accepted but the settings did not change`);
  }

  throw new PreferencesNotWritableError(failures.join("; "));
}

export function formatCapabilities(caps) {
  const onOff = (value) => (value ? "on" : "OFF");
  return [
    `class tracking: ${onOff(caps.classTracking)}` +
      (caps.classTracking ? ` (per-line: ${onOff(caps.classPerLine)}, per-txn: ${onOff(caps.classPerTxn)})` : ""),
    `location tracking (${caps.departmentTerminology}): ${onOff(caps.trackDepartments)}`,
    `inventory tracking: ${onOff(caps.trackInventory)}`,
    `multicurrency: ${onOff(caps.multiCurrency)}` +
      (caps.multiCurrency && caps.homeCurrency ? ` (home ${caps.homeCurrency})` : ""),
  ].join("; ");
}
