// Did QBO store each foreign master record in the currency it was sent in?
//
// It does not always. A live multicurrency load sent four vendors with
// CurrencyRef CAD or EUR — the payloads were checked, the field was there —
// and QBO created all four in USD, returning success and no warning. The same
// workbook and code loaded the same four correctly into another company. (The
// failing company issued vendor Ids from 200000001 upward, where every other
// company numbered them in sequence with its other records, so something about
// that realm's vendor handling differs; the loader cannot see why.)
//
// A party's currency cannot be changed once it has a transaction, and every
// transaction takes its currency from its party, so one silently wrong vendor
// becomes a trail of failures: its bills rejected ("You can only use one
// foreign currency per transaction"), the bill payments behind them unable to
// build, its expenses quietly booked in USD at rate 1. Reconcile reports all of
// it, but only after sixteen thousand records have been posted around it.
//
// So the load checks the masters once, after the last of them and before the
// first transaction, and stops there if any is wrong — while the wrong
// records still have no transactions attached.
import { sheetToObjects } from "./xlsx-reader.mjs";

// The records a transaction takes its currency from, and the entity each one
// is stored as. Sub-customers carry no CurrencyRef column; theirs is their
// parent's, which the caller's currencyOf supplies.
const MASTER_SHEETS = [
  { sheet: "01_Accounts", entity: "Account" },
  { sheet: "05_Vendors", entity: "Vendor" },
  { sheet: "07_Customers", entity: "Customer" },
  { sheet: "08_SubCustomers", entity: "Customer" },
];

// Steps that post master data. The first step whose type is not in this set
// posts a transaction, so the check runs just before it.
export const MASTER_TYPES = new Set([
  "Account", "Term", "PaymentMethod", "Class", "Department", "Item", "Vendor", "Employee", "Customer",
]);

// A QBO query `in (...)` list is kept short enough for the URL.
const IDS_PER_QUERY = 100;

// Every mapped master the workbook puts in a currency other than home. Home
// records are left out: a foreign code silently dropped lands as home, which
// is the failure seen, and home rows are the large majority.
export function foreignMasters(wb, idMap, features, currencyOf = () => undefined) {
  const out = [];
  for (const { sheet, entity } of MASTER_SHEETS) {
    const rows = wb?.[sheet] ? sheetToObjects(wb[sheet]) : [];
    for (const row of rows) {
      const expected = String(row.CurrencyRef || currencyOf(row.ExternalId) || "").trim();
      if (!expected || expected === features.homeCurrency) continue;
      const qboId = idMap[row.ExternalId]?.qbo_id;
      if (!qboId) continue; // not loaded; the load or reconcile reports that
      out.push({ sheet, entity, externalId: row.ExternalId, qboId: String(qboId), expected });
    }
  }
  return out;
}

// The subset QBO holds in a different currency. A record the query does not
// return is skipped rather than reported: existence is reconcile's question.
export async function findCurrencyMismatches(qb, masters) {
  const wrong = [];
  const byEntity = new Map();
  for (const master of masters) {
    if (!byEntity.has(master.entity)) byEntity.set(master.entity, []);
    byEntity.get(master.entity).push(master);
  }
  for (const [entity, list] of byEntity) {
    for (let i = 0; i < list.length; i += IDS_PER_QUERY) {
      const slice = list.slice(i, i + IDS_PER_QUERY);
      const ids = slice.map((m) => `'${m.qboId}'`).join(",");
      // select *, not select Id, CurrencyRef: QBO accepts that projection for
      // Vendor but rejects it for Customer ("Property CurrencyRef not found").
      const response = await qb.query(`select * from ${entity} where Id in (${ids}) maxresults ${IDS_PER_QUERY}`);
      const held = new Map(
        (response?.QueryResponse?.[entity] || []).map((record) => [String(record.Id), record.CurrencyRef?.value])
      );
      for (const master of slice) {
        const actual = held.get(master.qboId);
        if (actual !== undefined && actual !== master.expected) wrong.push({ ...master, actual });
      }
    }
  }
  return wrong;
}
