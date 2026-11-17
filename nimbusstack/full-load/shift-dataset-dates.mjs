// Moves the configured dataset workbook's timeline so a load produces a
// company with recent activity, however long ago the fixture was generated.
//
// This is a source-file transform ONLY: it reads and writes the local xlsx and
// makes no network calls — a live QBO org is never touched by this script.
//
// Idempotent by construction: the first run snapshots the untouched workbook
// as <dataset>.original.xlsx, and every run recomputes from that pristine
// baseline rather than from whatever the working copy currently holds. So
// running it twice, or once a month from now, always produces a correct,
// non-compounding result.
//
// ── Two placements ────────────────────────────────────────────────────────
//
//   --anchor=center   the fiscal year straddles today: roughly six months of
//                     history and six months of forward-dated activity.
//   --anchor=latest   the newest date in the workbook lands on (or just
//                     before) today, so nothing is forward-dated and the
//                     company reads as one with a year of history and
//                     nothing pending.
//
// `latest` anchors on the newest date ANYWHERE, not the newest TxnDate: in
// these datasets that is an invoice due date about a month past the last
// transaction, and anchoring on TxnDate would leave those in the future.
//
// ── Two granularities, and why the choice is not free ─────────────────────
//
// A single-currency workbook shifts by DAYS. Every date is a bare ISO string,
// so the shift is a uniform substitution that preserves every interval
// exactly: invoice to due date, hire date to today, everything.
//
// A multicurrency workbook cannot. Its exchange rates are bucketed by month,
// and every foreign transaction carries, as a stored value, the rate for the
// month it falls in — all 1,047 of them agree in the shipped data. A shift by
// days moves transactions across month boundaries relative to the rate they
// hold, and the two stop agreeing: measured at a 28-day shift, 758 of 1,047
// disagree and 80 land in a month the table does not cover. Nothing would
// reject that load — QBO stores whatever rate it is sent — so it is a silent
// loss of the one thing the multicurrency variant exists to demonstrate.
//
// So those shift by whole CALENDAR MONTHS instead, which keeps every
// transaction in the same position within its own month and moves the rate
// table with it, Month column and all. The cost is that day-level intervals
// can change by a day or two where month lengths differ, and that the landing
// point is only accurate to within a month — both far cheaper than a rate
// table that quietly disagrees with its own transactions.
//
// The granularity is chosen from the workbook unless --granularity says
// otherwise, so the ordinary case is just `npm run shift-dates`.
//
// Whatever is patched, the result is VERIFIED: the candidate workbook is built
// in memory, read back through the same reader the loader uses, and compared
// cell by cell against the source. Every date must have moved by exactly the
// offset and nothing else may differ, or nothing is written.
//
// Usage:
//   npm run shift-dates -- --dry-run
//   npm run shift-dates -- --anchor=latest
//   npm run shift-dates -- --granularity=month
//   npm run shift-dates -- --today=2026-09-01        (testing)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync, copyFileSync, existsSync } from "node:fs";
import { readWorkbook, readWorkbookFromBuffer, sheetToObjects } from "./xlsx-reader.mjs";
import { writeSheets } from "./xlsx-writer.mjs";
import { detectFeatures } from "./dataset-features.mjs";
import { datasetPath, originalDatasetPath } from "./dataset-path.mjs";

// This dataset covers 365 days, inclusive of the opening journal entry date.
const FISCAL_SPAN_DAYS = 364;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const YEAR_MONTH = /^\d{4}-\d{2}$/;
// The only column holding a bare YYYY-MM. Named rather than pattern-matched
// across the whole workbook, because a blanket YYYY-MM rewrite would be one
// unlucky identifier away from corrupting data.
const MONTH_COLUMN = "Month";

const DAY_MS = 86_400_000;

function toUtcMs(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function fmtUtcMs(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

// Calendar-month arithmetic, clamping the day to the target month's length so
// 31 January plus one month is 28 February rather than spilling into March.
// The month is what matters for rate alignment; the day is cosmetic.
export function addMonths(isoDate, months) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const target = y * 12 + (m - 1) + months;
  const ty = Math.floor(target / 12);
  const tm = ((target % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return fmtUtcMs(Date.UTC(ty, tm, Math.min(d, lastDay)));
}

export function addMonthsToYearMonth(yearMonth, months) {
  return addMonths(`${yearMonth}-01`, months).slice(0, 7);
}

// An offset is {days} or {months} — never both.
export function shiftDate(isoDate, offset) {
  return offset.months !== undefined
    ? addMonths(isoDate, offset.months)
    : fmtUtcMs(toUtcMs(isoDate) + offset.days * DAY_MS);
}

export function describeOffset(offset) {
  if (offset.months !== undefined) {
    const n = offset.months;
    return `${n >= 0 ? "+" : ""}${n} month${Math.abs(n) === 1 ? "" : "s"}`;
  }
  return `${offset.days >= 0 ? "+" : ""}${offset.days} day${Math.abs(offset.days) === 1 ? "" : "s"}`;
}

// Accepts a bare number for backwards compatibility: that has always meant
// days, and the tests that pin this behaviour say so.
function asOffset(offset) {
  return typeof offset === "number" ? { days: offset } : offset;
}

// The newest date anywhere in the workbook, and where it lives.
export function latestDate(workbook) {
  let value = "";
  let where = "";
  for (const [sheet, rows] of Object.entries(workbook)) {
    if (!rows?.length) continue;
    const header = rows[0];
    for (let r = 1; r < rows.length; r++) {
      for (let c = 0; c < rows[r].length; c++) {
        const cell = rows[r][c];
        if (!ISO_DATE.test(cell) || cell <= value) continue;
        value = cell;
        // A label/value sheet (_ReadMe) has no header for the column, but its
        // row says what the date is.
        where = `${sheet}.${header[c] || rows[r][0] || `column ${c + 1}`}`;
      }
    }
  }
  return { value, where };
}

// Whether a cell is a date this script moves, given its column's header.
function cellKind(header, columnIndex, value) {
  if (ISO_DATE.test(value)) return "date";
  if (header?.[columnIndex] === MONTH_COLUMN && YEAR_MONTH.test(value)) return "month";
  return null;
}

// The whole transform, as a pure function over the workbook the reader
// returns. Producing the shifted rows here — rather than substituting inside
// the XML — is what lets the rate table's Month column move with everything
// else, and it is the same shape verifyShift compares against.
export function shiftWorkbook(workbook, offset) {
  const shift = asOffset(offset);
  const shifted = {};
  for (const [sheet, rows] of Object.entries(workbook)) {
    const header = rows?.[0];
    shifted[sheet] = (rows || []).map((row, r) =>
      row.map((cell, c) => {
        if (r === 0) return cell;
        const kind = cellKind(header, c, cell);
        if (kind === "date") return shiftDate(cell, shift);
        if (kind === "month") {
          if (shift.months === undefined) {
            throw new Error(
              `${sheet} holds a ${MONTH_COLUMN} column, which only a whole-month shift can move coherently`
            );
          }
          return addMonthsToYearMonth(cell, shift.months);
        }
        return cell;
      })
    );
  }
  return shifted;
}

// Every cell of every sheet: a date must have moved by exactly the offset, and
// nothing else may have changed at all. Throws on the first discrepancy so a
// bad shift is never written over the working copy.
export function verifyShift(before, after, offset) {
  const shift = asOffset(offset);
  const beforeSheets = Object.keys(before);
  const afterSheets = Object.keys(after);
  if (beforeSheets.join("|") !== afterSheets.join("|")) {
    throw new Error(`Shift changed the sheet list: ${beforeSheets.length} -> ${afterSheets.length}`);
  }
  let moved = 0;
  for (const sheet of beforeSheets) {
    const rowsBefore = before[sheet];
    const rowsAfter = after[sheet];
    if (rowsBefore.length !== rowsAfter.length) {
      throw new Error(`Shift changed the row count of ${sheet}: ${rowsBefore.length} -> ${rowsAfter.length}`);
    }
    const header = rowsBefore[0];
    for (let r = 0; r < rowsBefore.length; r++) {
      const cellsBefore = rowsBefore[r];
      const cellsAfter = rowsAfter[r];
      for (let c = 0; c < Math.max(cellsBefore.length, cellsAfter.length); c++) {
        const was = cellsBefore[c] ?? "";
        const now = cellsAfter[c] ?? "";
        const kind = r === 0 ? null : cellKind(header, c, was);
        if (kind === "date" || kind === "month") {
          const expected =
            kind === "date" ? shiftDate(was, shift) : addMonthsToYearMonth(was, shift.months ?? 0);
          if (now !== expected) {
            throw new Error(`${sheet} row ${r + 1} col ${c + 1}: ${was} should have become ${expected}, got "${now}"`);
          }
          moved++;
          continue;
        }
        if (was !== now) {
          throw new Error(`${sheet} row ${r + 1} col ${c + 1}: non-date cell changed, "${was}" -> "${now}"`);
        }
      }
    }
  }
  console.log(`Verified: ${moved} date cell(s) moved by exactly ${describeOffset(shift)}, nothing else changed.`);
  return moved;
}

// How far to move, in whole months, so `from` lands on or just before `to`.
// Never overshoots: a dataset anchored to "latest" must not put anything in
// the future, so the remainder is left as up to a month of slack.
export function wholeMonthsTo(from, to) {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  let months = (ty - fy) * 12 + (tm - fm);
  if (addMonths(from, months) > to) months--;
  return months;
}

function main() {
  // Resolved here rather than at import, so importing this module for
  // latestDate() and friends never resolves a dataset or exits the process.
  const XLSX_PATH = datasetPath();
  const ORIGINAL_PATH = originalDatasetPath(XLSX_PATH);
  const args = process.argv.slice(2);
  const DRY_RUN = args.includes("--dry-run");
  const TODAY_OVERRIDE = args.find((a) => a.startsWith("--today="))?.slice("--today=".length);
  const ANCHOR = args.find((a) => a.startsWith("--anchor="))?.slice("--anchor=".length) || "center";
  const GRANULARITY = args.find((a) => a.startsWith("--granularity="))?.slice("--granularity=".length);
  if (!["center", "latest"].includes(ANCHOR)) {
    throw new Error(`Unknown --anchor=${ANCHOR}. Use "center" (default) or "latest".`);
  }
  if (GRANULARITY && !["day", "month"].includes(GRANULARITY)) {
    throw new Error(`Unknown --granularity=${GRANULARITY}. Use "day" or "month".`);
  }

  const sourcePath = existsSync(ORIGINAL_PATH) ? ORIGINAL_PATH : XLSX_PATH;
  const workbook = readWorkbook(sourcePath);
  const features = detectFeatures(workbook);

  // Multicurrency forces whole months — see the header comment. Asking for
  // days anyway is refused rather than quietly upgraded, because the result
  // would not be what was asked for.
  const granularity = GRANULARITY || (features.multiCurrency ? "month" : "day");
  if (features.multiCurrency && granularity === "day") {
    throw new Error(
      `${path.basename(sourcePath)} carries ${features.currencies.join(", ")} and cannot be shifted by days.\n` +
      "Its exchange rates are bucketed by month and every foreign transaction holds the rate for the month " +
      "it falls in; a day shift moves transactions across month boundaries and the two stop agreeing — 758 " +
      "of 1,047 at a 28-day shift, with nothing to reject the load.\n" +
      "Drop --granularity=day to shift by whole months instead."
    );
  }

  const today = TODAY_OVERRIDE || new Date().toISOString().slice(0, 10);
  const todayMs = toUtcMs(today);
  const latest = latestDate(workbook);

  let offset;
  if (ANCHOR === "latest") {
    if (!latest.value) throw new Error("No ISO dates found to anchor on");
    offset =
      granularity === "month"
        ? { months: wholeMonthsTo(latest.value, today) }
        : { days: Math.round((todayMs - toUtcMs(latest.value)) / DAY_MS) };
    const landing = shiftDate(latest.value, offset);
    console.log(`Anchor                 : newest date -> today (${granularity} granularity)`);
    console.log(`Newest date in source  : ${latest.value}  (${latest.where})`);
    console.log(`Target ("today")       : ${today}`);
    console.log(`Offset                 : ${describeOffset(offset)}`);
    console.log(
      `Newest date after shift: ${landing}` +
        (landing === today
          ? ""
          : `  (${Math.round((todayMs - toUtcMs(landing)) / DAY_MS)} day(s) before today — whole months cannot land exactly)`)
    );
  } else {
    const opening = sheetToObjects(workbook["21_JournalEntries"]).find((row) => row.ExternalId === "JE-90001");
    if (!ISO_DATE.test(opening?.TxnDate ?? "")) {
      throw new Error("Cannot determine fiscal window: JE-90001 needs an ISO TxnDate");
    }
    const startMs = toUtcMs(opening.TxnDate);
    const endMs = startMs + FISCAL_SPAN_DAYS * DAY_MS;
    const center = fmtUtcMs(startMs + Math.round((endMs - startMs) / 2));
    offset =
      granularity === "month"
        ? { months: wholeMonthsTo(center, today) }
        : { days: Math.round((todayMs - toUtcMs(center)) / DAY_MS) };
    console.log(`Anchor                 : fiscal year centred on today (${granularity} granularity)`);
    console.log(`Baseline fiscal window : ${fmtUtcMs(startMs)} .. ${fmtUtcMs(endMs)}`);
    console.log(`Target center ("today"): ${today}`);
    console.log(`Offset                 : ${describeOffset(offset)}`);
    console.log(
      `New window after shift : ${shiftDate(fmtUtcMs(startMs), offset)} .. ${shiftDate(fmtUtcMs(endMs), offset)}`
    );
  }

  if ((offset.days ?? offset.months) === 0) {
    console.log("\nAlready placed where you asked for — nothing to shift.");
    return;
  }

  const shifted = shiftWorkbook(workbook, offset);
  const candidate = writeSheets(sourcePath, shifted);

  // Prove it before writing. Reading the candidate back through the loader's
  // own reader is the only check that cannot be fooled by a date stored
  // somewhere this script does not know about.
  verifyShift(workbook, readWorkbookFromBuffer(candidate), offset);

  const after = latestDate(readWorkbookFromBuffer(candidate));
  console.log(`Newest date now        : ${after.value}  (${after.where})`);

  if (DRY_RUN) {
    console.log("--dry-run: shift verified, no file written.");
    return;
  }

  if (!existsSync(ORIGINAL_PATH)) copyFileSync(XLSX_PATH, ORIGINAL_PATH);
  writeFileSync(XLSX_PATH, candidate);
  console.log(`Wrote shifted dataset -> ${XLSX_PATH}`);
  console.log(`(Pristine baseline untouched at ${ORIGINAL_PATH}.)`);
  console.log("Next: npm run validate, then npm run check.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A refusal here is a considered answer, not a crash — print it as one.
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
