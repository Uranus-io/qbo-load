// Where the source workbook lives.
//
// Every tool here used to hardcode NimbusStack_QBO_Sandbox_Data.xlsx, which
// meant swapping datasets required either renaming the new file or editing
// six scripts. The path now comes from one place, so a different workbook can
// be pointed at without touching code:
//
//   node ... --dataset=Acme_2027.xlsx        per command
//   QBO_DATASET=Acme_2027.xlsx npm run check  for a whole shell session
//
// A relative value is looked up in data/ first, then against the repository
// root, so both `--dataset=Acme_2027.xlsx` and `--dataset=data/Acme_2027.xlsx`
// work. An absolute path is used as given, so a dataset can live outside the
// checkout entirely.
import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sheetToObjects } from "./xlsx-reader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const DATA_DIR = path.join(REPO_ROOT, "data");
// The extended workbook supersedes NimbusStack_QBO_Base.xlsx: same schema
// plus sheets 23-31, and the invoice/terms data cleaned up. An id_map built
// against the older workbook is refused by run-load's dataset fingerprint
// rather than silently half-skipped, so switching the default is safe.
export const DEFAULT_DATASET = "NimbusStack_QBO_Base_Clean_Extended.xlsx";

// The four full workbooks. The starter dataset is cut from them and has to stay
// a subset of every one (see build-starter-dataset.mjs).
export const FULL_DATASETS = [
  DEFAULT_DATASET,
  "NimbusStack_QBO_Base_Inventory.xlsx",
  "NimbusStack_QBO_Base_MultiCurrency.xlsx",
  "NimbusStack_QBO_Base_MC_Inventory.xlsx",
];

// The Basic path's dataset. It lives in a folder of its own so that menus
// listing data/*.xlsx, which offer the full workbooks, never offer it.
export const STARTER_DATASET = "starter/NimbusStack_QBO_Starter.xlsx";
export const STARTER_DATASET_PATH = path.join(DATA_DIR, STARTER_DATASET);

export function datasetPath(argv = process.argv.slice(2)) {
  const flag = argv.find((arg) => arg.startsWith("--dataset="))?.slice("--dataset=".length);
  const chosen = flag || process.env.QBO_DATASET || DEFAULT_DATASET;
  const candidates = path.isAbsolute(chosen)
    ? [chosen]
    : [path.join(DATA_DIR, chosen), path.join(REPO_ROOT, chosen)];
  const resolved = candidates.find((candidate) => existsSync(candidate));
  if (!resolved) {
    throw new Error(
      `Dataset not found: ${candidates.join(" or ")}\n` +
      "Pass --dataset=<file>, set QBO_DATASET, or place the workbook in data/."
    );
  }
  return resolved;
}

// The pristine baseline the date shifter recalculates from, alongside
// whichever dataset is in use.
export function originalDatasetPath(datasetFile) {
  return datasetFile.replace(/\.xlsx$/i, ".original.xlsx");
}

// A workbook as it was before any date shift: the shifter's baseline when
// there is one, otherwise the workbook itself (which has never been shifted).
export function pristineDatasetPath(datasetFile) {
  const original = originalDatasetPath(datasetFile);
  return existsSync(original) ? original : datasetFile;
}

// Identity of the RECORDS in a workbook, not of the file.
//
// id_map.json is keyed on ExternalId alone and carries no record of which
// workbook produced it. Pointing a different dataset at an existing map is
// therefore silent and destructive: rows whose ExternalId is already mapped
// are skipped as "already loaded", and — worse — rows that reference them
// resolve to the PREVIOUS dataset's QBO ids, so a new invoice can be created
// against the wrong customer with no error anywhere.
//
// The fingerprint covers the sorted ExternalId set rather than the file
// bytes, so re-centering the dataset's dates (which rewrites the workbook but
// keeps every identifier) does not look like a different dataset.
export function datasetFingerprint(wb, sheets) {
  const ids = [];
  for (const sheet of sheets) {
    const raw = wb?.[sheet];
    if (!raw) continue;
    for (const row of sheetToObjects(raw)) {
      if (row.ExternalId) ids.push(row.ExternalId);
    }
  }
  ids.sort();
  return {
    count: ids.length,
    hash: createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 16),
  };
}

// For CLI entry points: resolve at the moment a command runs, not at import.
// Resolving at module scope meant merely importing a module for its exported
// functions — which the tests do — exited the process when the default
// workbook was absent.
export function resolveDatasetOrExit() {
  try {
    return datasetPath();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
