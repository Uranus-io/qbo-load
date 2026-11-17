// Parses the configured dataset workbook, joins each header sheet to its
// line-item sheet (where applicable), and filters out every ExternalId
// already present in the target company's id_map.json.
// Writes remaining_worklist.json for inspection; the runner reads the xlsx directly.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { resolveDatasetOrExit } from "./dataset-path.mjs";
import { loadIdMap } from "./resolve-refs.mjs";
import { STEPS } from "./steps.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const ID_MAP_PATH = path.join(__dirname, "..", "id_map.json");
const OUTPUT_PATH = path.join(__dirname, "remaining_worklist.json");

function groupLinesByParent(linesRows, parentKey) {
  const map = new Map();
  for (const line of linesRows) {
    const parentId = line[parentKey];
    if (!map.has(parentId)) map.set(parentId, []);
    map.get(parentId).push(line);
  }
  return map;
}

function main() {
  const XLSX_PATH = resolveDatasetOrExit();
  const wb = readWorkbook(XLSX_PATH);
  const idMap = loadIdMap(ID_MAP_PATH);

  const worklist = {};
  const summary = [];
  const emptyLineWarnings = [];

  for (const step of STEPS) {
    let rows = sheetToObjects(wb[step.sheet]);
    if (step.rowFilter) rows = rows.filter(step.rowFilter);
    const linesByParent = step.linesSheet
      ? groupLinesByParent(sheetToObjects(wb[step.linesSheet]), step.linesParentKey)
      : null;

    const remaining = rows.filter((r) => !(r.ExternalId in idMap));
    worklist[step.key] = remaining.map((r) => {
      const lines = linesByParent ? linesByParent.get(r.ExternalId) || [] : undefined;
      if (linesByParent && lines.length === 0) emptyLineWarnings.push(`${step.key}: ${r.ExternalId}`);
      return { row: r, lines };
    });

    summary.push({
      key: step.key,
      totalInXlsx: rows.length,
      alreadyDone: rows.length - remaining.length,
      remaining: remaining.length,
    });
  }

  writeFileSync(OUTPUT_PATH, JSON.stringify(worklist, null, 2));

  console.log("Remaining-load summary (excludes records already in id_map.json):\n");
  let totalRemaining = 0;
  for (const s of summary) {
    console.log(
      `${s.key.padEnd(15)} total=${String(s.totalInXlsx).padStart(5)}  already_done=${String(s.alreadyDone).padStart(5)}  remaining=${String(s.remaining).padStart(5)}`
    );
    totalRemaining += s.remaining;
  }
  console.log(`\nTotal remaining records to load: ${totalRemaining}`);
  console.log(`Written to ${OUTPUT_PATH}`);

  if (emptyLineWarnings.length > 0) {
    console.log(`\nWARNING: ${emptyLineWarnings.length} parent row(s) have zero matching lines:`);
    emptyLineWarnings.slice(0, 20).forEach((w) => console.log(`  ${w}`));
    if (emptyLineWarnings.length > 20) console.log(`  ...and ${emptyLineWarnings.length - 20} more`);
  }
}

main();
