import assert from "node:assert/strict";
import test from "node:test";
import { sheetToObjects } from "../nimbusstack/full-load/xlsx-reader.mjs";

const HEADER = ["ExternalId", "Name", "AccountType"];

// Re-saving a workbook in a spreadsheet editor pads the used range with blank
// rows. A blank row has no ExternalId, so the loader treated it as "not yet
// loaded" and built a payload of undefined fields for it — 18,886 empty
// records bound for QBO from a 95-record workbook.
test("entirely-empty padding rows are dropped", () => {
  const rows = [
    HEADER,
    ["ACC-1", "Checking", "Bank"],
    ["", "", ""],
    ["   ", "", "  "],
    ["ACC-2", "Savings", "Bank"],
    ...Array.from({ length: 900 }, () => ["", "", ""]),
  ];
  const objects = sheetToObjects(rows);
  assert.equal(objects.length, 2);
  assert.deepEqual(objects.map((o) => o.ExternalId), ["ACC-1", "ACC-2"]);
});

// A row carrying data but missing its identifier is a genuine defect and has
// to survive so the validator can report it.
test("a row with content but no ExternalId is kept, not silently dropped", () => {
  const objects = sheetToObjects([HEADER, ["", "Orphan Account", "Bank"]]);
  assert.equal(objects.length, 1);
  assert.equal(objects[0].ExternalId, "");
  assert.equal(objects[0].Name, "Orphan Account");
});

test("a row whose only content is in a later column is kept", () => {
  const objects = sheetToObjects([HEADER, ["", "", "Bank"]]);
  assert.equal(objects.length, 1);
  assert.equal(objects[0].AccountType, "Bank");
});

test("a zero is content, not emptiness", () => {
  const objects = sheetToObjects([["ExternalId", "Amount"], ["", "0"], ["", ""]]);
  assert.equal(objects.length, 1);
  assert.equal(objects[0].Amount, "0");
});

test("a sheet of nothing but padding yields no records", () => {
  assert.deepEqual(sheetToObjects([HEADER, ["", "", ""], ["", "", ""]]), []);
});

test("an empty sheet is still handled", () => {
  assert.deepEqual(sheetToObjects([]), []);
});

// ── Entity decoding ─────────────────────────────────────────────────────
// The inventory workbooks write every em dash as the numeric reference
// &#8212; rather than as UTF-8. A decoder that knew only the five named
// entities handed the loader the literal text "&#8212;", which would have
// gone to QBO inside 6,776 descriptions and memos.
import { readWorkbook } from "../nimbusstack/full-load/xlsx-reader.mjs";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

// Minimal single-sheet .xlsx, so the decoding can be driven through the
// real reader rather than an exported internal.
function xlsxWith(cellXml) {
  const files = [
    ["[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'],
    ["_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'],
    ["xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="ws" Target="worksheets/sheet1.xml"/></Relationships>'],
    ["xl/worksheets/sheet1.xml", `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Description</t></is></c></row><row r="2">${cellXml}</row></sheetData></worksheet>`],
  ];
  const chunks = [];
  const central = [];
  let offset = 0;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  for (const [name, text] of files) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(text);
    const comp = deflateRawSync(data);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc32(data), 14); lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    chunks.push(lfh, nameBuf, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc32(data), 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }
  const localPart = Buffer.concat(chunks);
  const centralPart = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralPart.length, 12); eocd.writeUInt32LE(localPart.length, 16);
  const file = path.join(mkdtempSync(path.join(tmpdir(), "xlsx-")), "book.xlsx");
  writeFileSync(file, Buffer.concat([localPart, centralPart, eocd]));
  return file;
}

const firstCell = (cellXml) => readWorkbook(xlsxWith(cellXml)).S1[1][0];

test("a decimal character reference is decoded", () => {
  assert.equal(firstCell('<c r="A2" t="inlineStr"><is><t>EG-100 &#8212; 4-port</t></is></c>'), "EG-100 — 4-port");
});

test("a hex character reference is decoded", () => {
  assert.equal(firstCell('<c r="A2" t="inlineStr"><is><t>EG-100 &#x2014; 4-port</t></is></c>'), "EG-100 — 4-port");
});

test("named entities still decode", () => {
  assert.equal(firstCell('<c r="A2" t="inlineStr"><is><t>R&amp;D &lt;draft&gt;</t></is></c>'), "R&D <draft>");
});

// An escaped ampersand that happens to be followed by "#8212;" is the text
// "&#8212;", not an em dash. Chained replaces got this wrong: the &amp;
// step manufactured an entity the numeric step then decoded.
test("an escaped ampersand before a numeric reference is not decoded twice", () => {
  assert.equal(firstCell('<c r="A2" t="inlineStr"><is><t>literal &amp;#8212; here</t></is></c>'), "literal &#8212; here");
});

test("something that only looks like an entity is left alone", () => {
  assert.equal(firstCell('<c r="A2" t="inlineStr"><is><t>5 &lt; 6 &nope; &#99999999999;</t></is></c>'), "5 < 6 &nope; &#99999999999;");
});
