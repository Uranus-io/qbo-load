import { sheetToObjects } from "./xlsx-reader.mjs";
import { queryAll } from "./qbo-query.mjs";

const SYSTEM_ACCOUNT_SUBTYPES = new Set([
  "AccountsReceivable",
  "AccountsPayable",
  "UndepositedFunds",
  "RetainedEarnings",
]);

function normalize(value) {
  return String(value || "").trim().toLocaleLowerCase("en-US");
}

function exactNameMatches(records, name) {
  const wanted = normalize(name);
  return records.filter((record) => normalize(record.Name || record.DisplayName) === wanted);
}

function mapEntry(idMap, row, record, type, reason) {
  if (idMap[row.ExternalId]) return false;
  idMap[row.ExternalId] = {
    qbo_id: String(record.Id),
    type,
    note: `matched existing ${reason}`,
  };
  return true;
}

// Sheets whose rows are matched to existing QBO records by exact name (see
// matchExistingReferences below). Beyond the original system-account/term/
// payment-method bootstrap, this also covers master-data entities (classes,
// locations, items, vendors, employees, customers): a full-load run against
// a company that already has this dataset (e.g. a prior run that created
// live records but never persisted them into id_map.json) would otherwise
// hit "Duplicate Name Exists" on every one of them, and then cascade into
// "No QBO id mapped" build errors on every downstream row that references
// them. 08_SubCustomers reuses the "Customer" query — sub-customers are Job
// customers, the same QBO entity type as 07_Customers.
const NAME_MATCHED_SHEETS = [
  { sheet: "02_Terms", entity: "Term", type: "Term" },
  { sheet: "03_PaymentMethods", entity: "PaymentMethod", type: "PaymentMethod" },
  { sheet: "03A_Classes", entity: "Class", type: "Class" },
  { sheet: "03B_Locations", entity: "Department", type: "Department" },
  { sheet: "04_Items", entity: "Item", type: "Item" },
  { sheet: "05_Vendors", entity: "Vendor", type: "Vendor", nameField: "DisplayName" },
  { sheet: "06_Employees", entity: "Employee", type: "Employee", nameField: "DisplayName" },
  { sheet: "07_Customers", entity: "Customer", type: "Customer", nameField: "DisplayName" },
  { sheet: "08_SubCustomers", entity: "Customer", type: "Customer", nameField: "DisplayName" },
];

// A name match is not enough when the row carries a currency.
//
// CurrencyRef is immutable on a Customer or Vendor once the record has any
// transaction, so reusing a same-named USD record for a workbook's CAD one
// produces a record whose currency can NEVER be corrected — and then every
// CAD transaction against it is rejected for disagreeing with its party.
// Reusing the record is the destructive option here, so a currency
// disagreement makes the candidate ineligible rather than merely suspect.
function currencyAgrees(row, record) {
  const wanted = String(row?.CurrencyRef || "").trim();
  if (!wanted) return true; // single-currency workbook: nothing to disagree with
  const held = String(record?.CurrencyRef?.value || "").trim();
  if (!held) return true; // company is not multicurrency; the preference gate owns that
  return held === wanted;
}

// A fresh QBO company already owns several system-managed accounts and often
// ships with common terms/payment methods. Match only unambiguous records so
// the loader neither recreates protected records nor guesses between duplicates.
//
// The full-table reads run one at a time. Issued all at once (nine of them,
// Customer alone several 1000-row pages) they made QBO answer one with
// "Request Timed Out" (code 10000). Pass a `qb` whose query() retries.
export async function matchExistingReferences(qb, workbook, idMap) {
  const entities = [...new Set(NAME_MATCHED_SHEETS.map((s) => s.entity))];
  const accounts = await queryAll(qb, "Account");
  const recordsByEntity = {};
  for (const entity of entities) recordsByEntity[entity] = await queryAll(qb, entity);

  const matched = [];
  const ambiguous = [];

  for (const row of sheetToObjects(workbook["01_Accounts"])) {
    if (idMap[row.ExternalId]) continue;
    let candidates = exactNameMatches(accounts, row.Name).filter(
      (record) => !row.AccountType || normalize(record.AccountType) === normalize(row.AccountType)
    );
    if (candidates.length === 0 && SYSTEM_ACCOUNT_SUBTYPES.has(row.AccountSubType)) {
      candidates = accounts.filter((record) => record.AccountSubType === row.AccountSubType);
    }
    if (candidates.length === 1 && mapEntry(idMap, row, candidates[0], "Account", "account by name/type or system subtype")) {
      matched.push(row.ExternalId);
    } else if (candidates.length > 1) {
      ambiguous.push(`${row.ExternalId} (${row.Name})`);
    }
  }

  for (const { sheet, entity, type, nameField } of NAME_MATCHED_SHEETS) {
    const records = recordsByEntity[entity];
    for (const row of sheetToObjects(workbook[sheet])) {
      if (idMap[row.ExternalId]) continue;
      const wanted = row[nameField || "Name"];
      const byName = exactNameMatches(records, wanted);
      const candidates = byName.filter((record) => currencyAgrees(row, record));
      if (candidates.length === 1 && mapEntry(idMap, row, candidates[0], type, `${type} by exact name`)) {
        matched.push(row.ExternalId);
      } else if (candidates.length > 1) {
        ambiguous.push(`${row.ExternalId} (${wanted})`);
      } else if (byName.length && !candidates.length) {
        // Named the same, but in another currency. Left unmapped on purpose:
        // the loader will try to create it and QBO's duplicate-name error is
        // a far better outcome than a permanently wrong currency.
        ambiguous.push(
          `${row.ExternalId} (${wanted}) exists in ${byName
            .map((r) => String(r.CurrencyRef?.value || "?"))
            .join("/")} but the workbook wants ${row.CurrencyRef}`
        );
      }
    }
  }

  return { matched, ambiguous };
}
