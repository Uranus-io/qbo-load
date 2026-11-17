// Which records a small workbook shares with a full one, and whether a full
// workbook can be loaded on top of an ID map the small one built.
//
// The four full workbooks describe one company. They share every ExternalId
// they have in common, and they differ in three ways that have nothing to do
// with what a record IS:
//
//   dates           each workbook sits at its own point on the calendar, and
//                   the date shifter moves it again before a load
//   spelled-out     the multicurrency and inventory workbooks write out what
//   defaults        the plain one leaves blank: CurrencyRef USD, ExchangeRate
//                   1, TrackQtyOnHand 0, LineType AccountBased
//   float residue   "562556.0" for reference number 562556
//
// ...and in two ways that do: a record can be in another currency, or move
// stock, in one workbook and not in another. Once the first three are set
// aside, a record whose content agrees across workbooks is the same record,
// and the QBO id an ID map holds for it is right for it in all of them. That
// is what lets a full workbook be loaded on top of the starter dataset: the
// loader skips the records the starter already created and points everything
// else at them.
import { DEFAULT_HOME_CURRENCY } from "./dataset-features.mjs";
import { STEPS } from "./steps.mjs";
import { sheetToObjects } from "./xlsx-reader.mjs";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const FLOAT_RESIDUE = /^(-?\d+)\.0+$/;

// Every sheet the loader creates records from, once each, in load order, with
// the line sheet that belongs to it.
export const SUBSET_SHEETS = (() => {
  const sheets = [];
  for (const step of STEPS) {
    if (sheets.some((entry) => entry.sheet === step.sheet)) continue;
    sheets.push({
      sheet: step.sheet,
      lines: step.linesSheet ? { sheet: step.linesSheet, parentKey: step.linesParentKey } : undefined,
    });
  }
  return sheets;
})();

// The value a column has when a workbook leaves it blank or does not carry it
// at all. Applied to every row, so a sheet without the column and a sheet
// that spells the default out produce the same signature.
const IMPLIED = {
  CurrencyRef: DEFAULT_HOME_CURRENCY,
  ExchangeRate: "1",
  TrackQtyOnHand: "0",
  LineType: "AccountBased",
};

// Derived from the face amount and the rate, both of which are compared.
const IGNORED = new Set(["HomeTotalAmt"]);

function canonical(column, raw) {
  let value = String(raw ?? "").trim();
  if (ISO_DATE.test(value)) return "<date>";
  value = value.replace(FLOAT_RESIDUE, "$1");
  if (column === "TrackQtyOnHand") value = /^(true|1)$/i.test(value) ? "1" : "0";
  return value;
}

// One row as a comparable map: dates reduced to "a date is here", defaults
// filled in, blanks dropped.
function normalized(row) {
  const out = new Map();
  for (const [column, raw] of Object.entries(row)) {
    if (IGNORED.has(column)) continue;
    const value = canonical(column, raw);
    if (value !== "") out.set(column, value);
  }
  for (const [column, value] of Object.entries(IMPLIED)) {
    if (!out.has(column)) out.set(column, value);
  }
  return out;
}

function signatureOf(map) {
  return JSON.stringify([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function rowsOf(wb, sheet) {
  const raw = wb?.[sheet];
  return raw ? sheetToObjects(raw) : [];
}

// Every record the loader would create from a workbook, keyed by sheet and
// then ExternalId, each with its lines (in LineNum order) and a signature
// that is equal exactly when two records are the same record.
export function recordsOf(wb) {
  const bySheet = new Map();
  for (const { sheet, lines } of SUBSET_SHEETS) {
    const linesByParent = new Map();
    if (lines) {
      for (const line of rowsOf(wb, lines.sheet)) {
        const parent = line[lines.parentKey];
        if (!linesByParent.has(parent)) linesByParent.set(parent, []);
        linesByParent.get(parent).push(line);
      }
    }
    const records = new Map();
    for (const row of rowsOf(wb, sheet)) {
      if (!row.ExternalId) continue;
      const own = (linesByParent.get(row.ExternalId) || [])
        .map((line, index) => ({ line, index }))
        .sort((a, b) => Number(a.line.LineNum || 0) - Number(b.line.LineNum || 0) || a.index - b.index)
        .map(({ line }) => line);
      const fields = normalized(row);
      const lineFields = own.map(normalized);
      records.set(row.ExternalId, {
        sheet,
        row,
        lines: own,
        fields,
        lineFields,
        signature: [signatureOf(fields), ...lineFields.map(signatureOf)].join("\n"),
      });
    }
    bySheet.set(sheet, records);
  }
  return bySheet;
}

// Records that belong to the inventory or multicurrency world, with why.
//
// The seeds are the obvious ones: an Inventory item, an Inventory asset
// account or one an Inventory item posts to, an item-based (stock) line, and
// anything written in a currency other than the home one. Everything that
// refers to a tainted record is tainted with it, followed until nothing
// changes: an invoice selling hardware, the payment for that invoice, the
// deposit sweeping that payment. Comparing whole cell values against
// ExternalIds is exact, because ExternalIds are unique across the workbook.
export function taintedRecords(wb, homeCurrency = DEFAULT_HOME_CURRENCY) {
  const records = [...recordsOf(wb).values()].flatMap((sheet) => [...sheet.values()]);
  const tainted = new Map();
  const taint = (id, reasons) => {
    const current = tainted.get(id) || new Set();
    const before = current.size;
    for (const reason of reasons) current.add(reason);
    tainted.set(id, current);
    return current.size !== before;
  };

  const isForeignCode = (value) => {
    const code = String(value ?? "").trim();
    return code !== "" && code !== homeCurrency;
  };
  const inventoryItems = new Set(
    rowsOf(wb, "04_Items")
      .filter((row) => String(row.Type || "").trim() === "Inventory" || canonical("TrackQtyOnHand", row.TrackQtyOnHand) === "1")
      .map((row) => row.ExternalId)
  );
  const inventoryAccounts = new Set(
    rowsOf(wb, "01_Accounts").filter((row) => row.AccountSubType === "Inventory").map((row) => row.ExternalId)
  );
  for (const row of rowsOf(wb, "04_Items")) {
    if (!inventoryItems.has(row.ExternalId)) continue;
    for (const column of ["AssetAccountRef", "IncomeAccountRef", "ExpenseAccountRef"]) {
      if (row[column]) inventoryAccounts.add(row[column]);
    }
  }

  for (const record of records) {
    const id = record.row.ExternalId;
    const all = [record.row, ...record.lines];
    if (inventoryItems.has(id) || inventoryAccounts.has(id)) taint(id, ["inventory"]);
    if (record.lines.some((line) => String(line.LineType || "").trim() === "ItemBased")) taint(id, ["inventory"]);
    if (all.some((row) => isForeignCode(row.CurrencyRef))) taint(id, ["foreign currency"]);
    if (all.some((row) => String(row.ExchangeRate ?? "").trim() !== "" && Number(row.ExchangeRate) !== 1)) {
      taint(id, ["foreign currency"]);
    }
  }

  // Every other ExternalId a record names, from its own cells and its lines'.
  const references = new Map(
    records.map((record) => {
      const id = record.row.ExternalId;
      const values = new Set();
      for (const row of [record.row, ...record.lines]) {
        for (const value of Object.values(row)) {
          const text = String(value ?? "").trim();
          if (text && text !== id) values.add(text);
        }
      }
      return [id, values];
    })
  );
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, values] of references) {
      for (const value of values) {
        const reasons = tainted.get(value);
        if (reasons && taint(id, reasons)) changed = true;
      }
    }
  }
  return tainted;
}

// The pool a starter dataset is drawn from: the records every workbook holds,
// holds identically, and holds as neither an inventory nor a foreign-currency
// record. Returns sheet -> Set of ExternalIds.
export function sharedRecords(workbooks) {
  const indexes = workbooks.map((wb) => recordsOf(wb));
  const taints = workbooks.map((wb) => taintedRecords(wb));
  const shared = new Map();
  for (const { sheet } of SUBSET_SHEETS) {
    const ids = new Set();
    for (const [id, record] of indexes[0].get(sheet) || []) {
      if (taints.some((tainted) => tainted.has(id))) continue;
      if (indexes.every((index) => index.get(sheet)?.get(id)?.signature === record.signature)) ids.add(id);
    }
    shared.set(sheet, ids);
  }
  return shared;
}

// What differs between two versions of one record, for a person to read.
export function describeDifference(a, b) {
  const columns = [...new Set([...a.fields.keys(), ...b.fields.keys()])].sort();
  const changed = columns
    .filter((column) => a.fields.get(column) !== b.fields.get(column))
    .map((column) => `${column} ${a.fields.get(column) ?? "(blank)"} vs ${b.fields.get(column) ?? "(blank)"}`);
  if (a.lineFields.length !== b.lineFields.length) {
    changed.push(`${a.lineFields.length} line(s) vs ${b.lineFields.length}`);
  } else {
    a.lineFields.forEach((line, index) => {
      if (signatureOf(line) !== signatureOf(b.lineFields[index])) changed.push(`line ${index + 1} differs`);
    });
  }
  return changed.join("; ") || "differs";
}

// Whether `full` holds every record of `subset`, unchanged. This is the
// condition for loading `full` on top of an ID map built from `subset`.
export function checkExtends(subset, full) {
  const small = recordsOf(subset);
  const large = recordsOf(full);
  const problems = [];
  let checked = 0;
  for (const { sheet } of SUBSET_SHEETS) {
    for (const [id, record] of small.get(sheet) || []) {
      checked++;
      const other = large.get(sheet)?.get(id);
      if (!other) problems.push(`${sheet} ${id}: not in the full workbook`);
      else if (other.signature !== record.signature) problems.push(`${sheet} ${id}: ${describeDifference(record, other)}`);
    }
  }
  return { ok: problems.length === 0, checked, problems };
}

// May an ID map built from the `saved` dataset be used to load `workbook`?
//
//   the same records                 yes
//   saved is the starter, and workbook  yes: that is a full workbook loaded on
//   holds every starter record          top of the starter
//   unchanged
//   anything else                    no; see run-load for what goes wrong
//
// `starter` is { workbook, fingerprint } for the starter dataset on disk, or
// undefined when there is none. The fingerprint has to match the saved one:
// a starter rebuilt since the map was made is not the starter the map describes.
export function datasetChangeVerdict({ saved, current, starter, workbook }) {
  if (!saved?.hash || saved.hash === current.hash) return { allowed: true, changed: false };
  if (starter && saved.hash === starter.fingerprint.hash) {
    const extension = checkExtends(starter.workbook, workbook);
    return extension.ok
      ? { allowed: true, changed: true, extendsStarter: true, checked: extension.checked }
      : { allowed: false, changed: true, fromStarter: true, problems: extension.problems };
  }
  return { allowed: false, changed: true };
}

// The starter dataset's newest date is not a transaction. It is a row in
// _ReadMe holding the newest date of the full timeline the starter was cut from.
// The date shifter anchors on the newest date anywhere in a workbook, so this
// row lands the starter where a full workbook shifted the same day would land.
// The shifter moves it along with everything else, so after a shift it says
// where the starter's timeline now ends, which is the date a full workbook
// loaded on top has to be anchored to as well.
export const TIMELINE_END_LABEL = "Timeline end";

export function timelineEnd(wb) {
  const row = (wb?._ReadMe || []).find((cells) => cells?.[0] === TIMELINE_END_LABEL);
  return ISO_DATE.test(row?.[1] ?? "") ? row[1] : undefined;
}
