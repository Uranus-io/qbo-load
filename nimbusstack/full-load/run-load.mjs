// Full-load orchestrator: loads every xlsx record NOT already in id_map.json,
// in the dependency order defined by steps.mjs, via the QBO Batch API
// (<=30 items/request).
//
// Usage:
//   node run-load.mjs --dry-run              build + validate batch items, no network, no writes
//   node run-load.mjs --dry-run --only=vendors,customers
//   node run-load.mjs                        live run against the configured QBO company
//   node run-load.mjs --only=billpayments     resume/rerun a single step
//   node run-load.mjs --enable-preferences    turn on class/location tracking in the company first
//   node run-load.mjs --ignore-preferences    load anyway, accepting that QBO will drop class/location
//
// Crash-safety: a prior sandbox run hit QBO's throttle (429) mid-step. The
// original version of this script used Promise.all
// across a step's chunks, which on one chunk's rejection discarded every
// other chunk's already-successful results — QBO had already created those
// records, but id_map.json never learned their ids. This version persists
// after every chunk (not just at the end of a step) and uses allSettled so
// one failed chunk can't erase its siblings' progress or crash the process.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { STARTER_DATASET_PATH, datasetFingerprint, resolveDatasetOrExit } from "./dataset-path.mjs";
import { datasetChangeVerdict } from "./dataset-subset.mjs";
import { createResolver } from "./resolve-refs.mjs";
import { STEPS } from "./steps.mjs";
import { createLimiter, withBackoff, withRequestId } from "./rate-limiter.mjs";
import { matchExistingReferences } from "./match-existing.mjs";
import { syncMatchedForeignVendors } from "./sync-matched-vendors.mjs";
import {
  datasetNeedsInventory,
  describeCapabilities,
  enableTracking,
  formatCapabilities,
  missingRequirements,
  PreferencesNotWritableError,
  readPreferences,
} from "./preferences.mjs";
import { baselinePathFor, captureBaseline } from "./snapshot-counts.mjs";
import { detectFeatures, formatFeatures, monthRateLookup, partyCurrencyIndex } from "./dataset-features.mjs";
import {
  FX_NOTE_CREATED,
  FX_NOTE_EXISTING,
  isDeferredFxAccountRow,
  mapSystemFxAccount,
} from "./fx-account.mjs";
import { currencySetupPlan, describePlan, runCompanySetup } from "./company-setup.mjs";
import { findCurrencyMismatches, foreignMasters, MASTER_TYPES } from "./currency-guard.mjs";
import { createQboClient } from "../qbo-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const CHUNK_SIZE = 30;

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ALLOW_PRODUCTION = args.includes("--allow-production");
const ALLOW_DATASET_CHANGE = args.includes("--allow-dataset-change");
const ONLY = args.find((a) => a.startsWith("--only="))?.slice("--only=".length)?.split(",");
const ENABLE_PREFERENCES = args.includes("--enable-preferences");
const IGNORE_PREFERENCES = args.includes("--ignore-preferences");
const ID_MAP_ARG = args.find((a) => a.startsWith("--id-map="))?.slice("--id-map=".length);
const FAULTS_ARG = args.find((a) => a.startsWith("--faults="))?.slice("--faults=".length);

// --id-map/--faults let a run (e.g. a smoke test against a separate sandbox
// company) track its own created records without reading or overwriting the
// main id_map.json from an unrelated company/run.
const ID_MAP_PATH = ID_MAP_ARG ? path.resolve(ID_MAP_ARG) : path.join(__dirname, "..", "id_map.json");
const FAULTS_PATH = FAULTS_ARG ? path.resolve(FAULTS_ARG) : path.join(__dirname, "faults.json");
const DRY_RUN_FAULTS_PATH = path.join(__dirname, "faults.dryrun.json");
// Values the builders could not send verbatim. These are NOT faults — every
// record still loaded — but they are the only record that something in the
// source did not make it into QBO intact, so they get their own file.
const WARNINGS_PATH = path.join(__dirname, DRY_RUN ? "load-warnings.dryrun.json" : "load-warnings.json");
const RUN_STATE_PATH = `${ID_MAP_PATH}.run-state.json`;

function loadIdMap() {
  try {
    return JSON.parse(readFileSync(ID_MAP_PATH, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function writeIdMapAtomic(idMap) {
  const tmp = `${ID_MAP_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(idMap, null, 2));
  renameSync(tmp, ID_MAP_PATH);
}

function writeFaultsAtomic(faultsPath, faults) {
  const tmp = `${faultsPath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(faults, null, 2));
  renameSync(tmp, faultsPath);
}

function groupLinesByParent(linesRows, parentKey) {
  const map = new Map();
  for (const line of linesRows) {
    const parentId = line[parentKey];
    if (!map.has(parentId)) map.set(parentId, []);
    map.get(parentId).push(line);
  }
  return map;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function extractFaultMessage(fault) {
  const first = fault?.Error?.[0];
  return first ? `${first.Message} (${first.code ?? "?"}): ${first.Detail ?? ""}` : JSON.stringify(fault);
}

// QBO lazily auto-creates certain system accounts ("Unapplied Cash Bill
// Payment Expense", "Unapplied Cash Payment Income") the first time a
// transaction needs one. Two batch calls racing to create the very first
// BillPayment (or Payment) both trigger that auto-creation, and the loser is
// rejected even though its own payload was fine. QBO words the rejection two
// different ways for the same race — by detail type, or as a duplicate
// account NAME — so both have to be recognised. By the time the record is
// re-sent the winner's account exists and it posts cleanly.
const ACCOUNT_RACE_PATTERNS = [
  /There can be only one account of detail type/i,
  /Another account is already using this name/i,
];

// The name variant is only a race on a step that does not post accounts.
// The same 6240 on 01_Accounts is a genuine duplicate in the workbook and
// must keep failing loudly.
function isAccountAutoCreationRace(message, batchType) {
  return batchType !== "Account" && ACCOUNT_RACE_PATTERNS.some((pattern) => pattern.test(message));
}

// QBO takes a company-wide lock for some writes and rejects whatever else is
// in flight while it is held. On a bulk load the "other user" it complains
// about is this run's own concurrent chunks.
//
// It words the rejection two ways, and both are the same situation:
//
//   "another user was creating, editing or deleting a transaction with
//    inventory products"          — the lock taken to recalculate quantity
//                                   on hand and average cost
//   "Another user is currently accessing this company. Please try again."
//                                 — the general form, which a live run hit on
//                                   one bill out of 600
//
// Only the first was recognised at first, so the second cost a bill and the
// bill payment that applied to it — recoverable by re-running the load, but
// there is no reason the operator should have to.
//
// A third wording carries no hint of a lock at all:
//
//   "Business Validation Error: Unexpected Internal Error. (-32005)"
//
// A live MC+inventory load got it for one sales receipt in the same step
// where its neighbour lost the inventory lock, and the identical record loaded
// cleanly in another company.
//
// All three are per-item Faults, so the record was not created and re-sending it
// cannot duplicate anything. Unlike the account race, retrying in place would
// just lose to the same siblings, so these are collected and replayed once
// the step's concurrency has drained. QBO's "try again in 30 min" is advice
// for a human in the UI; the lock itself clears in seconds once nothing else
// is writing.
const COMPANY_LOCK_PATTERNS = [
  /another user was creating, editing or deleting a transaction with inventory products/i,
  /another user is currently accessing this company/i,
  /Unexpected Internal Error\. \(-32005\)/i,
];

// How many serial passes over the losers, and how long to leave the lock
// alone between records. Deliberately unhurried: this path runs for a handful
// of records at the end of a step, and spending a few seconds here is what
// keeps a whole downstream step (the payments that apply to these invoices)
// from failing to build.
const COMPANY_LOCK_PASSES = 4;
const COMPANY_LOCK_DELAY_MS = 1500;
const COMPANY_LOCK_PASS_PAUSE_MS = 15_000;

function isCompanyLockRace(message) {
  return COMPANY_LOCK_PATTERNS.some((pattern) => pattern.test(message));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A write that failed ambiguously may still have landed. Saying so in the
// fault — rather than reporting it like an ordinary rejection — is what tells
// the operator to look in QBO before re-running the step.
function describeWriteFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (!error?.ambiguousWrite) return message;
  return (
    "AMBIGUOUS write: QBO may have created this record before the response failed, and it is NOT in the " +
    `ID map. Verify in QBO before re-running this step (docs/LOAD_RECOVERY.md). Underlying error: ${message}`
  );
}

async function callBatch(qb, items, requestId) {
  return new Promise((resolve, reject) => {
    qb.batch(items, (err, body, res) => {
      if (err) {
        const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : JSON.stringify(err));
        e.statusCode = res?.statusCode;
        if (!e.code) e.code = err?.code;
        reject(e);
      } else {
        resolve(body);
      }
    }, { requestId });
  });
}

async function main() {
  const XLSX_PATH = resolveDatasetOrExit();
  const wb = readWorkbook(XLSX_PATH);
  let idMap = loadIdMap();
  const faults = [];
  const warnings = [];
  // Offline runs (dry-run) cannot read the company's preferences, so they
  // assume a fully-capable company and build the richest payload.
  let capabilities = undefined;
  // What the WORKBOOK carries, as against what the COMPANY can store. Derived
  // once here and threaded into every builder, so a sheet that has no
  // CurrencyRef column produces exactly the payload it always did.
  const features = detectFeatures(wb);
  const partyCurrency = partyCurrencyIndex(wb);
  const rateFor = monthRateLookup(wb);
  const buildContext = () => ({
    caps: capabilities,
    warn: (w) => warnings.push(w),
    features,
    currencyOf: (externalId) => partyCurrency.get(externalId),
    rateFor,
  });
  const accountRows = sheetToObjects(wb["01_Accounts"]);
  // Paged reads for the steps that consult the company mid-load. Null offline.
  let reader = null;
  console.log(`[dataset] ${path.basename(XLSX_PATH)} — ${formatFeatures(features)}`);

  const knownKeys = new Set(STEPS.map((step) => step.key));
  const unknownKeys = (ONLY || []).filter((key) => !knownKeys.has(key));
  if (unknownKeys.length) throw new Error(`Unknown --only step(s): ${unknownKeys.join(", ")}`);

  let qb = null;
  let runBatch = null;
  let runSingle = null;
  let runSingleXml = null;
  if (!DRY_RUN) {
    qb = createQboClient();
    if (qb.config.environment === "production" && !ALLOW_PRODUCTION) {
      throw new Error(
        "Refusing to bulk-load a production QBO company. Use a sandbox, or pass --allow-production only after explicit review."
      );
    }
    let savedRunState;
    try {
      savedRunState = JSON.parse(readFileSync(RUN_STATE_PATH, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (savedRunState?.realmId && savedRunState.realmId !== qb.config.realmId) {
      throw new Error(
        `ID map belongs to QBO realm ${savedRunState.realmId}, but .env selects ${qb.config.realmId}. ` +
        "Use a separate --id-map path or restore the matching credentials."
      );
    }
    // An ID map belongs to one dataset as well as one company. Without this
    // check a second workbook reusing an ExternalId would have its rows
    // skipped, and anything referencing them would silently resolve to the
    // first dataset's QBO records.
    const stepSheets = [...new Set(STEPS.map((step) => step.sheet))];
    const fingerprint = datasetFingerprint(wb, stepSheets);
    const savedDataset = savedRunState?.dataset;
    // The one change that is safe by construction: a full workbook loaded on
    // top of the starter dataset, which it holds record for record (see
    // dataset-subset.mjs). Judged against the starter on disk, whose records
    // must be the ones this map was built from.
    let starter;
    if (savedDataset?.hash && savedDataset.hash !== fingerprint.hash && existsSync(STARTER_DATASET_PATH)) {
      const starterWorkbook = readWorkbook(STARTER_DATASET_PATH);
      starter = { workbook: starterWorkbook, fingerprint: datasetFingerprint(starterWorkbook, stepSheets) };
    }
    const verdict = datasetChangeVerdict({ saved: savedDataset, current: fingerprint, starter, workbook: wb });
    if (!verdict.allowed && !ALLOW_DATASET_CHANGE) {
      const fromStarter = verdict.fromStarter
        ? `The map holds the starter dataset, but ${path.basename(XLSX_PATH)} does not contain every starter record unchanged:\n` +
          verdict.problems.slice(0, 5).map((problem) => `  ${problem}`).join("\n") + "\n"
        : "";
      throw new Error(
        `This ID map was built from a different dataset (${savedDataset.name}, ` +
        `${savedDataset.count} records) but ${path.basename(XLSX_PATH)} has ${fingerprint.count}. ` +
        "Rows whose ExternalId is already mapped would be skipped, and rows referencing them " +
        "would resolve to the OTHER dataset's QBO records.\n" + fromStarter +
        "  Start clean:  npm run cleanup -- --apply\n" +
        "  Separate map: --id-map=nimbusstack/id_map.<name>.json\n" +
        "  Override:     --allow-dataset-change (only when every shared ExternalId means the same record)"
      );
    }
    if (verdict.extendsStarter) {
      console.log(
        `[dataset] loading ${path.basename(XLSX_PATH)} on top of the starter dataset: all ${verdict.checked} starter ` +
        "records are in it unchanged, so they are skipped and the rest link to them."
      );
    } else if (verdict.changed) {
      console.warn(
        `[dataset] --allow-dataset-change: continuing with a map built from ${savedDataset.name}. ` +
        "Records already mapped will be skipped, not re-created."
      );
    }
    // Remembered on every later run of the same workbook, so the run state
    // keeps saying this map started as a starter load.
    const extendsStarter = verdict.extendsStarter
      ? { name: savedDataset.name, count: savedDataset.count, hash: savedDataset.hash }
      : verdict.changed ? undefined : savedRunState?.extends;
    writeFileSync(RUN_STATE_PATH, JSON.stringify({
      realmId: qb.config.realmId,
      environment: qb.config.environment,
      idMapPath: ID_MAP_PATH,
      dataset: { name: path.basename(XLSX_PATH), ...fingerprint },
      ...(extendsStarter ? { extends: extendsStarter } : {}),
    }, null, 2));

    // Pre-upload record counts. Captured before the first record is created
    // (and before existing-record matching runs) so the "before" numbers are
    // genuinely the company's own. Skipped silently if one already exists, so
    // resuming an interrupted load never overwrites the original baseline.
    await captureBaseline(qb, baselinePathFor(ID_MAP_PATH), {}).catch((error) => {
      console.warn(`[counts] could not capture a pre-upload baseline: ${error.message}`);
    });

    // Class/location/inventory preference gate. QBO accepts ClassRef and
    // DepartmentRef on a company that does not track them, returns success,
    // and drops the field; it rejects an Inventory item outright when the
    // company does not track quantity on hand, taking every invoice line
    // that references the item down with it. Both have to be checked before
    // the load, not discovered afterwards in the reconciliation.
    const needsInventory = features.inventory;
    const prefsEntity = await readPreferences(qb);
    capabilities = describeCapabilities(prefsEntity);
    console.log(`[preferences] ${formatCapabilities(capabilities)}`);
    const prefsOptions = {
      needsInventory,
      needsMultiCurrency: features.multiCurrency,
      homeCurrency: features.homeCurrency,
    };
    let unmet = missingRequirements(capabilities, prefsOptions);
    if (unmet.length && ENABLE_PREFERENCES) {
      console.log(
        `[preferences] enabling class (per line), location${needsInventory ? " and inventory" : ""} tracking ...`
      );
      try {
        capabilities = await enableTracking(qb, prefsEntity, { needsInventory });
        console.log(`[preferences] now: ${formatCapabilities(capabilities)}`);
        unmet = missingRequirements(capabilities, prefsOptions);
      } catch (error) {
        if (!(error instanceof PreferencesNotWritableError)) throw error;
        // The API would not change them; the UI still can. Stop before
        // loading rather than silently proceeding without class/location.
        throw new Error(`${error.message}\n\nThen re-run the load.`);
      }
    }
    if (unmet.length) {
      for (const item of unmet) {
        console.error(`[preferences] ${item.field} is off — ${item.impact}`);
        console.error(`              enable in: ${item.uiPath}`);
      }
      const inventoryUnmet = unmet.some((item) => item.key === "trackInventory");
      const irreversibleUnmet = unmet.filter((item) => item.irreversible);
      // --enable-preferences cannot help with these and --ignore-preferences
      // must not be allowed to wave them through: a company without
      // multicurrency rejects whole batch chunks, and one whose home currency
      // is wrong reconciles against nothing. Both are decisions about the
      // company that only its owner can make, so the load stops either way.
      if (irreversibleUnmet.length) {
        throw new Error(
          "Refusing to load: " +
          irreversibleUnmet.map((item) => item.field).join(" and ") +
          " cannot be set by this loader, and the load cannot work without it.\n" +
          irreversibleUnmet.map((item) => `  ${item.field}: ${item.uiPath}`).join("\n") +
          "\nThis is not something --ignore-preferences can override."
        );
      }
      if (!IGNORE_PREFERENCES) {
        throw new Error(
          "Refusing to load: the company would silently discard class and/or location on every transaction" +
          (inventoryUnmet ? ", and would reject every Inventory item outright" : "") + ". " +
          "Re-run with --enable-preferences to turn the settings on, or --ignore-preferences to load without them."
        );
      }
      console.warn("[preferences] --ignore-preferences: class/location will be omitted and reported as warnings.");
      // Worth saying separately: this one is not a silent omission that
      // leaves a usable record behind. The items fail, and every invoice
      // line referencing one fails to build after them.
      if (inventoryUnmet) {
        console.warn(
          "[preferences] --ignore-preferences: Inventory items WILL be rejected by QBO, " +
          "and invoice lines referencing them will fail to build."
        );
      }
    }

    reader = { query: (q) => withBackoff(() => qb.query(q), { retries: 5, baseDelayMs: 2000 }) };
    const existing = await matchExistingReferences(reader, wb, idMap);
    // A company that already posts FX has its own account; map the workbook's
    // row to it by subtype, whatever QBO named it. See fx-account.mjs.
    existing.matched.push(...await mapSystemFxAccount(reader, accountRows, idMap, features, { note: FX_NOTE_EXISTING }));
    if (existing.matched.length) {
      writeIdMapAtomic(idMap);
      console.log(`[bootstrap] mapped ${existing.matched.length} existing QBO reference record(s)`);
    }
    if (existing.ambiguous.length) {
      console.warn(`[bootstrap] ambiguous existing records were not mapped: ${existing.ambiguous.join(", ")}`);
    }
    // Conservative on purpose: a first attempt at 10 concurrent / 500 per
    // minute (the xlsx _ReadMe's stated production-ish figures) tripped
    // QBO's sandbox throttle (429 ThrottleExceeded) after ~50 batch calls.
    const limiter = createLimiter({ maxConcurrent: 3, maxPerMinute: 80 });
    // Every call here writes records. Throttling is retried, under the
    // write's own requestid so QBO replays rather than re-creates; a lost
    // response is not retried at all. See withBackoff and withRequestId.
    const writeOptions = (label) => ({
      retries: 8,
      baseDelayMs: 2000,
      onRetry: ({ attempt, delayMs, error }) =>
        console.warn(`  [retry] ${label}: HTTP ${error.statusCode ?? error.code} — attempt ${attempt} in ${delayMs}ms (same requestid)`),
    });
    runBatch = (items) =>
      limiter(() =>
        withRequestId((requestId) => callBatch(qb, items, requestId), writeOptions(`batch of ${items.length} starting ${items[0]?.bId}`))
      );
    // Same limiter and the same backoff, so a step that bypasses the Batch
    // API still counts against the realm's throttle budget.
    runSingle = (resource, body) =>
      limiter(() => withRequestId((requestId) => qb.post(resource, body, { requestId }), writeOptions(`POST ${resource}`)));
    // Same path, XML body, for the one endpoint that refuses JSON — see the
    // singleFormat step below and entityToXml in qbo-client.mjs.
    runSingleXml = (resource, entityName, body) =>
      limiter(() =>
        withRequestId(
          (requestId) => qb.postXml(resource, entityName, body, { requestId }),
          writeOptions(`POST ${resource} (xml)`)
        )
      );

    // Company-level setup, before the first record. QBO rejects a
    // CurrencyRef naming a currency the company does not hold, so the
    // currency list has to exist before any account, customer or vendor is
    // posted — see company-setup.mjs for why this is a phase and not a step.
    const setupPlan = currencySetupPlan(wb, features, { sheetToObjects });
    if (setupPlan.currencies.length || setupPlan.rates.length) {
      console.log(`[currency] company setup: ${describePlan(setupPlan)}`);
      await runCompanySetup(qb, setupPlan, features.homeCurrency, {
        post: runSingle,
        log: (message) => console.log(message),
      });
    }

  }

  const activeSteps = STEPS.filter((s) => !ONLY || ONLY.includes(s.key));

  // Checked once, before the first transaction step this run reaches —
  // including a resume that runs only transaction steps, since that is exactly
  // when a wrong master would otherwise go unnoticed. See currency-guard.mjs.
  let mastersChecked = DRY_RUN || !features.multiCurrency;

  // The FX account row waits for QBO to create its own (see fx-account.mjs).
  // QBO does so while posting the first foreign transaction, so the mapping
  // is retried before each transaction step — one query, and only while the
  // row is still waiting — which maps it before anything could reference it.
  const fxPending = () => accountRows.some((row) => isDeferredFxAccountRow(row, features) && !idMap[row.ExternalId]);
  const mapCreatedFxAccount = async () => {
    if (DRY_RUN || !fxPending()) return;
    const mapped = await mapSystemFxAccount(reader, accountRows, idMap, features, { note: FX_NOTE_CREATED });
    if (mapped.length) {
      writeIdMapAtomic(idMap);
      console.log(`[accounts] mapped ${mapped.join(", ")} to the exchange gain/loss account QBO created`);
    }
  };

  for (const step of activeSteps) {
    if (!MASTER_TYPES.has(step.batchType)) await mapCreatedFxAccount();

    if (!mastersChecked && !MASTER_TYPES.has(step.batchType)) {
      mastersChecked = true;
      const masters = foreignMasters(wb, idMap, features, (externalId) => partyCurrency.get(externalId));
      const wrong = await findCurrencyMismatches(reader, masters);
      if (wrong.length === 0) {
        console.log(`\n[currency] ${masters.length} foreign account/vendor/customer record(s) hold their currency`);
      } else {
        for (const w of wrong) {
          faults.push({
            step: "currency-check",
            bId: w.externalId,
            fault: `${w.sheet}: sent CurrencyRef ${w.expected}, QBO created it in ${w.actual}`,
          });
        }
        writeFaultsAtomic(FAULTS_PATH, faults);
        console.error(`\n[currency] QBO stored ${wrong.length} record(s) in a currency other than the one sent:`);
        for (const w of wrong.slice(0, 20)) {
          console.error(`  ${w.sheet} ${w.externalId} (QBO id ${w.qboId}): sent ${w.expected}, QBO holds ${w.actual}`);
        }
        if (wrong.length > 20) console.error(`  ...and ${wrong.length - 20} more (see ${FAULTS_PATH})`);
        console.error(
          "\nStopping before the first transaction. Every transaction takes its currency from its party,\n" +
          "and QBO will not change a party's currency once it has one. These records have none yet.\n" +
          "See docs/LOAD_RECOVERY.md, \"Master record in the wrong currency\"."
        );
        process.exitCode = 1;
        break;
      }
    }

    const resolve = createResolver(idMap);
    const rows = sheetToObjects(wb[step.sheet]);
    const linesByParent = step.linesSheet
      ? groupLinesByParent(sheetToObjects(wb[step.linesSheet]), step.linesParentKey)
      : null;

    // Matching persists across resumes, so this also fills manual vendors
    // already present in the ID map. Keep the matching note intact: counts
    // must continue treating these as existing records, not new creations.
    if (step.key === "vendors") {
      const synced = await syncMatchedForeignVendors(reader, rows, idMap, features, {
        ctx: buildContext(), post: runSingle, dryRun: DRY_RUN, log: (message) => console.log(message),
      });
      if (synced.unchanged.length) console.log(`[vendors] ${synced.unchanged.length} matched foreign vendor(s) already have workbook details`);
      if (synced.failed.length) {
        for (const failure of synced.failed) {
          faults.push({ step: "vendor-details", bId: failure.externalId, fault: failure.error });
          console.error(`[vendors] ${failure.externalId}: ${failure.error}`);
        }
        writeFaultsAtomic(DRY_RUN ? DRY_RUN_FAULTS_PATH : FAULTS_PATH, faults);
        console.error("Stopping: matched vendor details could not be synchronized. Fix the reported issue and re-run the vendor step before loading transactions.");
        process.exitCode = 1;
        break;
      }
    }

    let remaining = rows.filter((r) => !(r.ExternalId in idMap));
    if (step.rowFilter) remaining = remaining.filter(step.rowFilter);
    if (step.batchType === "Account") {
      const deferred = remaining.filter((row) => isDeferredFxAccountRow(row, features));
      if (deferred.length) {
        remaining = remaining.filter((row) => !isDeferredFxAccountRow(row, features));
        console.log(
          `[${step.key}] leaving ${deferred.map((row) => `${row.ExternalId} (${row.Name})`).join(", ")} ` +
          "for QBO to create; it is mapped once QBO posts its first exchange gain or loss"
        );
      }
    }
    if (remaining.length === 0) {
      console.log(`[${step.key}] nothing remaining, skipping`);
      continue;
    }

    const chunks = chunk(remaining, CHUNK_SIZE);
    console.log(`\n[${step.key}] ${remaining.length} remaining -> ${chunks.length} batch call(s)`);

    let done = 0;
    let stepFaultCount = 0;
    // Chunks run concurrently but not in parallel, so a shared array needs no
    // locking of its own.
    const companyLockLosers = [];

    const chunkTasks = chunks.map((rowsInChunk) => async () => {
      const items = [];
      for (const row of rowsInChunk) {
        const lines = linesByParent ? linesByParent.get(row.ExternalId) || [] : undefined;
        try {
          const body = step.build(row, resolve, lines, buildContext());
          items.push({ bId: row.ExternalId, operation: "create", [step.batchType]: body });
        } catch (e) {
          faults.push({ step: step.key, bId: row.ExternalId, fault: `build error: ${e.message}` });
          stepFaultCount++;
        }
      }
      if (items.length === 0) return {};

      if (DRY_RUN) {
        // Simulate ids so downstream steps' cross-references still resolve
        // and get exercised, without ever calling the network.
        const created = {};
        for (const it of items) {
          created[it.bId] = { qbo_id: `DRYRUN-${it.bId}`, type: step.batchType, note: "dry-run" };
        }
        return created;
      }

      // Steps carrying singleEndpoint are not batchable (CreditCardPayment is
      // not among the entities the Batch API accepts, and batching it would
      // fault the whole chunk rather than the one item). Post them one at a
      // time and record faults per record, exactly as the batch path does.
      if (step.singleEndpoint) {
        const created = {};
        for (const item of items) {
          try {
            const response = step.singleFormat === "xml"
              ? await runSingleXml(step.singleEndpoint, step.queryEntity, item[step.batchType])
              : await runSingle(step.singleEndpoint, item[step.batchType]);
            // QBO answers under the payload's own name; accept the query name
            // too, since the two differ for this entity.
            const entity = response?.[step.batchType] ?? response?.[step.queryEntity];
            if (!entity?.Id) {
              faults.push({ step: step.key, bId: item.bId, fault: `no ${step.batchType}.Id in response` });
              stepFaultCount++;
              continue;
            }
            created[item.bId] = {
              qbo_id: entity.Id,
              type: step.batchType,
              note: "created via full-load single POST",
            };
          } catch (error) {
            faults.push({ step: step.key, bId: item.bId, fault: `create failed: ${describeWriteFailure(error)}` });
            stepFaultCount++;
          }
        }
        return created;
      }

      const response = await runBatch(items);
      const created = {};
      for (const item of response.BatchItemResponse || []) {
        if (item.Fault) {
          const message = extractFaultMessage(item.Fault);
          // A per-item Fault is QBO reporting on that item alone: it was not
          // created, so re-sending just that record cannot duplicate it.
          if (isAccountAutoCreationRace(message, step.batchType)) {
            try {
              const original = items.find((i) => i.bId === item.bId)?.[step.batchType];
              const retried = await runSingle(step.batchType.toLowerCase(), original);
              const entity = retried?.[step.batchType];
              if (entity?.Id) {
                created[item.bId] = { qbo_id: entity.Id, type: step.batchType, note: "created via full-load retry (account race)" };
                continue;
              }
            } catch (error) {
              if (error?.ambiguousWrite) {
                faults.push({ step: step.key, bId: item.bId, fault: describeWriteFailure(error) });
                stepFaultCount++;
                continue;
              }
              // Anything else: report what QBO rejected the record for.
            }
          }
          if (isCompanyLockRace(message)) {
            const original = items.find((i) => i.bId === item.bId)?.[step.batchType];
            if (original) {
              companyLockLosers.push({ bId: item.bId, body: original });
              continue;
            }
          }
          faults.push({ step: step.key, bId: item.bId, fault: message });
          stepFaultCount++;
          continue;
        }
        const entity = item[step.batchType];
        if (!entity?.Id) {
          faults.push({ step: step.key, bId: item.bId, fault: `no ${step.batchType}.Id in response` });
          stepFaultCount++;
          continue;
        }
        created[item.bId] = { qbo_id: entity.Id, type: step.batchType, note: "created via full-load batch" };
      }
      return created;
    });

    // allSettled (not all): a chunk that exhausts its retries and rejects
    // must not discard its siblings' already-confirmed QBO records. Persist
    // after every chunk lands, not just at the end of the step, so a crash
    // mid-step never re-loses progress already written into QBO.
    await Promise.all(
      chunkTasks.map((task, index) =>
        task().then(
          (created) => {
            Object.assign(idMap, created);
            done++;
            if (!DRY_RUN) {
              writeIdMapAtomic(idMap);
              writeFaultsAtomic(FAULTS_PATH, faults);
            }
            process.stdout.write(`  chunk ${done}/${chunks.length} ok\r`);
          },
          (e) => {
            done++;
            const message = describeWriteFailure(e);
            // An ambiguous chunk failure has to name its records: they are
            // the ones that may exist in QBO without being mapped, and
            // nothing else in the run will remember which they were.
            const atRisk = e?.ambiguousWrite
              ? ` Records in this chunk: ${chunks[index].map((row) => row.ExternalId).join(", ")}`
              : "";
            faults.push({ step: step.key, bId: null, fault: `chunk failed: ${message}${atRisk}` });
            stepFaultCount++;
            if (!DRY_RUN) writeFaultsAtomic(FAULTS_PATH, faults);
            process.stdout.write(`  chunk ${done}/${chunks.length} FAILED: ${message}\n`);
          }
        )
      )
    );
    console.log();

    // Replayed only now, with every chunk of this step finished: the lock
    // these records lost was held by their own siblings, so one at a time is
    // both the fix and the only way to be sure it stays fixed.
    if (!DRY_RUN && companyLockLosers.length) {
      console.log(
        `  [${step.key}] ${companyLockLosers.length} record(s) lost a QBO company lock — re-sending serially`
      );
      let pending = companyLockLosers;
      for (let pass = 1; pass <= COMPANY_LOCK_PASSES && pending.length; pass++) {
        if (pass > 1) {
          console.log(`  [${step.key}] ${pending.length} still locked — pass ${pass} of ${COMPANY_LOCK_PASSES}`);
          await sleep(COMPANY_LOCK_PASS_PAUSE_MS);
        }
        const stillLocked = [];
        for (const entry of pending) {
          await sleep(COMPANY_LOCK_DELAY_MS);
          try {
            const response = await runSingle(step.batchType.toLowerCase(), entry.body);
            const entity = response?.[step.batchType];
            if (!entity?.Id) {
              faults.push({
                step: step.key,
                bId: entry.bId,
                fault: `no ${step.batchType}.Id in inventory-lock retry response`,
              });
              stepFaultCount++;
              continue;
            }
            idMap[entry.bId] = {
              qbo_id: entity.Id,
              type: step.batchType,
              note: "created via full-load retry (inventory lock)",
            };
            writeIdMapAtomic(idMap);
          } catch (error) {
            const message = describeWriteFailure(error);
            // Still locked, and passes left: leave it for the next one. An
            // ambiguous write is never retried — it may already have landed.
            if (!error?.ambiguousWrite && isCompanyLockRace(message) && pass < COMPANY_LOCK_PASSES) {
              stillLocked.push(entry);
              continue;
            }
            faults.push({ step: step.key, bId: entry.bId, fault: `create failed: ${message}` });
            stepFaultCount++;
          }
        }
        pending = stillLocked;
      }
      writeFaultsAtomic(FAULTS_PATH, faults);
      const recovered = companyLockLosers.filter((entry) => entry.bId in idMap).length;
      console.log(`  [${step.key}] lock retry: ${recovered}/${companyLockLosers.length} recovered`);
    }

    if (DRY_RUN) {
      writeFileSync(DRY_RUN_FAULTS_PATH, JSON.stringify(faults, null, 2));
      console.log(`  [${step.key}] dry-run done: ${stepFaultCount} build error(s)`);
      continue;
    }

    console.log(`  [${step.key}] done: ${Object.keys(idMap).length} total ids mapped, ${stepFaultCount} fault(s) this step`);
  }

  await mapCreatedFxAccount();
  if (!DRY_RUN && fxPending()) {
    for (const row of accountRows.filter((r) => isDeferredFxAccountRow(r, features) && !idMap[r.ExternalId])) {
      warnings.push({
        code: "fx-account-deferred",
        entity: "Account",
        externalId: row.ExternalId,
        detail:
          "left for QBO to create, and QBO has not created its exchange gain/loss account yet " +
          "(no foreign transaction has posted FX). Re-run the load after one does to map it.",
        source: row.Name,
      });
    }
  }

  if (warnings.length > 0) {
    writeFileSync(WARNINGS_PATH, JSON.stringify(warnings, null, 2));
    const byCode = new Map();
    for (const warning of warnings) byCode.set(warning.code, (byCode.get(warning.code) || 0) + 1);
    console.log(`\n${warnings.length} data-quality warning(s) — values that could not be sent verbatim:`);
    for (const [code, count] of [...byCode].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(count).padStart(5)}  ${code}`);
    }
    console.log(`  written to ${WARNINGS_PATH}`);
  }

  if (faults.length > 0) {
    console.log(`\n${faults.length} total fault(s) across this run — see ${FAULTS_PATH}`);
    process.exitCode = 1;
  }

  if (!DRY_RUN) {
    console.log("\nVerify what actually landed in QBO:");
    console.log("  npm run counts -- --compare   record counts vs the pre-upload baseline");
    console.log("  npm run reconcile             per-record and per-field comparison");
  }
}

main().catch((e) => {
  console.error("FATAL (unexpected, not a per-chunk fault):", e);
  process.exit(1);
});
