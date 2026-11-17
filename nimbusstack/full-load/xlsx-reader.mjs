// Minimal dependency-free .xlsx reader: enough to read a workbook produced by
// a standard generator (openpyxl/Excel) — sheets, shared strings, plain cell
// values. No formulas, no rich text runs beyond <t>, no zip64. Deliberately
// avoids adding the `xlsx` (SheetJS) npm package, which carries unpatched
// prototype-pollution / ReDoS advisories on the versions published to npm.
import { inflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function readZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("Not a valid zip: EOCD record not found");

  const cdEntryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let ptr = cdOffset;
  for (let i = 0; i < cdEntryCount; i++) {
    if (buf.readUInt32LE(ptr) !== CD_SIG) {
      throw new Error(`Bad central directory entry signature at offset ${ptr}`);
    }
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error(`Bad local file header signature for ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (compressionMethod === 0) data = compressed;
    else if (compressionMethod === 8) data = inflateRawSync(compressed);
    else throw new Error(`Unsupported compression method ${compressionMethod} for ${name}`);

    entries.set(name, data);
  }
  return entries;
}

const NAMED_ENTITIES = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

// Numeric character references matter as much as the named ones here. The
// inventory workbooks write every em dash as &#8212; rather than as UTF-8,
// and a decoder that only knew the five named entities handed the loader
// the literal text "&#8212;" — which it would have posted to QBO inside
// 6,776 descriptions and memos, visible to anyone who opened the company.
//
// One pass, not five chained replaces: chaining turns &amp;#8212; (an
// escaped ampersand that happens to be followed by "#8212;") into an em
// dash, because the &amp; step manufactures an entity the next step then
// decodes. Scanning once leaves each token decoded exactly once.
function decodeXmlEntities(s) {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] !== "#") return NAMED_ENTITIES[body] ?? whole;
    const code = body[1] === "x" || body[1] === "X"
      ? parseInt(body.slice(2), 16)
      : parseInt(body.slice(1), 10);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function parseSharedStrings(xml) {
  const strings = [];
  const siRegex = /<si>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRegex.exec(xml))) {
    const inner = m[1];
    const tMatches = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)];
    strings.push(tMatches.map((t) => decodeXmlEntities(t[1])).join(""));
  }
  return strings;
}

function colLetterToIndex(letters) {
  let idx = 0;
  for (const ch of letters) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

function parseSheetRows(xml, sharedStrings) {
  const rows = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRegex.exec(xml))) {
    const rowXml = rm[1];
    const cellRegex = /<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    const cells = {};
    let cm;
    while ((cm = cellRegex.exec(rowXml))) {
      const attrs = cm[1];
      const inner = cm[2];
      const rMatch = /r="([A-Z]+)\d+"/.exec(attrs);
      if (!rMatch) continue;
      const tMatch = /\st="([^"]+)"/.exec(attrs);
      const type = tMatch ? tMatch[1] : undefined;
      let value = "";
      if (inner) {
        // Boolean flag columns in some generators are written as a formula
        // (<f>TRUE()</f> / <f>FALSE()</f>) with no cached <v> — evaluate
        // just these two literal-constant formulas rather than a general
        // formula engine (out of scope per this reader's own design).
        const fMatch = /<f>([\s\S]*?)<\/f>/.exec(inner);
        if (fMatch && fMatch[1] === "TRUE()") value = "1";
        else if (fMatch && fMatch[1] === "FALSE()") value = "0";
        else if (type === "s") {
          const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
          value = v ? sharedStrings[parseInt(v[1], 10)] ?? "" : "";
        } else if (type === "inlineStr") {
          const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
          value = t ? decodeXmlEntities(t[1]) : "";
        } else {
          const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
          value = v ? decodeXmlEntities(v[1]) : "";
        }
      }
      cells[colLetterToIndex(rMatch[1])] = value;
    }
    const maxCol = Math.max(-1, ...Object.keys(cells).map(Number));
    const rowArr = [];
    for (let i = 0; i <= maxCol; i++) rowArr.push(cells[i] ?? "");
    rows.push(rowArr);
  }
  return rows;
}

function parseWorkbookSheetList(workbookXml, relsXml) {
  const relTargets = new Map();
  const relRegex = /<Relationship\s+([^>]*?)\/>/g;
  let rm;
  while ((rm = relRegex.exec(relsXml))) {
    const attrs = rm[1];
    const id = /Id="([^"]+)"/.exec(attrs)?.[1];
    const target = /Target="([^"]+)"/.exec(attrs)?.[1];
    if (id && target) relTargets.set(id, target);
  }

  const sheets = [];
  const sheetRegex = /<sheet\s+([^>]*?)\/>/g;
  let sm;
  while ((sm = sheetRegex.exec(workbookXml))) {
    const attrs = sm[1];
    const name = /name="([^"]+)"/.exec(attrs)?.[1];
    const rid = /r:id="([^"]+)"/.exec(attrs)?.[1];
    sheets.push({ name, target: relTargets.get(rid) });
  }
  return sheets;
}

// Returns { [sheetName]: string[][] } — each sheet as an array of row arrays
// (raw string cell values, column-aligned, '' for blanks/gaps).
export function readWorkbook(filePath) {
  return readWorkbookFromBuffer(readFileSync(filePath));
}

// The same read, from bytes already in hand. The date shifter builds a
// candidate workbook in memory and reads it back to prove the shift landed
// before writing anything to disk.
export function readWorkbookFromBuffer(buf) {
  const entries = readZipEntries(buf);

  const workbookXml = entries.get("xl/workbook.xml").toString("utf8");
  const relsXml = entries.get("xl/_rels/workbook.xml.rels").toString("utf8");
  const sharedStringsBuf = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sharedStringsBuf ? parseSharedStrings(sharedStringsBuf.toString("utf8")) : [];

  const sheetList = parseWorkbookSheetList(workbookXml, relsXml);
  const result = {};
  for (const { name, target } of sheetList) {
    // Target is package-relative to xl/ (e.g. "worksheets/sheet1.xml") per
    // most generators, but some (seen in a 3.0-era workbook) emit an
    // archive-absolute path instead (e.g. "/xl/worksheets/sheet1.xml").
    // Normalize both to the in-zip entry name.
    const entryName = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    const entry = entries.get(entryName);
    if (!entry) throw new Error(`Sheet entry not found for ${name} (${target})`);
    result[name] = parseSheetRows(entry.toString("utf8"), sharedStrings);
  }
  return result;
}

// Converts a sheet's raw rows (first row = header) into an array of objects.
//
// Entirely-empty rows are dropped. Spreadsheet editors pad a sheet's used
// range with blank rows — re-saving this workbook in one produced ~1000 rows
// per sheet behind 2-27 real records — and those rows are formatting, not
// data. Keeping them was actively dangerous: a blank row has no ExternalId,
// so the loader treated it as "not yet loaded", built a payload of undefined
// fields, and would have sent 18,886 empty records to QBO in 630 batch calls.
//
// Only rows where EVERY cell is empty are dropped. A row carrying data but
// missing its ExternalId is a real defect and must survive to be reported.
export function sheetToObjects(rows) {
  if (rows.length === 0) return [];
  const [header, ...dataRows] = rows;
  return dataRows
    .filter((row) => row.some((cell) => String(cell ?? "").trim() !== ""))
    .map((row) => {
      const obj = {};
      header.forEach((key, i) => {
        obj[key] = row[i] ?? "";
      });
      return obj;
    });
}
