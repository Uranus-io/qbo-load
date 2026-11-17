// The committed starter dataset against the four full workbooks it is cut from.
// These read the real workbooks, because every promise the starter makes is a
// promise about them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildStarter,
  compareWorkbooks,
  readFullWorkbooks,
  timelineOffsets,
  verifyStarter,
} from "../nimbusstack/full-load/build-starter-dataset.mjs";
import { FULL_DATASETS, STARTER_DATASET_PATH, pristineDatasetPath } from "../nimbusstack/full-load/dataset-path.mjs";
import { detectFeatures } from "../nimbusstack/full-load/dataset-features.mjs";
import { SUBSET_SHEETS, timelineEnd } from "../nimbusstack/full-load/dataset-subset.mjs";
import { latestDate } from "../nimbusstack/full-load/shift-dataset-dates.mjs";
import { readWorkbook, sheetToObjects } from "../nimbusstack/full-load/xlsx-reader.mjs";
import { parseZip, readEntryText } from "../nimbusstack/full-load/xlsx-writer.mjs";

const full = readFullWorkbooks();
const starter = readWorkbook(pristineDatasetPath(STARTER_DATASET_PATH));
const rowsOf = (wb, sheet) => (wb[sheet] ? sheetToObjects(wb[sheet]) : []);

test("the committed starter is what the builder makes from the full workbooks", () => {
  assert.deepEqual(compareWorkbooks(buildStarter(full), starter), [], "out of date: run npm run build-starter");
});

// Validation, totals, a subset of every workbook, nothing tainted in any of
// them, a record for every load step, and the timeline row.
test("the starter keeps every promise it makes", () => {
  assert.deepEqual(verifyStarter(starter, full), []);
});

test("no inventory or multicurrency sheet, column or item", () => {
  const features = detectFeatures(starter);
  assert.equal(features.inventory, false);
  assert.equal(features.multiCurrency, false);
  const sheets = ["01A_Currencies", "01B_ExchangeRates", "_FXSummary", "_InventoryLedger"].filter((name) => starter[name]);
  assert.deepEqual(sheets, []);
  const forbidden = ["CurrencyRef", "ExchangeRate", "HomeTotalAmt", "TrackQtyOnHand", "QtyOnHand", "InvStartDate", "AssetAccountRef", "LineType", "UnitCost"];
  const columns = Object.entries(starter).flatMap(([name, rows]) =>
    (rows[0] || []).filter((column) => forbidden.includes(column)).map((column) => `${name}.${column}`)
  );
  assert.deepEqual(columns, []);
  assert.deepEqual(rowsOf(starter, "04_Items").filter((row) => row.Type !== "Service").map((row) => row.ExternalId), []);
});

// Nothing a full load adds later may link to a starter transaction.
test("customers and vendors come with every transaction they have in any workbook", () => {
  const parties = new Set([...rowsOf(starter, "07_Customers"), ...rowsOf(starter, "05_Vendors")].map((row) => row.ExternalId));
  const inStarter = new Set(SUBSET_SHEETS.flatMap(({ sheet }) => rowsOf(starter, sheet).map((row) => row.ExternalId)));
  const left = [];
  full.forEach((wb, index) => {
    for (const { sheet } of SUBSET_SHEETS) {
      for (const row of rowsOf(wb, sheet)) {
        const named = ["CustomerRef", "VendorRef", "EntityRef_Vendor"].some((column) => parties.has(row[column]));
        if (named && !inStarter.has(row.ExternalId)) left.push(`${FULL_DATASETS[index]} ${sheet} ${row.ExternalId}`);
      }
    }
  });
  assert.deepEqual(left, []);
});

test("the starter's timeline ends where the full workbooks' newest date is", () => {
  assert.equal(timelineEnd(starter), latestDate(full[0]).value);
  assert.equal(latestDate(starter).value, timelineEnd(starter));
});

// What makes a full workbook shifted onto the starter's anchor land every shared
// record on exactly the starter's dates.
test("every full workbook is the same timeline, moved whole", () => {
  full.forEach((wb, index) => {
    const { offsets, newest } = timelineOffsets(full[0], wb);
    assert.deepEqual(offsets, [newest], FULL_DATASETS[index]);
  });
});

test("the starter carries none of the template workbook's text", () => {
  const entry = parseZip(readFileSync(STARTER_DATASET_PATH)).find((part) => part.name === "xl/sharedStrings.xml");
  assert.match(readEntryText(entry), /count="0"/);
});
