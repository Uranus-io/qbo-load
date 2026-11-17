import assert from "node:assert/strict";
import test from "node:test";
import {
  datasetNeedsInventory,
  describeCapabilities,
  enableTracking,
  missingRequirements,
} from "../nimbusstack/full-load/preferences.mjs";

const prefsWith = (accounting) => ({ SyncToken: "3", AccountingInfoPrefs: accounting });

test("a fresh company with tracking off reports both requirements unmet", () => {
  const caps = describeCapabilities(prefsWith({}));
  assert.equal(caps.classTracking, false);
  assert.equal(caps.classPerLine, false);
  assert.equal(caps.trackDepartments, false);
  assert.deepEqual(missingRequirements(caps).map((item) => item.key), ["classPerLine", "trackDepartments"]);
});

// The precise condition that silently dropped bill/expense/JE classes: the
// company tracks classes, but only one per transaction, and those entities
// have no header ClassRef in the QBO API.
test("per-transaction-only class tracking still fails the per-line requirement", () => {
  const caps = describeCapabilities(prefsWith({ ClassTrackingPerTxn: true, TrackDepartments: true }));
  assert.equal(caps.classTracking, true);
  assert.equal(caps.classPerLine, false);
  assert.deepEqual(missingRequirements(caps).map((item) => item.key), ["classPerLine"]);
});

test("a fully configured company has no unmet requirements", () => {
  const caps = describeCapabilities(
    prefsWith({ ClassTrackingPerTxnLine: true, TrackDepartments: true, DepartmentTerminology: "Location" })
  );
  assert.deepEqual(missingRequirements(caps), []);
  assert.equal(caps.departmentTerminology, "Location");
});

test("missing requirements explain the impact and where to fix it", () => {
  const unmet = missingRequirements(describeCapabilities(prefsWith({})));
  for (const item of unmet) {
    assert.match(item.impact, /silently discard|discarded/);
    assert.match(item.uiPath, /Account and settings/);
  }
});

// A full echo of the Preferences entity is rejected with "Request has
// invalid or unsupported property" (code 2010), so the first attempt must
// carry ONLY the two flags being changed.
test("the first update attempt is a minimal sparse payload", async () => {
  const posted = [];
  const qb = {
    async post(resource, body) {
      posted.push({ resource, body });
      return { Preferences: body };
    },
    async query() {
      return { QueryResponse: { Preferences: [prefsWith({ ClassTrackingPerTxnLine: true, TrackDepartments: true })] } };
    },
  };
  const caps = await enableTracking(qb, { Id: "1", SyncToken: "3", AccountingInfoPrefs: { ClassTrackingPerTxn: false }, domain: "QBO", MetaData: {} });

  assert.equal(posted.length, 1);
  assert.equal(posted[0].resource, "preferences");
  assert.deepEqual(Object.keys(posted[0].body).sort(), ["AccountingInfoPrefs", "Id", "SyncToken", "sparse"]);
  assert.equal(posted[0].body.AccountingInfoPrefs.ClassTrackingPerTxnLine, true);
  assert.equal(posted[0].body.AccountingInfoPrefs.TrackDepartments, true);
  assert.deepEqual(missingRequirements(caps), []);
});

test("a rejected sparse update falls back to a full update without echo-only fields", async () => {
  const posted = [];
  const qb = {
    async post(resource, body) {
      posted.push(body);
      if (body.sparse) throw new Error("QBO HTTP 400: Request has invalid or unsupported property");
      return { Preferences: body };
    },
    async query() {
      return { QueryResponse: { Preferences: [prefsWith({ ClassTrackingPerTxnLine: true, TrackDepartments: true })] } };
    },
  };
  await enableTracking(qb, {
    Id: "1", SyncToken: "3", domain: "QBO", sparse: false, MetaData: { CreateTime: "x" }, time: "y",
    AccountingInfoPrefs: { ClassTrackingPerTxn: false }, TaxPrefs: { UsingSalesTax: true },
  });

  assert.equal(posted.length, 2);
  const full = posted[1];
  for (const key of ["domain", "MetaData", "time", "sparse"]) {
    assert.ok(!(key in full), `${key} must not be echoed back`);
  }
  assert.equal(full.AccountingInfoPrefs.TrackDepartments, true);
  assert.deepEqual(full.TaxPrefs, { UsingSalesTax: true }, "unrelated preferences are preserved");
});

// A 200 does not prove the flags stuck — the same silent no-op the loader
// exists to catch. Verification is a fresh read, not the response body.
test("an update QBO accepts but does not apply is treated as a failure", async () => {
  const qb = {
    async post(_resource, body) { return { Preferences: body }; },
    async query() { return { QueryResponse: { Preferences: [prefsWith({})] } }; },
  };
  await assert.rejects(() => enableTracking(qb, prefsWith({})), /refused the preferences update/);
});

test("when the API refuses outright the error carries UI instructions", async () => {
  const qb = {
    async post() { throw new Error("QBO HTTP 400: Request has invalid or unsupported property"); },
    async query() { return { QueryResponse: { Preferences: [prefsWith({})] } }; },
  };
  const error = await enableTracking(qb, prefsWith({})).catch((e) => e);
  assert.equal(error.name, "PreferencesNotWritableError");
  assert.match(error.uiInstructions, /Account and settings > Advanced > Categories/);
  assert.match(error.message, /Track locations/);
});

// ── Inventory tracking ────────────────────────────────────────────────────
// ProductAndServicesPrefs.QuantityOnHand is the "Track quantity on hand"
// switch. Unlike class and location, QBO fails LOUDLY when it is off — it
// rejects the Inventory item — but the blast radius is the same, because
// every invoice line referencing a rejected item then fails to build.
// It is only a requirement for a workbook that has Inventory rows.

const prefsWithInventory = (quantityOnHand) => ({
  SyncToken: "3",
  AccountingInfoPrefs: { ClassTrackingPerTxnLine: true, TrackDepartments: true },
  ProductAndServicesPrefs: { QuantityOnHand: quantityOnHand },
});

test("inventory tracking is read from ProductAndServicesPrefs.QuantityOnHand", () => {
  assert.equal(describeCapabilities(prefsWithInventory(true)).trackInventory, true);
  assert.equal(describeCapabilities(prefsWithInventory(false)).trackInventory, false);
  // A company that has never had the section touched omits it entirely.
  assert.equal(describeCapabilities(prefsWith({})).trackInventory, false);
});

test("datasetNeedsInventory keys off the item rows, not the columns", () => {
  assert.equal(datasetNeedsInventory([{ Type: "Service" }, { Type: "Service" }]), false);
  assert.equal(datasetNeedsInventory([{ Type: "Service" }, { Type: "Inventory" }]), true);
  assert.equal(datasetNeedsInventory([{ Type: " Inventory " }]), true, "whitespace is not a different type");
  assert.equal(datasetNeedsInventory([]), false);
  assert.equal(datasetNeedsInventory(undefined), false);
});

// A service-only workbook has no reason to demand the setting, and demanding
// it would refuse loads that would have succeeded.
test("inventory tracking is only required when the dataset has inventory items", () => {
  const caps = describeCapabilities(prefsWithInventory(false));
  assert.deepEqual(missingRequirements(caps), []);
  assert.deepEqual(missingRequirements(caps, { needsInventory: false }), []);
  assert.deepEqual(
    missingRequirements(caps, { needsInventory: true }).map((item) => item.key),
    ["trackInventory"]
  );
});

test("a company that tracks quantity satisfies an inventory dataset", () => {
  const caps = describeCapabilities(prefsWithInventory(true));
  assert.deepEqual(missingRequirements(caps, { needsInventory: true }), []);
});

test("the unmet inventory requirement explains the cascade and where to fix it", () => {
  const [unmet] = missingRequirements(describeCapabilities(prefsWithInventory(false)), { needsInventory: true });
  assert.equal(unmet.field, "ProductAndServicesPrefs.QuantityOnHand");
  assert.match(unmet.impact, /rejected by QBO/);
  assert.match(unmet.impact, /invoice line/);
  assert.match(unmet.uiPath, /Products and services/);
});

// QBO will not track quantity on hand without the quantity column, so an
// update carrying only QuantityOnHand reads back as accepted-but-unapplied.
test("enabling inventory sends the quantity column with it", async () => {
  const posted = [];
  const qb = {
    async post(_resource, body) {
      posted.push(body);
      return { Preferences: body };
    },
    async query() {
      return { QueryResponse: { Preferences: [prefsWithInventory(true)] } };
    },
  };
  await enableTracking(qb, { Id: "1", SyncToken: "3", AccountingInfoPrefs: {} }, { needsInventory: true });

  assert.equal(posted.length, 1);
  assert.equal(posted[0].ProductAndServicesPrefs.QuantityOnHand, true);
  assert.equal(posted[0].ProductAndServicesPrefs.QuantityWithPriceAndRate, true);
});

test("a non-inventory dataset does not touch the products and services prefs", async () => {
  const posted = [];
  const qb = {
    async post(_resource, body) {
      posted.push(body);
      return { Preferences: body };
    },
    async query() {
      return { QueryResponse: { Preferences: [prefsWith({ ClassTrackingPerTxnLine: true, TrackDepartments: true })] } };
    },
  };
  await enableTracking(qb, { Id: "1", SyncToken: "3", AccountingInfoPrefs: {} });

  assert.equal(posted.length, 1);
  assert.ok(!("ProductAndServicesPrefs" in posted[0]));
});
