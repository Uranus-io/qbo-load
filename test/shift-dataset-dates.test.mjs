import assert from "node:assert/strict";
import test from "node:test";
import {
  addMonths,
  addMonthsToYearMonth,
  latestDate,
  shiftWorkbook,
  verifyShift,
  wholeMonthsTo,
} from "../nimbusstack/full-load/shift-dataset-dates.mjs";

// The shifter patches a list of XML parts it believes can hold a date. That
// list was wrong once — it knew about xl/sharedStrings.xml and not about
// inline strings in the worksheets, so the inventory workbooks could not be
// shifted at all. verifyShift is what makes the list untrustworthy on
// purpose: whatever the shifter patched, the result is read back and proved.
const sheet = (...rows) => rows;
const before = {
  "11_Invoices": sheet(
    ["ExternalId", "TxnDate", "DueDate", "TotalAmt"],
    ["INV-1", "2025-07-01", "2025-07-31", "100"]
  ),
  "04_Items": sheet(["ExternalId", "InvStartDate"], ["ITEM-30", "2025-07-01"]),
};
const shiftedBy = (days, overrides = {}) => ({
  "11_Invoices": sheet(
    ["ExternalId", "TxnDate", "DueDate", "TotalAmt"],
    ["INV-1", overrides.txnDate ?? "2025-07-11", overrides.dueDate ?? "2025-08-10", overrides.total ?? "100"]
  ),
  "04_Items": sheet(["ExternalId", "InvStartDate"], ["ITEM-30", overrides.invStart ?? "2025-07-11"]),
});

test("a uniform shift verifies and counts the dates it moved", () => {
  assert.equal(verifyShift(before, shiftedBy(10), 10), 3);
});

// The exact failure the inventory workbooks hit: dates in one part moved,
// dates in another part left behind.
test("a date the shifter failed to reach is caught", () => {
  assert.throws(
    () => verifyShift(before, shiftedBy(10, { invStart: "2025-07-01" }), 10),
    /04_Items row 2 col 2: 2025-07-01 should have become 2025-07-11, got "2025-07-01"/
  );
});

test("a date moved by the wrong amount is caught", () => {
  assert.throws(() => verifyShift(before, shiftedBy(10, { dueDate: "2025-08-09" }), 10), /should have become 2025-08-10/);
});

// The regex matches any <t> holding an ISO-shaped string; an amount or an id
// that got rewritten would be a catastrophe, so it is checked explicitly.
test("a non-date cell that changed is caught", () => {
  assert.throws(
    () => verifyShift(before, shiftedBy(10, { total: "999" }), 10),
    /non-date cell changed, "100" -> "999"/
  );
});

test("a structural change is caught", () => {
  const fewer = { ...shiftedBy(10) };
  fewer["11_Invoices"] = [fewer["11_Invoices"][0]];
  assert.throws(() => verifyShift(before, fewer, 10), /changed the row count of 11_Invoices: 2 -> 1/);
  const missing = { "11_Invoices": shiftedBy(10)["11_Invoices"] };
  assert.throws(() => verifyShift(before, missing, 10), /changed the sheet list/);
});

// A zero-day shift is a legitimate no-op (the dataset is already centered).
test("an offset of zero verifies against an unchanged workbook", () => {
  assert.equal(verifyShift(before, before, 0), 3);
});

// ── Whole-month shifting ──────────────────────────────────────────────────
//
// Multicurrency workbooks cannot shift by days: their rates are bucketed by
// month and each foreign transaction stores the rate for the month it falls
// in, so a day shift slides transactions out from under their own rates. A
// calendar-month shift keeps every transaction in the same position within
// its month, and moves the rate table with it.

test("a month shift keeps the day of the month", () => {
  assert.equal(addMonths("2025-07-20", 2), "2025-09-20");
  assert.equal(addMonths("2025-07-01", 12), "2026-07-01");
  assert.equal(addMonths("2026-03-15", -3), "2025-12-15");
});

// The month is what rate alignment depends on; the day is cosmetic, so it
// clamps rather than spilling into the following month.
test("a day that does not exist in the target month is clamped", () => {
  assert.equal(addMonths("2025-01-31", 1), "2025-02-28");
  assert.equal(addMonths("2024-01-31", 1), "2024-02-29");
  assert.equal(addMonths("2025-08-31", 1), "2025-09-30");
});

test("the rate table's Month column moves with it", () => {
  assert.equal(addMonthsToYearMonth("2025-07", 7), "2026-02");
  assert.equal(addMonthsToYearMonth("2025-12", 1), "2026-01");
});

// Never overshoot: an anchored dataset must not put anything in the future,
// so the remainder is left as up to a month of slack.
test("whole months to a target never land past it", () => {
  assert.equal(wholeMonthsTo("2026-08-26", "2027-04-15"), 7);   // 2027-03-26
  assert.equal(wholeMonthsTo("2026-08-26", "2026-09-23"), 0);   // +1 would be 09-26
  assert.equal(wholeMonthsTo("2026-08-26", "2026-09-26"), 1);   // lands exactly
  assert.equal(wholeMonthsTo("2026-08-26", "2026-08-01"), -1);  // already past it
});

test("a month shift moves dates and the Month column together", () => {
  const wb = {
    "11_Invoices": sheet(["ExternalId", "TxnDate", "TotalAmt"], ["INV-1", "2025-07-20", "100"]),
    "01B_ExchangeRates": sheet(
      ["Currency", "Month", "AsOfDate", "RateToUSD"],
      ["CAD", "2025-07", "2025-07-01", "0.7205"]
    ),
  };
  const out = shiftWorkbook(wb, { months: 7 });
  assert.deepEqual(out["11_Invoices"][1], ["INV-1", "2026-02-20", "100"]);
  // The transaction's month and the rate's month move in lockstep, which is
  // the whole point: both are now 2026-02.
  assert.deepEqual(out["01B_ExchangeRates"][1], ["CAD", "2026-02", "2026-02-01", "0.7205"]);
});

test("a day shift refuses a workbook with a Month column", () => {
  const wb = {
    "01B_ExchangeRates": sheet(["Currency", "Month", "AsOfDate"], ["CAD", "2025-07", "2025-07-01"]),
  };
  assert.throws(() => shiftWorkbook(wb, { days: 28 }), /only a whole-month shift can move coherently/);
});

test("verifyShift checks a month shift as strictly as a day shift", () => {
  const wb = {
    "01B_ExchangeRates": sheet(
      ["Currency", "Month", "AsOfDate", "RateToUSD"],
      ["CAD", "2025-07", "2025-07-01", "0.7205"]
    ),
  };
  const good = shiftWorkbook(wb, { months: 7 });
  assert.equal(verifyShift(wb, good, { months: 7 }), 2);

  // A Month column left behind while its AsOfDate moved is exactly the
  // desynchronisation this whole granularity exists to prevent.
  const bad = JSON.parse(JSON.stringify(good));
  bad["01B_ExchangeRates"][1][1] = "2025-07";
  assert.throws(() => verifyShift(wb, bad, { months: 7 }), /2025-07 should have become 2026-02/);
});

// The starter dataset anchors on a dated row in _ReadMe, a sheet whose columns
// have no headers; the row's own label says what the date is.
test("the newest date on a label/value sheet is named by its row", () => {
  const wb = {
    _ReadMe: sheet(["Title"], ["Timeline end", "2026-09-25"]),
    "11_Invoices": sheet(["ExternalId", "TxnDate"], ["INV-1", "2026-09-01"]),
  };
  assert.deepEqual(latestDate(wb), { value: "2026-09-25", where: "_ReadMe.Timeline end" });
});
