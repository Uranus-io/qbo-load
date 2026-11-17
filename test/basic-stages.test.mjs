import assert from "node:assert/strict";
import test from "node:test";
import { faultLines, keyLines, stripAnsi, summarizeExisting } from "../nimbusstack/wizard/stages.mjs";

// What a failed stage shows under its ✘ line: the script's own FAIL and error
// lines, without colour codes, each once.
test("the lines that say what went wrong are picked, once each", () => {
  const output = [
    "PASS  Open AR",
    "\x1b[31mFAIL  Deposits (27)   delta=-510.36\x1b[0m",
    "Error: QBO HTTP 400",
    "Error: QBO HTTP 400",
    "PASS  Open AP",
  ].join("\n");
  assert.deepEqual(keyLines(output), ["FAIL  Deposits (27)   delta=-510.36", "Error: QBO HTTP 400"]);
});

test("at most four lines are shown", () => {
  const output = ["FAIL a", "FAIL b", "FAIL c", "FAIL d", "FAIL e"].join("\n");
  assert.deepEqual(keyLines(output), ["FAIL a", "FAIL b", "FAIL c", "FAIL d"]);
});

// A script that fails without saying FAIL still leaves its last words.
test("without a matching line, the last three lines are shown", () => {
  assert.deepEqual(keyLines("one\ntwo\n\nthree\nfour\n"), ["two", "three", "four"]);
});

test("a stage can ask for its own kind of line", () => {
  const reconcile = [
    "3 check(s) FAILED:",
    "  - [Amount fidelity] 27_Deposits amounts match: 0/1 match",
    "  - [Financial totals (QBO vs workbook)] Deposits (27): delta=-510.36",
  ].join("\n");
  assert.deepEqual(keyLines(reconcile, { pattern: /^- \[/ }), [
    "- [Amount fidelity] 27_Deposits amounts match: 0/1 match",
    "- [Financial totals (QBO vs workbook)] Deposits (27): delta=-510.36",
  ]);
});

test("progress written with carriage returns is split into lines", () => {
  assert.deepEqual(keyLines("chunk 1/2 ok\rchunk 2/2 FAILED: throttled\r"), ["chunk 2/2 FAILED: throttled"]);
});

test("a long line is clipped", () => {
  const [line] = keyLines(`FAIL ${"x".repeat(200)}`);
  assert.equal(line.length, 110);
  assert.ok(line.endsWith("…"));
});

test("load faults read as record and reason, with a count of the rest", () => {
  const faults = [
    { step: "bills", bId: "BILL-20013", fault: "Business Validation Error: account inactive" },
    { step: "bills", bId: null, fault: "chunk failed: timeout" },
    { step: "payments", bId: "PAY-50001", fault: "build error: No QBO id mapped" },
    { step: "payments", bId: "PAY-50002", fault: "build error: No QBO id mapped" },
  ];
  assert.deepEqual(faultLines(faults), [
    "BILL-20013: Business Validation Error: account inactive",
    "bills: chunk failed: timeout",
    "PAY-50001: build error: No QBO id mapped",
    "(1 more in nimbusstack/full-load/faults.json)",
  ]);
});

test("colour codes are removed", () => {
  assert.equal(stripAnsi("\x1b[1m\x1b[32m✔\x1b[0m done\x1b[2K"), "✔ done");
});

test("what the sandbox check found reads as one line", () => {
  const output = [
    "Existing-record check: NimbusStack_QBO_Starter.xlsx in company 913 (sandbox), ignoring the ID map",
    "  Invoice       13 looked up, 13 already in QBO: INV-10001 (id 1138), INV-10002 (id 1139)",
    "  Bill          12 looked up, 12 already in QBO: BILL-20206 (id 1164)",
    "  SalesReceipt  3 looked up, none in QBO",
    "  CreditMemo    1 looked up, 1 already in QBO: CM-30099 (id 1151)",
  ].join("\n");
  assert.equal(summarizeExisting(output), "found 13 invoices, 12 bills and 1 credit memo");
  assert.equal(summarizeExisting("  Estimate      1 looked up, 1 already in QBO: EST-40055 (id 1137)"), "found 1 estimate");
  assert.equal(summarizeExisting("nothing here"), undefined);
});
