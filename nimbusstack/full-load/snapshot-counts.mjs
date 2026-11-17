// Record-count snapshots: what the company held BEFORE the upload, what it
// holds after, and whether the difference is exactly what the load claims to
// have created.
//
// Field-level reconciliation compares records it can find. It cannot notice a
// whole entity type that never arrived, or records created twice by a retry
// after an ambiguous transport failure (see LOAD_RECOVERY.md) — in both cases
// there is nothing wrong with the records it inspects. A count taken before
// the first batch is the only way to tell "QBO had 90 accounts already" from
// "the load created 90 accounts", because a sandbox is never empty: it ships
// with system accounts, default terms and payment methods, and the loader
// deliberately reuses them instead of recreating them.
//
// Usage:
//   node snapshot-counts.mjs              capture the pre-upload baseline
//   node snapshot-counts.mjs --force      overwrite an existing baseline
//   node snapshot-counts.mjs --compare    re-count and diff against it
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { resolveDatasetOrExit } from "./dataset-path.mjs";
import { countOf, queryAll } from "./qbo-query.mjs";
import { createQboClient } from "../qbo-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");


// Every entity this dataset touches, in load order. `key` is the column in a
// snapshot; `entity` is the QBO type queried. Customers appear twice because
// sub-customers are not a separate QBO type — they are Customers with
// Job=true — and counting them together would hide whichever one failed.
export const ENTITIES = [
  { key: "Account", entity: "Account", sheet: "01_Accounts", label: "Account" },
  { key: "Term", entity: "Term", sheet: "02_Terms", label: "Term" },
  { key: "PaymentMethod", entity: "PaymentMethod", sheet: "03_PaymentMethods", label: "PaymentMethod" },
  { key: "Class", entity: "Class", sheet: "03A_Classes", label: "Class" },
  { key: "Department", entity: "Department", sheet: "03B_Locations", label: "Department (UI: Location)" },
  { key: "Item", entity: "Item", sheet: "04_Items", label: "Item" },
  { key: "Vendor", entity: "Vendor", sheet: "05_Vendors", label: "Vendor" },
  { key: "Employee", entity: "Employee", sheet: "06_Employees", label: "Employee" },
  { key: "Customer", entity: "Customer", sheet: "07_Customers", label: "Customer (top level)", job: false },
  { key: "CustomerSub", entity: "Customer", sheet: "08_SubCustomers", label: "Customer (sub / Job)", job: true },
  { key: "Estimate", entity: "Estimate", sheet: "09_Estimates", label: "Estimate" },
  { key: "Invoice", entity: "Invoice", sheet: "11_Invoices", label: "Invoice" },
  { key: "CreditMemo", entity: "CreditMemo", sheet: "13_CreditMemos", label: "CreditMemo" },
  { key: "Payment", entity: "Payment", sheet: "15_Payments", label: "Payment" },
  { key: "SalesReceipt", entity: "SalesReceipt", sheet: "16_SalesReceipts", label: "SalesReceipt" },
  { key: "Bill", entity: "Bill", sheet: "17_Bills", label: "Bill" },
  { key: "BillPayment", entity: "BillPayment", sheet: "19_BillPayments", label: "BillPayment" },
  { key: "Purchase", entity: "Purchase", sheet: "20_Expenses", label: "Purchase (Expense)" },
  { key: "JournalEntry", entity: "JournalEntry", sheet: "21_JournalEntries", label: "JournalEntry" },
  { key: "PurchaseOrder", entity: "PurchaseOrder", sheet: "23_PurchaseOrders", label: "PurchaseOrder (non-posting)" },
  { key: "VendorCredit", entity: "VendorCredit", sheet: "25_VendorCredits", label: "VendorCredit" },
  { key: "RefundReceipt", entity: "RefundReceipt", sheet: "31_RefundReceipts", label: "RefundReceipt" },
  { key: "Deposit", entity: "Deposit", sheet: "27_Deposits", label: "Deposit" },
  { key: "Transfer", entity: "Transfer", sheet: "29_Transfers", label: "Transfer" },
  // `entity` is what the QUERY language calls it, which for this one is not
  // what the loader posts under (CreditCardPayment) — see steps.mjs.
  { key: "CreditCardPayment", entity: "CreditCardPaymentTxn", sheet: "30_CreditCardPayments", label: "CreditCardPayment" },
];

// Entities counted for context only: ones the QBO UI mixes into the same
// screens as entities the load creates, but which the dataset itself never
// creates. A context row must stay FLAT across a load — if one moves,
// something other than this loader wrote to the company.
//
// Deposit, VendorCredit, Transfer and RefundReceipt lived here until the
// extended workbook started creating all four. Leaving them would have
// inverted the check: every record the load correctly created would have
// been reported as an intruder. They now sit in ENTITIES with their sheets,
// where a delta is expected rather than alarming, and this list is empty —
// kept, not deleted, because the next dataset that stops short of some
// entity needs exactly this behaviour back.
export const CONTEXT_ENTITIES = [];

export const ALL_ENTITIES = [...ENTITIES, ...CONTEXT_ENTITIES];

// A QBO screen is not a QBO entity. These are the groupings that reliably
// cause a hand-counted UI number to disagree with an API count.
export const UI_GROUPINGS = [
  'QBO "Expenses" screen = Purchase + Bill + VendorCredit + BillPayment, and it applies a date filter.',
  'QBO "Money received" = Payment + SalesReceipt + Deposit.',
  'QBO "Location" is the API entity Department.',
  "A sub-customer is a Customer with Job=true, not a separate entity.",
];

// QBO creates accounts by itself, on its own schedule, as a side effect of
// posting transactions: an unapplied customer payment raises "Unapplied Cash
// Payment Income", a billable expense raises "Billable Expense Income", and
// they can appear minutes after the load that triggered them.
//
// An earlier version tried to recognise these by AccountSubType against a
// hand-written list. That was guesswork about QBO's internal enum — the
// subtype behind "Billable Expense Income" is ServiceFeeIncome, which no
// amount of reading the account name would tell you — so the list was wrong
// and a clean load was reported as having duplicates.
//
// The reliable test is different, and it comes from what a duplicate
// actually IS. QBO enforces unique account names, so a record duplicated by
// a retried chunk would have to collide with the name of an account this
// load created. An account that shares no name with our work is not our
// doing, whatever QBO's reason for making it.
//
// Names are used only to LABEL the familiar ones in the output; they never
// decide whether something counts as drift.
const QBO_SYSTEM_ACCOUNT_NAMES = new Set([
  "unapplied cash payment income",
  "unapplied cash bill payment expense",
  "billable expense income",
  "opening balance equity",
  "undeposited funds",
  "retained earnings",
  "uncategorised income",
  "uncategorized income",
  "uncategorised expense",
  "uncategorized expense",
  "reconciliation discrepancies",
  "inventory asset",
  "cost of goods sold",
  "sales of product income",
  // Raised by QBO the first time a foreign transaction posts FX. A load now
  // maps the workbook's 7100 row onto it (see fx-account.mjs), so this only
  // labels one a company made before, or beside, the load.
  "exchange gain or loss",
  "realized exchange gain or loss",
  "unrealized exchange gain or loss",
]);

function normalizeAccountName(value) {
  return String(value || "").trim().toLocaleLowerCase("en-US");
}

export function isKnownQboSystemAccount(account) {
  return QBO_SYSTEM_ACCOUNT_NAMES.has(normalizeAccountName(account?.Name));
}

// Splits the accounts that appeared after the baseline but were not created
// by this load into the ones that duplicate our work (real drift) and the
// ones that do not (reported, but not the loader's doing).
export function classifyUnexpectedAccounts(accounts, idMap, baselineCapturedAt) {
  const ours = new Set(
    Object.values(idMap)
      .filter((entry) => entry.type === "Account")
      .map((entry) => String(entry.qbo_id))
  );
  const ourNames = new Set(
    accounts.filter((account) => ours.has(String(account.Id))).map((account) => normalizeAccountName(account.Name))
  );

  const cutoff = new Date(baselineCapturedAt).getTime();
  const appeared = accounts.filter((account) => {
    if (ours.has(String(account.Id))) return false;
    const created = new Date(account.MetaData?.CreateTime ?? 0).getTime();
    return Number.isFinite(created) && created > cutoff;
  });

  const duplicates = appeared.filter((account) => ourNames.has(normalizeAccountName(account.Name)));
  const foreign = appeared.filter((account) => !ourNames.has(normalizeAccountName(account.Name)));
  return {
    duplicates,
    foreign,
    recognised: foreign.filter(isKnownQboSystemAccount),
    unrecognised: foreign.filter((account) => !isKnownQboSystemAccount(account)),
  };
}

export function baselinePathFor(idMapPath) {
  return `${idMapPath}.counts-baseline.json`;
}

// Sub-customers have to be separated from top-level customers. `Job` is not
// reliably filterable across QBO minor versions, so try the cheap scalar
// count first and fall back to paging the collection and classifying locally
// rather than reporting a split that may be wrong.
async function customerCounts(qb) {
  try {
    const [total, sub] = await Promise.all([
      countOf(qb, "Customer"),
      countOf(qb, "Customer", "Job = true"),
    ]);
    return { Customer: total - sub, CustomerSub: sub, method: "count-query" };
  } catch {
    const all = await queryAll(qb, "Customer");
    const sub = all.filter((customer) => customer.Job === true).length;
    return { Customer: all.length - sub, CustomerSub: sub, method: "paged-scan" };
  }
}

// One count per entity type. Counts are scalar queries, so this stays cheap
// enough to run before every load.
export async function captureCounts(qb, { onProgress } = {}) {
  const counts = {};
  const customers = await customerCounts(qb);
  counts.Customer = customers.Customer;
  counts.CustomerSub = customers.CustomerSub;
  onProgress?.("Customer");

  for (const definition of ALL_ENTITIES) {
    if (definition.entity === "Customer") continue;
    counts[definition.key] = await countOf(qb, definition.entity);
    onProgress?.(definition.key);
  }
  return { counts, customerMethod: customers.method };
}

// How many records the ID map says this load actually CREATED, per entity.
// This is not the same as the number of source rows: the loader maps some
// rows onto records the company already had (system accounts, existing terms
// and payment methods), and those must not be expected to raise a count.
export function expectedCreated(wb, idMap) {
  const created = {};
  const matched = {};
  for (const definition of ALL_ENTITIES) {
    let createdCount = 0;
    let matchedCount = 0;
    const raw = wb?.[definition.sheet];
    for (const row of raw ? sheetToObjects(raw) : []) {
      const entry = idMap[row.ExternalId];
      if (!entry) continue;
      // run-load writes "created via full-load batch"; match-existing writes
      // "matched existing ...".
      if (String(entry.note || "").startsWith("created")) createdCount++;
      else matchedCount++;
    }
    created[definition.key] = createdCount;
    matched[definition.key] = matchedCount;
  }
  return { created, matched };
}

export function sourceRowCounts(wb) {
  const totals = {};
  for (const definition of ALL_ENTITIES) {
    const raw = wb?.[definition.sheet];
    totals[definition.key] = raw ? sheetToObjects(raw).length : 0;
  }
  return totals;
}

// The comparison itself, pure so it can be tested without a company.
// `expected` is what the ID map claims was created; a delta that differs from
// it is the signal — short means records did not land, over means something
// was created twice.
export function buildComparison({ before, after, expected = {}, matched = {}, sourceRows = {}, autoCreated = {} }) {
  return ALL_ENTITIES.map((definition) => {
    // A baseline captured by an older version will not carry entities added
    // since. Treating an absent "before" as zero would invent a delta equal
    // to the company's whole holding and report it as duplicates, so an
    // unknown starting point is reported as unknown.
    const recorded = before?.[definition.key];
    const known = recorded !== undefined && recorded !== null;
    const from = known ? Number(recorded) : null;
    const to = Number(after?.[definition.key] ?? 0);
    const delta = known ? to - from : null;
    const want = Number(expected[definition.key] ?? 0);
    // Records QBO raised on its own are accounted for, not counted as drift.
    const auto = Number(autoCreated[definition.key] ?? 0);
    const drift = known ? delta - want - auto : null;
    return {
      key: definition.key,
      label: definition.label,
      before: from,
      after: to,
      delta,
      expected: want,
      matchedExisting: Number(matched[definition.key] ?? 0),
      sourceRows: Number(sourceRows[definition.key] ?? 0),
      context: definition.context === true,
      autoCreated: auto,
      drift,
      status: !known ? "no-baseline" : drift === 0 ? "ok" : drift < 0 ? "short" : "over",
    };
  });
}

function pad(value, width) {
  return String(value).padStart(width);
}

export function printComparison(rows) {
  console.log(
    `\n${"Entity".padEnd(26)}${pad("before", 9)}${pad("created", 9)}${pad("after", 9)}${pad("delta", 8)}${pad("drift", 8)}  status`
  );
  console.log("─".repeat(84));
  for (const row of rows) {
    const unknown = row.status === "no-baseline";
    const flag = row.status === "ok" ? "ok" : row.status.toUpperCase();
    console.log(
      row.label.padEnd(26) +
        pad(unknown ? "?" : row.before, 9) +
        pad(row.expected, 9) +
        pad(row.after, 9) +
        pad(unknown ? "?" : row.delta >= 0 ? `+${row.delta}` : row.delta, 8) +
        pad(unknown ? "?" : row.drift === 0 ? "-" : row.drift > 0 ? `+${row.drift}` : row.drift, 8) +
        `  ${flag}`
    );
  }
}

function writeAtomic(filePath, value) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, filePath);
}

// Captures and stores the pre-upload baseline. Called by the CLI and, so the
// step cannot be forgotten, by run-load before its first live batch.
export async function captureBaseline(qb, baselinePath, { force = false, quiet = false } = {}) {
  if (existsSync(baselinePath) && !force) {
    const existing = JSON.parse(readFileSync(baselinePath, "utf8"));
    if (existing.realmId && existing.realmId !== qb.config.realmId) {
      throw new Error(
        `Baseline at ${baselinePath} belongs to realm ${existing.realmId}, but .env selects ${qb.config.realmId}.`
      );
    }
    if (!quiet) console.log(`[counts] baseline already captured at ${existing.capturedAt}`);
    return { baseline: existing, captured: false };
  }

  const { counts, customerMethod } = await captureCounts(
    qb,
    quiet ? {} : { onProgress: (key) => process.stdout.write(`  counting ${key} ...\r`) }
  );
  const baseline = {
    realmId: qb.config.realmId,
    environment: qb.config.environment,
    capturedAt: new Date().toISOString(),
    customerMethod,
    counts,
  };
  writeAtomic(baselinePath, baseline);
  if (!quiet) {
    const total = Object.values(counts).reduce((acc, value) => acc + value, 0);
    console.log(`[counts] pre-upload baseline captured: ${total} existing record(s) -> ${baselinePath}`.padEnd(78));
  }
  return { baseline, captured: true };
}

// Identifying detail for a single record, enough to recognise it in the QBO
// UI without dumping the whole entity.
export function describeRecord(record) {
  const bits = [`id=${record.Id}`];
  if (record.DocNumber) bits.push(`doc=${record.DocNumber}`);
  if (record.TxnDate) bits.push(record.TxnDate);
  if (record.TotalAmt !== undefined) bits.push(`$${record.TotalAmt}`);
  if (record.PaymentType) bits.push(record.PaymentType);
  if (record.PayType) bits.push(record.PayType);
  const name = record.DisplayName || record.Name;
  if (name) bits.push(name);
  if (record.AccountType) bits.push(record.AccountType);
  if (record.Job === true) bits.push("Job=true");
  const created = record.MetaData?.CreateTime;
  if (created) bits.push(`created ${String(created).slice(0, 10)}`);
  return bits.join("  ");
}

// Answers "QBO says N of this entity but the tool says M" by splitting the
// company's records into the ones this load created and the ones that were
// already there. A sandbox ships with sample data, and several QBO entities
// cover more than one thing in the UI, so the gap is usually explained rather
// than wrong — but it has to be shown, not assumed.
export async function explainEntity(qb, idMap, key, { limit = 25 } = {}) {
  const definition =
    ALL_ENTITIES.find((d) => d.key === key) || ALL_ENTITIES.find((d) => d.entity === key);
  if (!definition) {
    throw new Error(`Unknown entity "${key}". Known: ${ALL_ENTITIES.map((d) => d.key).join(", ")}`);
  }

  const [scalarCount, records] = await Promise.all([
    countOf(qb, definition.entity),
    queryAll(qb, definition.entity),
  ]);

  // Restrict to the half of Customer this row represents.
  const scoped =
    definition.entity === "Customer"
      ? records.filter((record) => (record.Job === true) === (definition.job === true))
      : records;

  const ourIds = new Set(
    Object.values(idMap)
      .filter((entry) => entry.type === definition.entity)
      .map((entry) => String(entry.qbo_id))
  );
  const ours = scoped.filter((record) => ourIds.has(String(record.Id)));
  const theirs = scoped.filter((record) => !ourIds.has(String(record.Id)));

  // Group the records we did not create by creation date: sample data that
  // shipped with the company looks very different from records created during
  // a load that went wrong.
  const byDay = new Map();
  for (const record of theirs) {
    const day = String(record.MetaData?.CreateTime || "unknown").slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + 1);
  }

  return {
    key: definition.key,
    entity: definition.entity,
    label: definition.label,
    scalarCount,
    scannedCount: records.length,
    scopedCount: scoped.length,
    createdByThisLoad: ours.length,
    preExisting: theirs.length,
    preExistingByDay: [...byDay].sort(),
    samples: theirs.slice(0, limit).map(describeRecord),
  };
}

function printExplanation(result) {
  console.log(`\n${result.label}  (QBO entity: ${result.entity})`);
  console.log("─".repeat(72));
  console.log(`  select count(*)            ${result.scalarCount}`);
  console.log(`  records actually fetched   ${result.scannedCount}`);
  if (result.scopedCount !== result.scannedCount) {
    console.log(`  matching this row          ${result.scopedCount}  (Customer split by Job)`);
  }
  if (result.scalarCount !== result.scannedCount) {
    console.log(`  NOTE: the count query and the fetched total disagree — report this.`);
  }
  console.log(`  created by this load       ${result.createdByThisLoad}   (present in id_map.json)`);
  console.log(`  already in the company     ${result.preExisting}   (not created by this load)`);

  if (result.preExistingByDay.length) {
    console.log("\n  records not created by this load, by creation date:");
    for (const [day, count] of result.preExistingByDay) {
      console.log(`    ${day}   ${count}`);
    }
  }
  if (result.samples.length) {
    console.log("\n  sample of records this load did not create:");
    for (const sample of result.samples) console.log(`    ${sample}`);
  }
  console.log("\n  Counting by hand in the QBO UI will not match this number:");
  for (const note of UI_GROUPINGS) console.log(`    - ${note}`);
}

async function main() {
  const XLSX_PATH = resolveDatasetOrExit();
  const args = process.argv.slice(2);
  const compare = args.includes("--compare");
  const force = args.includes("--force");
  const idMapArg = args.find((a) => a.startsWith("--id-map="))?.slice("--id-map=".length);
  const idMapPath = idMapArg ? path.resolve(idMapArg) : path.join(__dirname, "..", "id_map.json");
  const baselinePath = baselinePathFor(idMapPath);

  const explain = args.find((a) => a.startsWith("--explain="))?.slice("--explain=".length);

  const qb = createQboClient();
  const wb = readWorkbook(XLSX_PATH);

  if (explain) {
    let idMap = {};
    try {
      idMap = JSON.parse(readFileSync(idMapPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    console.log(`Realm ${qb.config.realmId} (${qb.config.environment})`);
    for (const key of explain.split(",")) {
      printExplanation(await explainEntity(qb, idMap, key.trim()));
    }
    return;
  }

  if (!compare) {
    const { baseline, captured } = await captureBaseline(qb, baselinePath, { force });
    const sourceRows = sourceRowCounts(wb);
    console.log(`\nRealm ${baseline.realmId} (${baseline.environment}) — counts before upload\n`);
    console.log(`${"Entity".padEnd(26)}${pad("in QBO now", 12)}${pad("in workbook", 13)}`);
    console.log("─".repeat(51));
    for (const definition of ALL_ENTITIES) {
      console.log(
        definition.label.padEnd(26) + pad(baseline.counts[definition.key] ?? 0, 12) + pad(sourceRows[definition.key], 13)
      );
    }
    console.log(
      captured
        ? `\nBaseline written to ${baselinePath}.\nRun the load, then: npm run counts -- --compare`
        : "\nExisting baseline kept. Re-capture with --force only before a fresh upload."
    );
    return;
  }

  if (!existsSync(baselinePath)) {
    throw new Error(`No baseline at ${baselinePath}. Capture one before the upload with: npm run counts`);
  }
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  if (baseline.realmId && baseline.realmId !== qb.config.realmId) {
    throw new Error(
      `Baseline belongs to realm ${baseline.realmId}, but .env selects ${qb.config.realmId}.`
    );
  }

  let idMap = {};
  try {
    idMap = JSON.parse(readFileSync(idMapPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const { counts: after } = await captureCounts(qb, {
    onProgress: (key) => process.stdout.write(`  counting ${key} ...\r`),
  });
  const { created, matched } = expectedCreated(wb, idMap);

  // QBO raises some accounts by itself during a load. Identify them so a
  // clean load does not report drift it cannot be blamed for.
  const accounts = await queryAll(qb, "Account");
  const unexpected = classifyUnexpectedAccounts(accounts, idMap, baseline.capturedAt);

  const rows = buildComparison({
    before: baseline.counts,
    after,
    expected: created,
    matched,
    sourceRows: sourceRowCounts(wb),
    // Accounts that share no name with our work are not this load's doing.
    autoCreated: { Account: unexpected.foreign.length },
  });

  console.log(`Realm ${qb.config.realmId} (${qb.config.environment})`.padEnd(78));
  console.log(`Baseline captured ${baseline.capturedAt}`);
  printComparison(rows);

  if (unexpected.foreign.length) {
    console.log(
      `\n${unexpected.foreign.length} account(s) appeared that this load did not create. ` +
      "None shares a name with an account it created, so none is a duplicate of its work:"
    );
    for (const account of unexpected.recognised) {
      console.log(`  ${account.Name}  (${account.AccountSubType}) — QBO raises this one itself`);
    }
    for (const account of unexpected.unrecognised) {
      console.log(`  ${account.Name}  (${account.AccountSubType}) — created in the company by something else`);
    }
    console.log("  Not counted as drift.");
  }
  if (unexpected.duplicates.length) {
    console.log(`\n${unexpected.duplicates.length} account(s) DUPLICATE the name of an account this load created:`);
    for (const account of unexpected.duplicates) {
      console.log(`  id=${account.Id}  ${account.Name}  created ${account.MetaData?.CreateTime}`);
    }
  }

  const problems = rows.filter((row) => row.status !== "ok" && row.status !== "no-baseline");
  const unrecorded = rows.filter((row) => row.status === "no-baseline");
  if (unrecorded.length) {
    console.log(
      `\n${unrecorded.length} entity type(s) were not in the baseline, so their movement cannot be checked:` +
      `\n  ${unrecorded.map((row) => row.label).join(", ")}` +
      "\n  (the baseline predates them; re-capture with --force before the next fresh upload)"
    );
  }
  const reusedTotal = rows.reduce((acc, row) => acc + row.matchedExisting, 0);
  if (reusedTotal) {
    console.log(`\n${reusedTotal} source row(s) were mapped onto records the company already had, so they raise no count.`);
  }

  const reportPath = `${baselinePath.replace(/\.json$/, "")}-comparison.json`;
  writeAtomic(reportPath, {
    realmId: qb.config.realmId,
    baselineCapturedAt: baseline.capturedAt,
    comparedAt: new Date().toISOString(),
    rows,
  });
  console.log(`\nWritten to ${reportPath}`);

  if (problems.length) {
    console.log(`\n${problems.length} entity type(s) did not move by the expected amount:`);
    for (const row of problems) {
      const explanation = row.status === "no-baseline"
        ? `not recorded in the baseline (captured before this entity was tracked) — QBO now holds ${row.after}`
        : row.context
        ? `${row.delta} appeared, but this dataset never creates ${row.entity ?? row.key} records — something else wrote to the company`
          : row.status === "short"
            ? `${Math.abs(row.drift)} fewer than the ID map claims were created — records did not land, or were deleted`
            : `${row.drift} more than the ID map claims were created` +
              (row.key === "Account" && unexpected.duplicates.length
                ? `, sharing a name with one it created — see the duplicate list above`
                : ` — check for duplicates from a retried chunk (npm run counts -- --explain=${row.key})`);
      console.log(`  - ${row.label}: ${explanation}`);
    }
    console.log("\nSee docs/LOAD_RECOVERY.md before retrying anything.");
    process.exitCode = 1;
  } else {
    console.log("\nEvery entity moved by exactly the expected amount.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
