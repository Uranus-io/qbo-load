// Writing side of the dependency-free xlsx support: enough to rewrite whole
// sheets of a workbook this repo's reader can read back.
//
// The zip primitives here were duplicated inside shift-dataset-dates.mjs,
// which needed them to rewrite date cells in place. Patching a workbook's
// DATA — adding a missing account, correcting a stale reconciliation figure —
// needs the same machinery plus the ability to regenerate a sheet, so it
// moved here and the shifter imports it. One implementation, so a fix to the
// zip handling cannot land in one tool and miss the other.
//
// Same deliberate limits as the reader (xlsx-reader.mjs): standard generators
// only, no zip64, no formula evaluation. And the same reason for existing at
// all — not taking on the `xlsx` (SheetJS) npm package, whose published
// versions carry unpatched prototype-pollution / ReDoS advisories.
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Parses the zip's central directory into a mutable entry list (name +
// metadata + still-compressed data), tolerant of the streamed-write layout
// (data descriptors, general-purpose bit 3) these workbooks are written
// with — resolved by reading sizes/crc from the central directory (always
// authoritative) rather than the local file header.
export function parseZip(buf) {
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

  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < cdEntryCount; i++) {
    if (buf.readUInt32LE(ptr) !== CD_SIG) throw new Error(`Bad central directory signature at ${ptr}`);
    const versionMadeBy = buf.readUInt16LE(ptr + 4);
    const versionNeeded = buf.readUInt16LE(ptr + 6);
    const flag = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const modTime = buf.readUInt16LE(ptr + 12);
    const modDate = buf.readUInt16LE(ptr + 14);
    const crc = buf.readUInt32LE(ptr + 16);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const internalAttr = buf.readUInt16LE(ptr + 36);
    const externalAttr = buf.readUInt32LE(ptr + 38);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) throw new Error(`Bad local file header for ${name}`);
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;

    entries.push({
      name,
      versionMadeBy,
      versionNeeded,
      flag,
      method,
      modTime,
      modDate,
      crc32: crc,
      compSize,
      uncompSize,
      internalAttr,
      externalAttr,
      compressedData: buf.subarray(dataStart, dataStart + compSize),
    });
  }
  return entries;
}

export function readEntryText(entry) {
  const raw = entry.method === 0 ? entry.compressedData : inflateRawSync(entry.compressedData);
  return raw.toString("utf8");
}

export function replaceEntryText(entry, text) {
  const bytes = Buffer.from(text, "utf8");
  entry.compressedData = deflateRawSync(bytes);
  entry.compSize = entry.compressedData.length;
  entry.uncompSize = bytes.length;
  entry.crc32 = crc32(bytes);
  entry.method = 8;
}

// Rebuilds a standard (non-streamed) zip from entry metadata — every local
// header carries real sizes/crc up front and the data-descriptor bit is
// cleared, so the output never depends on trailing data-descriptor bytes.
export function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(e.versionNeeded || 20, 4);
    lfh.writeUInt16LE(e.flag & ~0x0008, 6);
    lfh.writeUInt16LE(e.method, 8);
    lfh.writeUInt16LE(e.modTime, 10);
    lfh.writeUInt16LE(e.modDate, 12);
    lfh.writeUInt32LE(e.crc32, 14);
    lfh.writeUInt32LE(e.compSize, 18);
    lfh.writeUInt32LE(e.uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localHeaderOffset = offset;
    localParts.push(lfh, nameBuf, e.compressedData);
    offset += lfh.length + nameBuf.length + e.compressedData.length;

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CD_SIG, 0);
    cd.writeUInt16LE(e.versionMadeBy || 20, 4);
    cd.writeUInt16LE(e.versionNeeded || 20, 6);
    cd.writeUInt16LE(e.flag & ~0x0008, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt16LE(e.modTime, 12);
    cd.writeUInt16LE(e.modDate, 14);
    cd.writeUInt32LE(e.crc32, 16);
    cd.writeUInt32LE(e.compSize, 20);
    cd.writeUInt32LE(e.uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(e.internalAttr || 0, 36);
    cd.writeUInt32LE(e.externalAttr || 0, 38);
    cd.writeUInt32LE(localHeaderOffset, 42);
    cdParts.push(cd, nameBuf);
  }

  const localBuf = Buffer.concat(localParts);
  const cdBuf = Buffer.concat(cdParts);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localBuf, cdBuf, eocd]);
}

// ── Sheet rewriting ───────────────────────────────────────────────────────

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function colName(index) {
  let name = "";
  let n = index;
  for (;;) {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
    if (n < 0) break;
  }
  return name;
}

// A value that round-trips through Number() unchanged is written as a numeric
// cell; everything else becomes an inline string.
//
// Inline strings rather than shared strings, deliberately. A shared-string
// cell is a pointer into a separate part, so editing one sheet would mean
// rewriting sharedStrings.xml and every other sheet's indexes into it — far
// more surface to get wrong than writing the text where it is used. The
// orphaned shared strings a rewritten sheet leaves behind are inert, the
// reader handles both forms, and the sheets patched here are tens of rows.
function cellXml(value, ref) {
  const text = value === undefined || value === null ? "" : String(value);
  if (text === "") return "";
  const isNumeric = /^-?(\d+\.?\d*|\.\d+)$/.test(text) && String(Number(text)) === text;
  if (isNumeric) return `<c r="${ref}"><v>${text}</v></c>`;
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

export function sheetDataXml(rows) {
  const out = ["<sheetData>"];
  rows.forEach((row, r) => {
    const cells = row.map((value, c) => cellXml(value, `${colName(c)}${r + 1}`)).join("");
    out.push(`<row r="${r + 1}">${cells}</row>`);
  });
  out.push("</sheetData>");
  return out.join("");
}

// Maps sheet NAME -> in-zip worksheet part, the same way the reader does.
function sheetParts(entries) {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const workbookXml = readEntryText(byName.get("xl/workbook.xml"));
  const relsXml = readEntryText(byName.get("xl/_rels/workbook.xml.rels"));

  const relTargets = new Map();
  for (const m of relsXml.matchAll(/<Relationship\s+([^>]*?)\/>/g)) {
    const id = /Id="([^"]+)"/.exec(m[1])?.[1];
    const target = /Target="([^"]+)"/.exec(m[1])?.[1];
    if (id && target) relTargets.set(id, target);
  }

  const parts = new Map();
  for (const m of workbookXml.matchAll(/<sheet\s+([^>]*?)\/>/g)) {
    const name = /name="([^"]+)"/.exec(m[1])?.[1];
    const rid = /r:id="([^"]+)"/.exec(m[1])?.[1];
    const target = relTargets.get(rid);
    if (!name || !target) continue;
    parts.set(name, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  return parts;
}

const SHEET_DATA = /<sheetData\s*\/>|<sheetData>[\s\S]*?<\/sheetData>/;

// Swaps the cells of the named sheets inside an already-parsed package.
//
// Surgical on purpose: only the <sheetData> element is swapped, so the
// worksheet keeps its column widths, freeze panes, autofilter and anything
// else the generator wrote. <dimension> is updated when present, because a
// stale one makes some readers show a truncated used-range.
function replaceSheetData(entries, sheets) {
  const parts = sheetParts(entries);
  const byName = new Map(entries.map((e) => [e.name, e]));

  for (const [sheetName, rows] of Object.entries(sheets)) {
    const partName = parts.get(sheetName);
    if (!partName) throw new Error(`No worksheet part for sheet "${sheetName}"`);
    const entry = byName.get(partName);
    if (!entry) throw new Error(`Worksheet part ${partName} missing from the package`);

    let xml = readEntryText(entry);
    if (!SHEET_DATA.test(xml)) {
      throw new Error(`${sheetName}: no <sheetData> element to replace`);
    }
    // A function rather than a replacement string, which would read "$&" or
    // "$'" in a cell's text as a substitution pattern instead of as text.
    xml = xml.replace(SHEET_DATA, () => sheetDataXml(rows));

    const width = Math.max(1, ...rows.map((r) => r.length));
    xml = xml.replace(
      /<dimension\s+ref="[^"]*"\s*\/>/,
      `<dimension ref="A1:${colName(width - 1)}${Math.max(1, rows.length)}"/>`
    );
    replaceEntryText(entry, xml);
  }
  return parts;
}

// Replaces whole sheets in a workbook, returning the new file bytes.
//
// `sheets` maps a sheet name to its full row array (header included), exactly
// the shape readWorkbook returns. Only the named sheets are touched; every
// other part of the package is carried across byte for byte.
export function writeSheets(sourcePath, sheets) {
  const entries = parseZip(readFileSync(sourcePath));
  replaceSheetData(entries, sheets);
  return buildZip(entries);
}

const EMPTY_SHARED_STRINGS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="0" uniqueCount="0"/>';

// A new workbook on an existing one's layout, returning the new file bytes.
// Every sheet is replaced, so none of the template's data survives: it
// supplies only the package around the cells — sheet order, column widths,
// frozen header rows, styles.
//
// Every sheet has to be supplied. A sheet left out would keep the template's
// rows, and those rows point into the shared-string table, which is emptied
// here: once no sheet refers to it, carrying it across would ship the
// template's entire text content (every customer name, every memo) inside a
// workbook that holds none of it.
export function rebuildWorkbook(templatePath, sheets) {
  const entries = parseZip(readFileSync(templatePath));
  const missing = [...sheetParts(entries).keys()].filter((name) => !(name in sheets));
  if (missing.length) throw new Error(`Every sheet must be supplied; missing: ${missing.join(", ")}`);
  replaceSheetData(entries, sheets);
  const sharedStrings = entries.find((entry) => entry.name === "xl/sharedStrings.xml");
  if (sharedStrings) replaceEntryText(sharedStrings, EMPTY_SHARED_STRINGS);
  return buildZip(entries);
}
