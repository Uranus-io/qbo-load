// Field normalizers for values that QBO will not take verbatim.
//
// The rule these follow: never hand QBO a value it will silently discard, and
// never silently discard a source value ourselves. Anything dropped or
// altered here is reported back to the caller so it lands in the load's
// data-quality report instead of vanishing between the workbook and QBO.

// QBO's EmailAddress.Address is a SINGLE address capped at 100 characters.
// The workbook seeds 145 customers whose PrimaryEmailAddr holds several
// addresses ("a@x.com;billing@x.com", "a@x.com, ap@x.com; finance@x.com").
// The previous single-regex test rejected the whole cell, so those 145
// customers loaded with NO email at all and QBO reported no error — the
// field was simply absent from the payload. Split the cell, keep the first
// address that QBO will actually accept, and report the remainder.
const ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 100;

export function isValidEmailAddress(candidate) {
  const value = String(candidate ?? "").trim();
  if (!value || value.length > MAX_EMAIL_LENGTH) return false;
  // Consecutive dots and repeated @ are what the workbook's seeded malformed
  // vendor address ("ap@@jimenezgroup..com") exercises; QBO rejects both.
  if (value.includes("..")) return false;
  if ((value.match(/@/g) || []).length !== 1) return false;
  return ADDRESS_RE.test(value);
}

// Returns { address, extras, invalid } where `address` is the value to send
// (undefined when nothing usable survives), `extras` are additional valid
// addresses QBO's single-value field cannot carry, and `invalid` are pieces
// that are not addresses at all.
export function normalizeEmail(raw) {
  const source = String(raw ?? "").trim();
  if (!source) return { address: undefined, extras: [], invalid: [] };

  // Separators seen in the data: semicolon, comma, and stray whitespace,
  // including trailing separators that produce empty fragments.
  const parts = source.split(/[;,\s]+/).map((part) => part.trim()).filter(Boolean);

  const valid = [];
  const invalid = [];
  for (const part of parts) {
    if (isValidEmailAddress(part)) valid.push(part);
    else invalid.push(part);
  }

  return { address: valid[0], extras: valid.slice(1), invalid };
}

// A reference number the workbook generator wrote through a float.
//
// 15_Payments.PaymentRefNum is a text cell, but about half its values read
// "562556.0": the column held blanks, so the generator stored it as floats and
// then stringified them. A live load sent that text verbatim and 1,954
// payments show "Reference no. 562556.0" in QBO. A trailing ".0" on an
// otherwise all-digit value is that artifact and nothing else — a genuine
// reference is never a decimal — so it is removed. `changed` says whether it
// was; nothing is lost, so the loader does not report it as a warning.
const FLOAT_ARTIFACT_RE = /^(\d+)\.0+$/;

export function normalizeRefNumber(raw) {
  const original = String(raw ?? "").trim();
  const artifact = FLOAT_ARTIFACT_RE.exec(original);
  return artifact
    ? { value: artifact[1], changed: true, original }
    : { value: original || undefined, changed: false, original };
}

// QBO caps TelephoneNumber.FreeFormNumber at 30 characters. The workbook
// seeds junk/overlong numbers on purpose; keep the record loadable by
// sending a bounded value and reporting that it was truncated.
const MAX_PHONE_LENGTH = 30;

export function normalizePhone(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { number: undefined, truncated: false, original: value };
  if (value.length <= MAX_PHONE_LENGTH) return { number: value, truncated: false, original: value };
  return { number: value.slice(0, MAX_PHONE_LENGTH), truncated: true, original: value };
}
