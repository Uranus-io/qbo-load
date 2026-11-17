// Before a load: does the company already hold this workbook's transactions
// without the ID map knowing about them?
//
// That is the one state a load cannot recover from on its own. Master records
// are matched by name (match-existing.mjs), so a second load reuses them.
// Transactions are not: a second load of the same workbook into the same
// company creates every invoice and bill again. It happens to anyone loading
// into a sandbox that was loaded before from an ID map that is gone — cleared,
// or made in another checkout.
//
// Transactions are looked up by DocNumber, the one field a QBO transaction
// keeps from the workbook, for a sample of each type the ID map does not
// account for. A sample is enough: an earlier load leaves all of them.
//
// Usage:
//   node check-existing.mjs                   records the ID map does not hold
//   node check-existing.mjs --ignore-id-map   every record, as if nothing had been loaded
//
// Exit codes: 0 none found, 2 found, 1 could not check.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { resolveDatasetOrExit } from "./dataset-path.mjs";
import { loadIdMap } from "./resolve-refs.mjs";
import { withBackoff } from "./rate-limiter.mjs";
import { createQboClient } from "../qbo-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ID_MAP_PATH = path.join(__dirname, "..", "id_map.json");

// The transaction types whose DocNumber the workbook assigns.
export const DOC_NUMBER_SHEETS = [
  { sheet: "11_Invoices", entity: "Invoice" },
  { sheet: "17_Bills", entity: "Bill" },
  { sheet: "16_SalesReceipts", entity: "SalesReceipt" },
  { sheet: "13_CreditMemos", entity: "CreditMemo" },
  { sheet: "09_Estimates", entity: "Estimate" },
];

export const SAMPLE_SIZE = 20;

// Per transaction type, up to `size` DocNumbers of records the ID map does
// not hold (all records, with ignoreIdMap).
export function sampleDocNumbers(wb, idMap, { ignoreIdMap = false, size = SAMPLE_SIZE } = {}) {
  return DOC_NUMBER_SHEETS.map(({ sheet, entity }) => {
    const raw = wb?.[sheet];
    const docNumbers = (raw ? sheetToObjects(raw) : [])
      .filter((row) => row.DocNumber && (ignoreIdMap || !idMap[row.ExternalId]))
      .slice(0, size)
      .map((row) => String(row.DocNumber));
    return { sheet, entity, docNumbers };
  }).filter((sample) => sample.docNumbers.length);
}

// QBO's query language escapes a quote inside a string with a backslash.
const quoted = (value) => `'${String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

export function docNumberQuery(entity, docNumbers) {
  return `select * from ${entity} where DocNumber in (${docNumbers.map(quoted).join(", ")}) maxresults ${docNumbers.length}`;
}

// Looks each sample up. A type whose lookup fails is reported, not fatal:
// the others can still answer the question.
export async function findExisting(qb, samples) {
  const results = [];
  for (const sample of samples) {
    try {
      const response = await qb.query(docNumberQuery(sample.entity, sample.docNumbers));
      const found = (response?.QueryResponse?.[sample.entity] || []).map((record) => ({
        docNumber: record.DocNumber,
        id: record.Id,
      }));
      results.push({ ...sample, found });
    } catch (error) {
      results.push({ ...sample, error: error.message });
    }
  }
  return results;
}

async function main() {
  const ignoreIdMap = process.argv.includes("--ignore-id-map");
  const file = resolveDatasetOrExit();
  const wb = readWorkbook(file);
  const idMap = ignoreIdMap ? {} : loadIdMap(ID_MAP_PATH);
  const samples = sampleDocNumbers(wb, idMap, { ignoreIdMap });

  const client = createQboClient();
  const qb = { query: (q) => withBackoff(() => client.query(q), { retries: 5, baseDelayMs: 2000 }) };
  console.log(
    `Existing-record check: ${path.basename(file)} in company ${client.config.realmId} (${client.config.environment})` +
      (ignoreIdMap ? ", ignoring the ID map" : "")
  );
  if (!samples.length) {
    console.log("  Nothing to look up: every transaction is already in the ID map.");
    return;
  }

  const results = await findExisting(qb, samples);
  for (const result of results) {
    const label = result.entity.padEnd(13);
    if (result.error) {
      console.log(`  ${label} could not be checked: ${result.error}`);
    } else if (!result.found.length) {
      console.log(`  ${label} ${result.docNumbers.length} looked up, none in QBO`);
    } else {
      const shown = result.found.slice(0, 3).map((record) => `${record.docNumber} (id ${record.id})`).join(", ");
      console.log(`  ${label} ${result.docNumbers.length} looked up, ${result.found.length} already in QBO: ${shown}`);
    }
  }

  if (results.some((result) => result.found?.length)) {
    console.log(
      "\nThis company already holds transactions from this workbook that the ID map does not know about.\n" +
        "Loading would create them a second time. Load into a sandbox that has not been loaded before."
    );
    process.exitCode = 2;
  } else if (results.every((result) => result.error)) {
    console.log("\nNo lookup succeeded, so this could not be checked.");
    process.exitCode = 1;
  } else {
    console.log("\nNone of this workbook's transactions are in the company yet.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
