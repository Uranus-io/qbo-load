import assert from "node:assert/strict";
import test from "node:test";
import { syncMatchedForeignVendors } from "../nimbusstack/full-load/sync-matched-vendors.mjs";

const FEATURES = { multiCurrency: true, homeCurrency: "USD", currencies: ["USD", "CAD", "EUR"] };
const MATCH_NOTE = "matched existing Vendor by exact name";
const ROW = {
  ExternalId: "VEND-1",
  DisplayName: "Jordan PLC",
  CompanyName: "Jordan PLC",
  CurrencyRef: "CAD",
  PrimaryEmailAddr: "ap@jordanplc.com",
  PrimaryPhone: "+1 416 555 0100",
  BillAddr_Line1: "100 King Street",
  BillAddr_City: "Toronto",
  BillAddr_State: "ON",
  BillAddr_PostalCode: "M5H 1J9",
  BillAddr_Country: "Canada",
  TermRef: "TERM-15",
  Vendor1099: "0",
  Active: "1",
  Notes: "Workbook vendor notes",
};
const manualVendor = (overrides = {}) => ({
  Id: "180",
  SyncToken: "7",
  DisplayName: ROW.DisplayName,
  Active: true,
  CurrencyRef: { value: "CAD" },
  Balance: 25,
  BillAddr: { Id: "91", Line1: "Old address" },
  ...overrides,
});
const map = () => ({
  "VEND-1": { qbo_id: "180", type: "Vendor", note: MATCH_NOTE },
  "TERM-15": { qbo_id: "15", type: "Term", note: "matched existing Term by exact name" },
});

// The query returns persisted state independently of the POST response. This
// catches the live QBO failure mode where a successful response drops data.
function fakeQb({ initial = manualVendor(), persist, postError, readbackError } = {}) {
  let saved = structuredClone(initial);
  const calls = { queries: [], posts: [] };
  return {
    calls,
    async query(sql) {
      calls.queries.push(sql);
      assert.match(sql, /from Vendor where Id = '180'/i);
      if (calls.posts.length && readbackError) throw readbackError;
      return { QueryResponse: { Vendor: saved ? [structuredClone(saved)] : [] } };
    },
    async post(resource, body) {
      calls.posts.push([resource, structuredClone(body)]);
      if (postError) throw postError;
      const returned = { ...saved, ...structuredClone(body), SyncToken: "8" };
      saved = persist ? persist(structuredClone(returned)) : returned;
      return { Vendor: returned };
    },
  };
}

test("a previously matched foreign vendor is enriched using its latest token and resolved term", async () => {
  const qb = fakeQb();
  const idMap = map();
  const originalMap = structuredClone(idMap);
  const result = await syncMatchedForeignVendors(qb, [ROW], idMap, FEATURES);

  assert.deepEqual(result, { updated: ["VEND-1"], unchanged: [], planned: [], failed: [] });
  assert.deepEqual(idMap, originalMap, "resumed mappings remain reusable and retain their provenance");
  assert.equal(qb.calls.queries.length, 2, "read current state, then verify persisted state");
  assert.equal(qb.calls.posts.length, 1);
  const [resource, body] = qb.calls.posts[0];
  assert.equal(resource, "vendor");
  assert.deepEqual(body, {
    Id: "180",
    SyncToken: "7",
    sparse: true,
    CompanyName: "Jordan PLC",
    PrimaryEmailAddr: { Address: "ap@jordanplc.com" },
    PrimaryPhone: { FreeFormNumber: "+1 416 555 0100" },
    BillAddr: {
      Id: "91",
      Line1: "100 King Street",
      City: "Toronto",
      CountrySubDivisionCode: "ON",
      PostalCode: "M5H 1J9",
      Country: "Canada",
    },
    TermRef: { value: "15" },
    Vendor1099: false,
    Notes: "Workbook vendor notes",
  });
  for (const forbidden of ["DisplayName", "CurrencyRef", "Active", "Balance", "OpenBalance", "BalanceWithJobs"]) {
    assert.equal(Object.hasOwn(body, forbidden), false, `${forbidden} must not be updated`);
  }
});

test("repeating enrichment reads current state without issuing another write", async () => {
  const qb = fakeQb();
  await syncMatchedForeignVendors(qb, [ROW], map(), FEATURES);
  const result = await syncMatchedForeignVendors(qb, [ROW], map(), FEATURES);
  assert.deepEqual(result, { updated: [], unchanged: ["VEND-1"], planned: [], failed: [] });
  assert.equal(qb.calls.posts.length, 1);
});

test("home-currency, newly created, unmatched, and non-vendor mappings are excluded", async () => {
  const rows = [
    { ...ROW, ExternalId: "HOME", CurrencyRef: "USD" },
    { ...ROW, ExternalId: "NEW" },
    { ...ROW, ExternalId: "UNMATCHED" },
    { ...ROW, ExternalId: "CUSTOMER" },
    { ...ROW, ExternalId: "NO-ID" },
  ];
  const matched = { qbo_id: "180", type: "Vendor", note: MATCH_NOTE };
  const idMap = {
    HOME: { ...matched },
    NEW: { ...matched, note: "created via full-load batch" },
    CUSTOMER: { ...matched, type: "Customer" },
    "NO-ID": { type: "Vendor", note: MATCH_NOTE },
  };
  const qb = fakeQb();
  assert.deepEqual(await syncMatchedForeignVendors(qb, rows, idMap, FEATURES), {
    updated: [], unchanged: [], planned: [], failed: [],
  });
  assert.deepEqual(qb.calls, { queries: [], posts: [] });
});

test("single-currency mode never reads or updates matched vendors", async () => {
  const qb = fakeQb();
  const result = await syncMatchedForeignVendors(qb, [ROW], map(), { ...FEATURES, multiCurrency: false });
  assert.deepEqual(result, { updated: [], unchanged: [], planned: [], failed: [] });
  assert.deepEqual(qb.calls, { queries: [], posts: [] });
});

for (const [reason, initial] of [
  ["missing vendor", null],
  ["different name", manualVendor({ DisplayName: "Someone Else" })],
  ["inactive vendor", manualVendor({ Active: false })],
  ["wrong currency", manualVendor({ CurrencyRef: { value: "USD" } })],
  ["missing currency", manualVendor({ CurrencyRef: undefined })],
  ["missing sync token", manualVendor({ SyncToken: undefined })],
]) {
  test(`a ${reason} is rejected before writing`, async () => {
    const qb = fakeQb({ initial });
    const result = await syncMatchedForeignVendors(qb, [ROW], map(), FEATURES);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].externalId, "VEND-1");
    assert.ok(result.failed[0].error);
    assert.deepEqual(result.updated, []);
    assert.equal(qb.calls.posts.length, 0);
  });
}

test("an unresolved workbook payment term prevents any update", async () => {
  const qb = fakeQb();
  const result = await syncMatchedForeignVendors(qb, [{ ...ROW, TermRef: "MISSING-TERM" }], map(), FEATURES);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].externalId, "VEND-1");
  assert.equal(qb.calls.posts.length, 0);
});

test("blank optional workbook details preserve manually entered values", async () => {
  const qb = fakeQb({ initial: manualVendor({ Notes: "Manual note", PrimaryPhone: { FreeFormNumber: "Existing phone" } }) });
  const row = { ...ROW, Notes: "", PrimaryPhone: "" };
  const result = await syncMatchedForeignVendors(qb, [row], map(), FEATURES);
  assert.deepEqual(result.updated, ["VEND-1"]);
  const body = qb.calls.posts[0][1];
  assert.equal(Object.hasOwn(body, "Notes"), false);
  assert.equal(Object.hasOwn(body, "PrimaryPhone"), false);
});

for (const [label, value] of [["blank", ""], ["missing", undefined], ["whitespace", " \t "]]) {
  test(`${label} workbook Vendor1099 preserves an existing true value`, async () => {
    const qb = fakeQb({
      initial: manualVendor({ Vendor1099: true }),
      persist: (vendor) => {
        assert.equal(vendor.Vendor1099, true);
        return vendor;
      },
    });
    const row = { ...ROW, Vendor1099: value };
    if (value === undefined) delete row.Vendor1099;
    const result = await syncMatchedForeignVendors(qb, [row], map(), FEATURES);
    assert.deepEqual(result.updated, ["VEND-1"]);
    assert.equal(Object.hasOwn(qb.calls.posts[0][1], "Vendor1099"), false);
  });
}

test("partial workbook addresses retain existing address identity and unspecified lines", async () => {
  const qb = fakeQb({ initial: manualVendor({
    BillAddr: { Id: "91", Line1: "Old address", Line2: "Suite 200", PostalCode: "Manual postal code" },
  }) });
  const result = await syncMatchedForeignVendors(qb, [{ ...ROW, BillAddr_PostalCode: "" }], map(), FEATURES);
  assert.deepEqual(result.updated, ["VEND-1"]);
  assert.deepEqual(qb.calls.posts[0][1].BillAddr, {
    Id: "91",
    Line1: "100 King Street",
    Line2: "Suite 200",
    City: "Toronto",
    CountrySubDivisionCode: "ON",
    PostalCode: "Manual postal code",
    Country: "Canada",
  });
});

test("builder normalization and warnings also apply to vendor enrichment", async () => {
  const qb = fakeQb();
  const warnings = [];
  const result = await syncMatchedForeignVendors(qb, [{
    ...ROW,
    PrimaryEmailAddr: "ap@jordanplc.com;extra@jordanplc.com",
    PrimaryPhone: "12345678901234567890123456789012345",
  }], map(), FEATURES, { ctx: { features: FEATURES, warn: (warning) => warnings.push(warning) } });
  assert.deepEqual(result.updated, ["VEND-1"]);
  const body = qb.calls.posts[0][1];
  assert.deepEqual(body.PrimaryEmailAddr, { Address: "ap@jordanplc.com" });
  assert.deepEqual(body.PrimaryPhone, { FreeFormNumber: "123456789012345678901234567890" });
  assert.ok(warnings.some((warning) => warning.code === "email-extras-dropped"));
  assert.ok(warnings.some((warning) => warning.code === "phone-truncated"));
});

for (const [reason, persist] of [
  ["a dropped email", (vendor) => { delete vendor.PrimaryEmailAddr; return vendor; }],
  ["a changed currency", (vendor) => ({ ...vendor, CurrencyRef: { value: "USD" } })],
  ["a missing record", () => null],
]) {
  test(`a successful POST echo cannot hide ${reason} in persisted state`, async () => {
    const qb = fakeQb({ persist });
    const result = await syncMatchedForeignVendors(qb, [ROW], map(), FEATURES);
    assert.equal(qb.calls.posts.length, 1);
    assert.equal(qb.calls.queries.length, 2);
    assert.deepEqual(result.updated, []);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].externalId, "VEND-1");
    assert.ok(result.failed[0].error);
  });
}

for (const failure of ["postError", "readbackError"]) {
  test(`${failure} is reported as a failed sync`, async () => {
    const qb = fakeQb({ [failure]: new Error("QBO unavailable") });
    const result = await syncMatchedForeignVendors(qb, [ROW], map(), FEATURES);
    assert.deepEqual(result.updated, []);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].externalId, "VEND-1");
    assert.match(String(result.failed[0].error), /QBO unavailable/);
  });
}

test("dry-run validates and plans enrichment without reading or writing QBO", async () => {
  const qb = fakeQb();
  const idMap = map();
  const originalMap = structuredClone(idMap);
  const result = await syncMatchedForeignVendors(qb, [ROW], idMap, FEATURES, { dryRun: true });
  assert.deepEqual(result, { updated: [], unchanged: [], planned: ["VEND-1"], failed: [] });
  assert.deepEqual(qb.calls, { queries: [], posts: [] });
  assert.deepEqual(idMap, originalMap);
});

test("dry-run reports unresolved terms without network calls", async () => {
  const qb = fakeQb();
  const result = await syncMatchedForeignVendors(qb, [{ ...ROW, TermRef: "MISSING-TERM" }], map(), FEATURES, { dryRun: true });
  assert.deepEqual(result.planned, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].externalId, "VEND-1");
  assert.deepEqual(qb.calls, { queries: [], posts: [] });
});

test("an injected POST wrapper performs the write", async () => {
  const qb = fakeQb();
  const wrapped = [];
  const result = await syncMatchedForeignVendors(qb, [ROW], map(), FEATURES, {
    post: async (resource, body) => {
      wrapped.push(resource);
      return qb.post(resource, body);
    },
  });
  assert.deepEqual(wrapped, ["vendor"]);
  assert.deepEqual(result.updated, ["VEND-1"]);
});
