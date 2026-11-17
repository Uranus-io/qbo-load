// Builds the Basic path's dataset, data/starter/NimbusStack_QBO_Starter.xlsx, from
// the four full workbooks.
//
// What it has to be, and why:
//
//   A subset of EVERY full workbook. Each starter record exists in all four with
//   the same content, dates aside (see dataset-subset.mjs). So after the starter
//   is loaded, any full workbook can be loaded into the same company: the
//   loader finds the starter's records in the ID map, skips them, and points
//   everything else at them.
//
//   Nothing inventory or multicurrency. No stock items or stock lines, no
//   foreign-currency account, customer, vendor or transaction, and none of
//   the sheets or columns that carry them: the starter is written on the plain
//   USD workbook's layout. Every tool therefore treats it as a plain USD
//   workbook — the company needs only class and location tracking, and the
//   date shifter moves it by days.
//
//   Whole customers and vendors. A party is taken only if every transaction
//   naming it, in every workbook, qualifies, and then it is taken with all of
//   them. Nothing a full workbook adds later is linked to a starter transaction,
//   so no payment loaded later lands on an invoice the starter created.
//
//   Every load step. At least one record of each kind the loader creates, so
//   a starter load exercises the whole pipeline — the deposit included, which is
//   only taken together with the receipts it sweeps.
//
// The output is deterministic: the same four workbooks always produce the
// same starter, and the tests check that the committed one is current.
//
// Usage:
//   npm run build-starter              write data/starter/NimbusStack_QBO_Starter.xlsx
//   npm run build-starter -- --check   exit 1 if the committed starter is out of date
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { readWorkbook, readWorkbookFromBuffer, sheetToObjects } from "./xlsx-reader.mjs";
import { rebuildWorkbook } from "./xlsx-writer.mjs";
import {
  DATA_DIR,
  FULL_DATASETS,
  STARTER_DATASET_PATH,
  originalDatasetPath,
  pristineDatasetPath,
} from "./dataset-path.mjs";
import {
  SUBSET_SHEETS,
  TIMELINE_END_LABEL,
  checkExtends,
  sharedRecords,
  taintedRecords,
  timelineEnd,
} from "./dataset-subset.mjs";
import { detectFeatures } from "./dataset-features.mjs";
import { validateWorkbook } from "./validate-dataset.mjs";
import { computePreflight } from "./reconcile-preflight.mjs";
import { METRICS, mapMetrics } from "./reconciliation-metrics.mjs";
import { latestDate } from "./shift-dataset-dates.mjs";
import { STEPS } from "./steps.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const CUSTOMER_COUNT = 10;
const VENDOR_COUNT = 3;
// The opening balances and one of each monthly entry that follows them:
// payroll, deferred revenue recognition, depreciation.
const JOURNAL_ENTRY_COUNT = 4;

// Taken whole: small, and everything else refers to them.
const REFERENCE_SHEETS = [
  "01_Accounts",
  "02_Terms",
  "03_PaymentMethods",
  "03A_Classes",
  "03B_Locations",
  "04_Items",
  "06_Employees",
];
const CUSTOMER_TRANSACTIONS = [
  "31_RefundReceipts",
  "13_CreditMemos",
  "09_Estimates",
  "16_SalesReceipts",
  "11_Invoices",
  "15_Payments",
];
const VENDOR_TRANSACTIONS = ["23_PurchaseOrders", "25_VendorCredits", "20_Expenses", "17_Bills", "19_BillPayments"];
const PARTY_COLUMNS = ["CustomerRef", "VendorRef", "EntityRef_Vendor"];
// Not tied to a customer or vendor, so taken as they come.
const UNATTACHED = { "21_JournalEntries": JOURNAL_ENTRY_COUNT, "29_Transfers": Infinity, "30_CreditCardPayments": Infinity };

// Only the notes that stay true of a slice; the full workbooks' notes
// describe the full data ("incl. 1 closed PO", "$412.36 interest").
const RECONCILIATION_NOTES = {
  creditMemos: "Unapplied",
  vendorCredits: "Unapplied",
  purchaseOrders: "Non-posting",
  jeOutOfBalance: "Must be 0.00",
};

const NOUNS = {
  "01_Accounts": ["account", "accounts"],
  "02_Terms": ["term", "terms"],
  "03_PaymentMethods": ["payment method", "payment methods"],
  "03A_Classes": ["class", "classes"],
  "03B_Locations": ["location", "locations"],
  "04_Items": ["service item", "service items"],
  "05_Vendors": ["vendor", "vendors"],
  "06_Employees": ["employee", "employees"],
  "07_Customers": ["customer", "customers"],
  "08_SubCustomers": ["sub-customer", "sub-customers"],
  "09_Estimates": ["estimate", "estimates"],
  "11_Invoices": ["invoice", "invoices"],
  "13_CreditMemos": ["credit memo", "credit memos"],
  "15_Payments": ["payment", "payments"],
  "16_SalesReceipts": ["sales receipt", "sales receipts"],
  "17_Bills": ["bill", "bills"],
  "19_BillPayments": ["bill payment", "bill payments"],
  "20_Expenses": ["expense", "expenses"],
  "21_JournalEntries": ["journal entry", "journal entries"],
  "23_PurchaseOrders": ["purchase order", "purchase orders"],
  "25_VendorCredits": ["vendor credit", "vendor credits"],
  "27_Deposits": ["deposit", "deposits"],
  "29_Transfers": ["transfer", "transfers"],
  "30_CreditCardPayments": ["credit card payment", "credit card payments"],
  "31_RefundReceipts": ["refund receipt", "refund receipts"],
};

function rowsOf(wb, sheet) {
  const raw = wb?.[sheet];
  return raw ? sheetToObjects(raw) : [];
}

const round2 = (n) => Math.round(n * 100) / 100;

// `count` picks spread evenly through `candidates`, so a fill draws from the
// whole range of customers (enterprise, mid-market, self-serve, ...) rather
// than from whichever segment happens to sort first.
function spread(candidates, count) {
  if (count <= 0 || !candidates.length) return [];
  if (candidates.length <= count) return [...candidates];
  const step = candidates.length / count;
  return Array.from({ length: count }, (_, index) => candidates[Math.floor(index * step + step / 2)]);
}

// Which records go in. Returns sheet -> Set of ExternalIds.
export function selectStarter(workbooks) {
  const base = workbooks[0];
  const shared = sharedRecords(workbooks);
  const isShared = (sheet, id) => shared.get(sheet)?.has(id) ?? false;

  // Every transaction naming each party, in any workbook.
  const transactionsOf = new Map();
  for (const wb of workbooks) {
    for (const sheet of [...CUSTOMER_TRANSACTIONS, ...VENDOR_TRANSACTIONS]) {
      for (const row of rowsOf(wb, sheet)) {
        for (const column of PARTY_COLUMNS) {
          if (!row[column]) continue;
          if (!transactionsOf.has(row[column])) transactionsOf.set(row[column], new Map());
          transactionsOf.get(row[column]).set(row.ExternalId, sheet);
        }
      }
    }
  }
  const subCustomersOf = new Map();
  for (const row of rowsOf(base, "08_SubCustomers")) {
    if (!subCustomersOf.has(row.ParentRef)) subCustomersOf.set(row.ParentRef, []);
    subCustomersOf.get(row.ParentRef).push(row.ExternalId);
  }

  // A party qualifies only if all of its transactions do, everywhere: one
  // stock invoice in an inventory workbook, or one CAD payment in a
  // multicurrency one, rules it out.
  const isWhole = (party, sheet) =>
    isShared(sheet, party) &&
    [...(transactionsOf.get(party) || [])].every(([id, txnSheet]) => isShared(txnSheet, id)) &&
    (subCustomersOf.get(party) || []).every((id) => isShared("08_SubCustomers", id));
  const customers = rowsOf(base, "07_Customers").map((row) => row.ExternalId).filter((id) => isWhole(id, "07_Customers"));
  const vendors = rowsOf(base, "05_Vendors").map((row) => row.ExternalId).filter((id) => isWhole(id, "05_Vendors"));

  const sizeOf = (party) => transactionsOf.get(party)?.size ?? 0;
  const has = (party, sheet) => [...(transactionsOf.get(party)?.values() || [])].includes(sheet);
  const smallest = (candidates) =>
    [...candidates].sort((a, b) => sizeOf(a) - sizeOf(b) || (a < b ? -1 : a > b ? 1 : 0))[0];

  // The deposit comes first: it can only be taken with every receipt it
  // sweeps, so it decides some of the customers.
  const chosenCustomers = [];
  const chosenDeposits = [];
  const receiptParty = new Map(
    ["15_Payments", "16_SalesReceipts"].flatMap((sheet) => rowsOf(base, sheet).map((row) => [row.ExternalId, row.CustomerRef]))
  );
  const depositLines = rowsOf(base, "28_Deposit_Lines");
  for (const deposit of rowsOf(base, "27_Deposits")) {
    if (!isShared("27_Deposits", deposit.ExternalId)) continue;
    const parties = depositLines
      .filter((line) => line.DepositExternalId === deposit.ExternalId && line.LinkedTxnExternalId)
      .map((line) => receiptParty.get(line.LinkedTxnExternalId));
    if (parties.every((party) => party && customers.includes(party))) {
      chosenDeposits.push(deposit.ExternalId);
      for (const party of parties) if (!chosenCustomers.includes(party)) chosenCustomers.push(party);
      break;
    }
  }

  // Then one customer for each kind of transaction no chosen customer has
  // yet, and one with sub-customers, smallest first.
  for (const sheet of CUSTOMER_TRANSACTIONS) {
    if (chosenCustomers.some((party) => has(party, sheet))) continue;
    const pick = smallest(customers.filter((party) => has(party, sheet) && !chosenCustomers.includes(party)));
    if (pick) chosenCustomers.push(pick);
  }
  if (!chosenCustomers.some((party) => subCustomersOf.has(party))) {
    const pick = smallest(customers.filter((party) => subCustomersOf.has(party) && !chosenCustomers.includes(party)));
    if (pick) chosenCustomers.push(pick);
  }
  chosenCustomers.push(
    ...spread(
      customers.filter((party) => has(party, "11_Invoices") && !chosenCustomers.includes(party)),
      CUSTOMER_COUNT - chosenCustomers.length
    )
  );

  const chosenVendors = [];
  for (const sheet of VENDOR_TRANSACTIONS) {
    if (chosenVendors.some((party) => has(party, sheet))) continue;
    const pick = smallest(vendors.filter((party) => has(party, sheet) && !chosenVendors.includes(party)));
    if (pick) chosenVendors.push(pick);
  }
  chosenVendors.push(
    ...spread(
      vendors.filter((party) => has(party, "17_Bills") && !chosenVendors.includes(party)),
      VENDOR_COUNT - chosenVendors.length
    )
  );

  const selected = new Map(SUBSET_SHEETS.map(({ sheet }) => [sheet, new Set()]));
  for (const sheet of REFERENCE_SHEETS) for (const id of shared.get(sheet)) selected.get(sheet).add(id);
  for (const id of chosenCustomers) selected.get("07_Customers").add(id);
  for (const id of chosenVendors) selected.get("05_Vendors").add(id);
  for (const party of chosenCustomers) {
    for (const id of subCustomersOf.get(party) || []) selected.get("08_SubCustomers").add(id);
  }
  const parties = new Set([...chosenCustomers, ...chosenVendors]);
  for (const sheet of [...CUSTOMER_TRANSACTIONS, ...VENDOR_TRANSACTIONS]) {
    for (const row of rowsOf(base, sheet)) {
      if (PARTY_COLUMNS.some((column) => parties.has(row[column]))) selected.get(sheet).add(row.ExternalId);
    }
  }
  for (const id of chosenDeposits) selected.get("27_Deposits").add(id);
  for (const [sheet, limit] of Object.entries(UNATTACHED)) {
    const ids = rowsOf(base, sheet).map((row) => row.ExternalId).filter((id) => isShared(sheet, id));
    for (const id of ids.slice(0, limit)) selected.get(sheet).add(id);
  }
  return selected;
}

function keepRows(raw, column, ids) {
  const [header, ...rows] = raw;
  const index = header.indexOf(column);
  if (index < 0) throw new Error(`No ${column} column to select rows by`);
  return [header, ...rows.filter((row) => ids.has(row[index]))];
}

function countPhrase(sheets, sheet) {
  const count = Math.max(0, (sheets[sheet]?.length ?? 1) - 1);
  const [one, many] = NOUNS[sheet] || [sheet, sheet];
  return `${count} ${count === 1 ? one : many}`;
}

export function countRecords(sheets) {
  return SUBSET_SHEETS.reduce((total, { sheet }) => total + Math.max(0, (sheets[sheet]?.length ?? 1) - 1), 0);
}

function readMeRows(sheets, timelineEndDate) {
  const masters = ["01_Accounts", "02_Terms", "03_PaymentMethods", "03A_Classes", "03B_Locations", "04_Items", "06_Employees", "07_Customers", "08_SubCustomers", "05_Vendors"];
  const transactions = SUBSET_SHEETS.map(({ sheet }) => sheet).filter((sheet) => !masters.includes(sheet));
  return [
    ["NimbusStack Inc. — QBO Sandbox Starter Dataset"],
    [
      "Purpose",
      "The Basic path's dataset (npm run basic): a small slice of the NimbusStack company that loads in a few minutes.",
    ],
    [
      "Built from",
      "The four full workbooks in data/, by nimbusstack/full-load/build-starter-dataset.mjs (npm run build-starter). " +
        "Do not edit it by hand: rebuild it.",
    ],
    [
      "Rule",
      "Every record here exists in all four full workbooks with the same content, dates aside.",
    ],
    [
      "Rule",
      "Nothing inventory or multicurrency: no stock items or stock lines, and no foreign-currency account, customer, " +
        "vendor or transaction. The company needs only class and location tracking.",
    ],
    [
      "Rule",
      "Customers and vendors come whole: each is included with all of its transactions, and only when none of them, " +
        "in any workbook, is foreign-currency, inventory, or different.",
    ],
    ["Reference data", masters.map((sheet) => countPhrase(sheets, sheet)).join(", ")],
    ["Transactions", transactions.map((sheet) => countPhrase(sheets, sheet)).join(", ")],
    ["Records", String(countRecords(sheets))],
    [],
    [TIMELINE_END_LABEL, timelineEndDate],
    [
      "",
      "Not a record: the newest date in the full workbooks (an invoice due date). The date shifter anchors on the " +
        "newest date anywhere in a workbook, so this row sets where the starter's timeline ends. It moves with every shift.",
    ],
  ];
}

// The full workbook's _LoadOrder, with the counts this slice actually has.
function loadOrderRows(template, sheets) {
  const [header, ...rows] = template;
  const sheetColumn = header.indexOf("Sheet(s)");
  const recordsColumn = header.indexOf("Records");
  const callsColumn = header.indexOf("Batch Calls");
  return [
    header,
    ...rows.map((row) => {
      const prefix = /^(\d+[A-Z]?)/.exec(String(row[sheetColumn] || ""))?.[1];
      const sheet = prefix && Object.keys(sheets).find((name) => name.startsWith(`${prefix}_`));
      if (!sheet) return row;
      const records = sheets[sheet].length - 1;
      const out = [...row];
      if (recordsColumn >= 0) out[recordsColumn] = String(records);
      if (callsColumn >= 0) out[callsColumn] = String(Math.ceil(records / 30));
      return out;
    }),
  ];
}

// The full workbook's _Reconciliation labels, with this slice's own figures.
function reconciliationRows(template, sheets) {
  const { computed } = computePreflight(sheets);
  const [header, ...rows] = template;
  const metricColumn = header.indexOf("Metric");
  const valueColumn = header.indexOf("Value");
  const notesColumn = header.indexOf("Notes");
  const mapped = mapMetrics(sheetToObjects(template));
  const keyOf = new Map([...mapped.sourceLabels].map(([key, label]) => [label, key]));
  return [
    header,
    ...rows
      .filter((row) => keyOf.has(row[metricColumn]))
      .map((row) => {
        const key = keyOf.get(row[metricColumn]);
        const out = [...row];
        out[valueColumn] = String(round2(computed[key].txn));
        if (notesColumn >= 0) out[notesColumn] = RECONCILIATION_NOTES[key] || "";
        return out;
      }),
  ];
}

// The starter, as sheet name -> row arrays, for every sheet the template has.
export function buildStarter(workbooks) {
  const base = workbooks[0];
  const selected = selectStarter(workbooks);
  const sheets = {};
  for (const { sheet, lines } of SUBSET_SHEETS) {
    sheets[sheet] = keepRows(base[sheet], "ExternalId", selected.get(sheet));
    if (lines) sheets[lines.sheet] = keepRows(base[lines.sheet], lines.parentKey, selected.get(sheet));
  }
  sheets._Reconciliation = reconciliationRows(base._Reconciliation, sheets);
  sheets._LoadOrder = loadOrderRows(base._LoadOrder, sheets);
  sheets._ReadMe = readMeRows(sheets, latestDate(base).value);
  const unknown = Object.keys(base).filter((sheet) => !(sheet in sheets));
  if (unknown.length) throw new Error(`The template has sheets the starter does not know how to fill: ${unknown.join(", ")}`);
  return sheets;
}

// Days from one ISO date to another.
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

// How far each record's dates sit from the base workbook's. One value, and
// the same as the distance between the two workbooks' newest dates, means a
// full workbook shifted to the starter's anchor lands every shared record on the
// starter's exact dates.
export function timelineOffsets(base, other) {
  const offsets = new Set();
  const theirs = new Map(SUBSET_SHEETS.flatMap(({ sheet }) => rowsOf(other, sheet).map((row) => [row.ExternalId, row])));
  for (const { sheet } of SUBSET_SHEETS) {
    for (const row of rowsOf(base, sheet)) {
      const match = theirs.get(row.ExternalId);
      if (!match) continue;
      for (const [column, value] of Object.entries(row)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(value) && /^\d{4}-\d{2}-\d{2}$/.test(match[column] ?? "")) {
          offsets.add(daysBetween(value, match[column]));
        }
      }
    }
  }
  return { offsets: [...offsets], newest: daysBetween(latestDate(base).value, latestDate(other).value) };
}

// Everything the starter promises, checked. Returns a list of problems; empty
// means it is fit to write.
export function verifyStarter(sheets, workbooks) {
  const problems = [];
  const validation = validateWorkbook(sheets).filter((result) => !result.pass);
  for (const result of validation) problems.push(`validation: ${result.name} — ${result.detail}; ${result.samples.slice(0, 3).join("; ")}`);

  const features = detectFeatures(sheets);
  if (features.inventory) problems.push("the starter carries Inventory items");
  if (features.multiCurrency) problems.push(`the starter carries several currencies: ${features.currencies.join(", ")}`);
  for (const sheet of ["01A_Currencies", "01B_ExchangeRates", "_FXSummary", "_InventoryLedger"]) {
    if (sheets[sheet]) problems.push(`the starter has a ${sheet} sheet`);
  }

  const ids = new Set(SUBSET_SHEETS.flatMap(({ sheet }) => rowsOf(sheets, sheet).map((row) => row.ExternalId)));
  workbooks.forEach((wb, index) => {
    const name = FULL_DATASETS[index] ?? `workbook ${index + 1}`;
    const extension = checkExtends(sheets, wb);
    for (const problem of extension.problems.slice(0, 5)) problems.push(`not a subset of ${name}: ${problem}`);
    for (const [id, reasons] of taintedRecords(wb)) {
      if (ids.has(id)) problems.push(`${id} is a ${[...reasons].join(" and ")} record in ${name}`);
    }
  });

  for (const step of STEPS) {
    let rows = rowsOf(sheets, step.sheet);
    if (step.rowFilter) rows = rows.filter(step.rowFilter);
    if (!rows.length) problems.push(`no record for the ${step.key} step`);
  }

  const mapped = mapMetrics(rowsOf(sheets, "_Reconciliation"));
  const { computed } = computePreflight(sheets);
  for (const metric of METRICS) {
    const target = mapped.targets.get(metric.key);
    if (target === undefined) problems.push(`_Reconciliation has no row for ${metric.label}`);
    else if (Math.abs(round2(computed[metric.key].txn - target)) >= 0.01) problems.push(`_Reconciliation ${metric.label} disagrees with the rows`);
  }

  const end = timelineEnd(sheets);
  if (!end) problems.push(`_ReadMe has no ${TIMELINE_END_LABEL} row`);
  else if (latestDate(sheets).value !== end) problems.push(`${TIMELINE_END_LABEL} ${end} is not the starter's newest date`);
  return problems;
}

// Row-for-row comparison of a built starter with a workbook read from disk.
// Trailing blank cells are not data: the writer does not write them.
export function compareWorkbooks(expected, actual) {
  const trim = (row) => {
    const out = [...(row || [])].map((cell) => String(cell ?? ""));
    while (out.length && out[out.length - 1] === "") out.pop();
    return JSON.stringify(out);
  };
  const differences = [];
  for (const sheet of new Set([...Object.keys(expected), ...Object.keys(actual || {})])) {
    const a = expected[sheet];
    const b = actual?.[sheet];
    if (!a || !b) {
      differences.push(`${sheet}: only in the ${a ? "built" : "committed"} workbook`);
      continue;
    }
    const rows = Math.max(a.length, b.length);
    for (let index = 0; index < rows; index++) {
      if (trim(a[index]) !== trim(b[index])) {
        differences.push(`${sheet} row ${index + 1}: built ${trim(a[index])}, committed ${trim(b[index])}`);
        break;
      }
    }
  }
  return differences;
}

// The four full workbooks as they were before any date shift.
export function readFullWorkbooks() {
  return FULL_DATASETS.map((name) => {
    const file = path.join(DATA_DIR, name);
    if (!existsSync(file)) throw new Error(`Full workbook not found: ${file}`);
    return readWorkbook(pristineDatasetPath(file));
  });
}

function main() {
  const check = process.argv.includes("--check");
  const workbooks = readFullWorkbooks();
  const sheets = buildStarter(workbooks);
  const problems = verifyStarter(sheets, workbooks);
  if (problems.length) {
    console.error("The starter dataset would not keep its promises, so nothing was written:");
    for (const problem of problems.slice(0, 30)) console.error(`  ${problem}`);
    process.exit(1);
  }

  const shown = path.relative(REPO_ROOT, STARTER_DATASET_PATH);
  console.log(`Starter dataset: ${countRecords(sheets)} records`);
  for (const row of sheets._ReadMe.filter((cells) => ["Reference data", "Transactions"].includes(cells[0]))) {
    console.log(`  ${row[0].padEnd(15)} ${row[1]}`);
  }
  console.log("  A subset of all four full workbooks; no inventory or multicurrency records.");
  for (const [index, wb] of workbooks.entries()) {
    const { offsets, newest } = timelineOffsets(workbooks[0], wb);
    if (offsets.length !== 1 || offsets[0] !== newest) {
      console.warn(
        `  warning: ${FULL_DATASETS[index]} is not a uniform shift of ${FULL_DATASETS[0]} (offsets ${offsets.join(", ")}), ` +
          "so a full load on top of the starter will not land on the starter's exact dates."
      );
    }
  }

  if (check) {
    if (!existsSync(STARTER_DATASET_PATH)) {
      console.error(`\n${shown} does not exist. Run npm run build-starter.`);
      process.exit(1);
    }
    const differences = compareWorkbooks(sheets, readWorkbook(pristineDatasetPath(STARTER_DATASET_PATH)));
    if (differences.length) {
      console.error(`\n${shown} is out of date with the full workbooks. Run npm run build-starter.`);
      for (const difference of differences.slice(0, 10)) console.error(`  ${difference}`);
      process.exit(1);
    }
    console.log(`\n${shown} is current.`);
    return;
  }

  const bytes = rebuildWorkbook(pristineDatasetPath(path.join(DATA_DIR, FULL_DATASETS[0])), sheets);
  const differences = compareWorkbooks(sheets, readWorkbookFromBuffer(bytes));
  if (differences.length) throw new Error(`The written workbook does not read back as built: ${differences[0]}`);
  mkdirSync(path.dirname(STARTER_DATASET_PATH), { recursive: true });
  writeFileSync(STARTER_DATASET_PATH, bytes);
  console.log(`\nWrote ${shown}`);
  // The shifter recomputes from its .original copy, so one left over from
  // the previous starter would quietly bring the previous records back.
  const stale = originalDatasetPath(STARTER_DATASET_PATH);
  if (existsSync(stale)) {
    unlinkSync(stale);
    console.log(`Removed ${path.relative(REPO_ROOT, stale)}, the date shifter's copy of the previous starter.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
