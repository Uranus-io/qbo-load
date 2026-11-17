// Where things live, and what the local state says, for the guided wizard.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "../env.mjs";
import { DEFAULT_DATASET, STARTER_DATASET, STARTER_DATASET_PATH } from "../full-load/dataset-path.mjs";
import { detectFeatures, isHomeCurrency } from "../full-load/dataset-features.mjs";
import { SUBSET_SHEETS } from "../full-load/dataset-subset.mjs";
import { baselinePathFor } from "../full-load/snapshot-counts.mjs";
import { readWorkbook, sheetToObjects } from "../full-load/xlsx-reader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NIMBUSSTACK = path.resolve(__dirname, "..");
export const REPO_ROOT = path.resolve(NIMBUSSTACK, "..");
export const ENV_PATH = path.join(REPO_ROOT, ".env");
export const ENV_EXAMPLE_PATH = path.join(REPO_ROOT, ".env.example");
export const DATA_DIR = path.join(REPO_ROOT, "data");
export const ID_MAP_PATH = path.join(NIMBUSSTACK, "id_map.json");
export const RUN_STATE_PATH = `${ID_MAP_PATH}.run-state.json`;
export const BASELINE_PATH = baselinePathFor(ID_MAP_PATH);
const FULL_LOAD = path.join(NIMBUSSTACK, "full-load");

export const SCRIPTS = {
  auth: path.join(NIMBUSSTACK, "qbo-auth.mjs"),
  status: path.join(NIMBUSSTACK, "qbo-status.mjs"),
  cleanup: path.join(NIMBUSSTACK, "qbo-cleanup.mjs"),
  disconnect: path.join(NIMBUSSTACK, "qbo-revoke.mjs"),
  shiftDates: path.join(FULL_LOAD, "shift-dataset-dates.mjs"),
  validate: path.join(FULL_LOAD, "validate-dataset.mjs"),
  check: path.join(FULL_LOAD, "reconcile-preflight.mjs"),
  preferences: path.join(FULL_LOAD, "check-preferences.mjs"),
  probe: path.join(FULL_LOAD, "probe-currency.mjs"),
  checkExisting: path.join(FULL_LOAD, "check-existing.mjs"),
  load: path.join(FULL_LOAD, "run-load.mjs"),
  counts: path.join(FULL_LOAD, "snapshot-counts.mjs"),
  reconcile: path.join(FULL_LOAD, "reconcile-postload.mjs"),
  worklist: path.join(FULL_LOAD, "build-worklist.mjs"),
  repairRates: path.join(FULL_LOAD, "repair-exchange-rates.mjs"),
};

export { STARTER_DATASET };

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function env() {
  return readEnvFile(ENV_PATH);
}

export function isPlaceholder(value) {
  return !value || /^your_/i.test(value);
}

export function localLoadState() {
  const runState = readJson(RUN_STATE_PATH);
  const idMap = readJson(ID_MAP_PATH);
  const mapped = idMap ? Object.keys(idMap).length : 0;
  return { runState, mapped, hasBaseline: existsSync(BASELINE_PATH), baseline: readJson(BASELINE_PATH) };
}

// The run state records a workbook by file name only. The starter dataset sits
// in a folder of its own, so its name has to be mapped back to where it is.
export function isStarter(name) {
  return Boolean(name) && name === path.basename(STARTER_DATASET);
}

export function datasetRef(name) {
  return isStarter(name) ? STARTER_DATASET : name;
}

// One line about the local load state, for status reports.
export function describeLocalState(realm) {
  const { runState, mapped } = localLoadState();
  if (!runState && !mapped) return "none";
  const name = runState?.dataset?.name;
  const what = !name ? "an unnamed workbook" : isStarter(name) ? "the starter dataset" : name;
  const where = !runState?.realmId
    ? "an unknown company"
    : runState.realmId === realm ? "this company" : `company ${runState.realmId}, not this one`;
  const onTop = runState?.extends ? ", on top of the starter dataset" : "";
  return `${what}${onTop}: ${mapped} records mapped, in ${where}`;
}

// How much of the starter dataset the ID map holds.
export function starterProgress() {
  const idMap = readJson(ID_MAP_PATH) || {};
  const wb = readWorkbook(STARTER_DATASET_PATH);
  const ids = SUBSET_SHEETS.flatMap(({ sheet }) => (wb[sheet] ? sheetToObjects(wb[sheet]) : []).map((row) => row.ExternalId));
  const mapped = ids.filter((id) => idMap[id]).length;
  return { mapped, total: ids.length, complete: mapped === ids.length };
}

// The full workbooks in data/. The starter dataset is in data/starter/, so it is
// never among them.
export function listDatasets() {
  return readdirSync(DATA_DIR)
    .filter((name) => /\.xlsx$/i.test(name) && !/\.original\.xlsx$/i.test(name) && !name.startsWith("~$"))
    .sort((a, b) => (a === DEFAULT_DATASET ? -1 : b === DEFAULT_DATASET ? 1 : a.localeCompare(b)));
}

export function inspectDataset(name) {
  const wb = readWorkbook(path.join(DATA_DIR, name));
  const features = detectFeatures(wb);
  const foreignVendors = (wb["05_Vendors"] ? sheetToObjects(wb["05_Vendors"]) : [])
    .filter((row) => !isHomeCurrency(features, row.CurrencyRef))
    .map((row) => ({ name: row.DisplayName, currency: String(row.CurrencyRef).trim() }));
  return { features, foreignVendors };
}
