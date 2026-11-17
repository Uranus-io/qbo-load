// The writing half of the xlsx support, which exists so a workbook's DATA can
// be corrected in place — a missing account, a stale reconciliation figure, a
// deposit line pointing at the wrong payment.
//
// The bar it has to clear is that a workbook rewritten by it reads back
// through the loader's own reader unchanged except where it was meant to
// change. Anything less and a "correction" quietly corrupts 5,000 customers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readWorkbook, readWorkbookFromBuffer } from "../nimbusstack/full-load/xlsx-reader.mjs";
import { buildZip, parseZip, readEntryText, rebuildWorkbook, sheetDataXml, writeSheets } from "../nimbusstack/full-load/xlsx-writer.mjs";

// A two-sheet workbook built through the writer's own zip builder, so the
// test drives the real code path rather than a hand-rolled archive.
function makeWorkbook(sheets, extraParts = []) {
  const sheetNames = Object.keys(sheets);
  const parts = [
    ["[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'],
    ["_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'],
    [
      "xl/workbook.xml",
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets>' +
        sheetNames.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
        "</sheets></workbook>",
    ],
    [
      "xl/_rels/workbook.xml.rels",
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheetNames.map((_, i) => `<Relationship Id="rId${i + 1}" Type="ws" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
        "</Relationships>",
    ],
    ...sheetNames.map((name, i) => [
      `xl/worksheets/sheet${i + 1}.xml`,
      '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<dimension ref="A1:A1"/><cols><col min="1" max="1" width="30"/></cols>' +
        sheetDataXml(sheets[name]) +
        "</worksheet>",
    ]),
    ...extraParts,
  ];

  const entries = parts.map(([name, text]) => {
    const data = Buffer.from(text, "utf8");
    return {
      name,
      versionMadeBy: 20,
      versionNeeded: 20,
      flag: 0,
      method: 0,
      modTime: 0,
      modDate: 0,
      crc32: 0,
      compSize: data.length,
      uncompSize: data.length,
      internalAttr: 0,
      externalAttr: 0,
      compressedData: data,
    };
  });
  const file = path.join(mkdtempSync(path.join(tmpdir(), "bulkflow-writer-")), "book.xlsx");
  writeFileSync(file, buildZip(entries));
  return file;
}

const ROWS = [
  ["ExternalId", "Name", "Amount"],
  ["ACC-1", "Checking", "100.5"],
  ["ACC-2", "Savings", "2480.62"],
];

test("a rewritten sheet reads back exactly as written", () => {
  const file = makeWorkbook({ Alpha: ROWS, Beta: [["K"], ["v"]] });
  const updated = [...ROWS.map((r) => [...r])];
  updated[1][1] = "Operating Checking";
  const wb = readWorkbookFromBuffer(writeSheets(file, { Alpha: updated }));
  assert.deepEqual(wb.Alpha, updated);
});

test("sheets that were not named are carried across untouched", () => {
  const file = makeWorkbook({ Alpha: ROWS, Beta: [["K"], ["v"]] });
  const wb = readWorkbookFromBuffer(writeSheets(file, { Alpha: ROWS }));
  assert.deepEqual(wb.Beta, [["K"], ["v"]]);
});

test("rewriting a sheet with its own content changes nothing at all", () => {
  const file = makeWorkbook({ Alpha: ROWS, Beta: [["K"], ["v"]] });
  const before = readWorkbook(file);
  const after = readWorkbookFromBuffer(writeSheets(file, before));
  assert.deepEqual(after, before);
});

// Numbers have to stay numbers: _Reconciliation targets are read with
// Number(), and a value written as text that does not parse would compare as
// NaN against every computed figure.
test("numeric cells survive as numbers and text stays text", () => {
  const file = makeWorkbook({ Alpha: ROWS });
  const wb = readWorkbookFromBuffer(writeSheets(file, { Alpha: ROWS }));
  assert.equal(wb.Alpha[1][2], "100.5");
  assert.equal(Number(wb.Alpha[2][2]), 2480.62);
});

test("characters that would break the XML are escaped, not dropped", () => {
  const rows = [["Metric", "Notes"], ["Open AR & AP", '<tag> "quoted" — em dash']];
  const file = makeWorkbook({ Alpha: rows });
  const wb = readWorkbookFromBuffer(writeSheets(file, { Alpha: rows }));
  assert.deepEqual(wb.Alpha, rows);
});

test("a row added to a sheet is there when it is read back", () => {
  const file = makeWorkbook({ Alpha: ROWS });
  const grown = [...ROWS, ["ACC-3", "Hardware Revenue", "0"]];
  const wb = readWorkbookFromBuffer(writeSheets(file, { Alpha: grown }));
  assert.equal(wb.Alpha.length, 4);
  assert.deepEqual(wb.Alpha[3], ["ACC-3", "Hardware Revenue", "0"]);
});

test("naming a sheet the workbook does not have is refused", () => {
  const file = makeWorkbook({ Alpha: ROWS });
  assert.throws(() => writeSheets(file, { Nope: ROWS }), /No worksheet part for sheet "Nope"/);
});

// A cell's text goes into the sheet XML through String.replace, where "$&"
// and "$'" in a replacement STRING are patterns, not text.
test("text that looks like a replacement pattern is written as text", () => {
  const rows = [["Memo"], ["Costs $& fees, $' and $1"]];
  const file = makeWorkbook({ Alpha: ROWS });
  const wb = readWorkbookFromBuffer(writeSheets(file, { Alpha: rows }));
  assert.deepEqual(wb.Alpha, rows);
});

test("a rebuilt workbook has only the new rows, and none of the template's text", () => {
  const sharedStrings =
    '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">' +
    "<si><t>Secret customer name</t></si></sst>";
  const file = makeWorkbook({ Alpha: ROWS, Beta: [["K"], ["v"]] }, [["xl/sharedStrings.xml", sharedStrings]]);
  const bytes = rebuildWorkbook(file, { Alpha: [["ExternalId"], ["ACC-9"]], Beta: [["K"]] });
  const wb = readWorkbookFromBuffer(bytes);
  assert.deepEqual(wb.Alpha, [["ExternalId"], ["ACC-9"]]);
  assert.deepEqual(wb.Beta, [["K"]]);
  const table = readEntryText(parseZip(bytes).find((entry) => entry.name === "xl/sharedStrings.xml"));
  assert.match(table, /count="0"/);
  assert.doesNotMatch(table, /Secret/);
});

test("a rebuilt workbook needs every sheet, or old rows would survive", () => {
  const file = makeWorkbook({ Alpha: ROWS, Beta: [["K"]] });
  assert.throws(() => rebuildWorkbook(file, { Alpha: ROWS }), /missing: Beta/);
});
