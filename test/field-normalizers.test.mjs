import assert from "node:assert/strict";
import test from "node:test";
import { isValidEmailAddress, normalizeEmail, normalizePhone, normalizeRefNumber } from "../nimbusstack/full-load/field-normalizers.mjs";

test("a single clean address is sent unchanged", () => {
  const result = normalizeEmail("kevin.ramirez@smithroth.com");
  assert.equal(result.address, "kevin.ramirez@smithroth.com");
  assert.deepEqual(result.extras, []);
  assert.deepEqual(result.invalid, []);
});

// The regression this fixes: these cells previously failed one whole-string
// regex, so the record loaded with NO email and QBO reported no error.
test("semicolon-separated addresses keep the first instead of dropping all", () => {
  const result = normalizeEmail("kevin.ramirez@smithroth.com;billing@smithroth.com");
  assert.equal(result.address, "kevin.ramirez@smithroth.com");
  assert.deepEqual(result.extras, ["billing@smithroth.com"]);
});

test("comma-separated and mixed separators are split the same way", () => {
  const result = normalizeEmail("rachael@watsonstewart.com, finance@watsonstewart.com; ap@watsonstewart.com");
  assert.equal(result.address, "rachael@watsonstewart.com");
  assert.deepEqual(result.extras, ["finance@watsonstewart.com", "ap@watsonstewart.com"]);
});

test("trailing separators do not produce empty fragments", () => {
  const result = normalizeEmail("solo@example.com;  ");
  assert.equal(result.address, "solo@example.com");
  assert.deepEqual(result.extras, []);
  assert.deepEqual(result.invalid, []);
});

test("a genuinely malformed address yields no value and is reported", () => {
  const result = normalizeEmail("ap@@jimenezgroup..com");
  assert.equal(result.address, undefined);
  assert.deepEqual(result.invalid, ["ap@@jimenezgroup..com"]);
});

test("a valid address survives alongside an unparseable fragment", () => {
  const result = normalizeEmail("not-an-email, real@example.com");
  assert.equal(result.address, "real@example.com");
  assert.deepEqual(result.invalid, ["not-an-email"]);
});

test("empty and blank cells produce no address and no noise", () => {
  for (const value of ["", "   ", null, undefined]) {
    const result = normalizeEmail(value);
    assert.equal(result.address, undefined);
    assert.deepEqual(result.invalid, []);
  }
});

test("addresses over QBO's 100-character limit are rejected", () => {
  const long = `${"a".repeat(95)}@example.com`;
  assert.equal(isValidEmailAddress(long), false);
  assert.equal(normalizeEmail(long).address, undefined);
});

test("phones are truncated to 30 characters and flagged", () => {
  const short = normalizePhone("+1 (555) 010-2030");
  assert.equal(short.number, "+1 (555) 010-2030");
  assert.equal(short.truncated, false);

  const long = normalizePhone("+1 (555) 010-2030 ext. 12345 / alt 555-0000");
  assert.equal(long.number.length, 30);
  assert.equal(long.truncated, true);
  assert.equal(long.original.length > 30, true);
});

// Half of 15_Payments stores its reference through a float, and a load that
// sent it verbatim left 1,954 payments reading "Reference no. 562556.0".
test("a reference number carrying a float's .0 loses it, and says so", () => {
  assert.deepEqual(normalizeRefNumber("562556.0"), { value: "562556", changed: true, original: "562556.0" });
  assert.deepEqual(normalizeRefNumber("562556"), { value: "562556", changed: false, original: "562556" });
});

test("anything that is not the float artifact is left alone", () => {
  assert.equal(normalizeRefNumber("12.50").value, "12.50");
  assert.equal(normalizeRefNumber("CHK-10.0").value, "CHK-10.0");
  assert.equal(normalizeRefNumber("").value, undefined);
  assert.equal(normalizeRefNumber(undefined).changed, false);
});
