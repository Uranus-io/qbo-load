import assert from "node:assert/strict";
import test from "node:test";
import { checkConnection, diagnose, formatStatus, missingSettings } from "../nimbusstack/qbo-status.mjs";

const CONNECTED = {
  QUICKBOOKS_CLIENT_ID: "id",
  QUICKBOOKS_CLIENT_SECRET: "secret",
  QUICKBOOKS_REFRESH_TOKEN: "refresh",
  QUICKBOOKS_REALM_ID: "123",
  QUICKBOOKS_ENVIRONMENT: "sandbox",
};

function fakeClient({ fail } = {}) {
  const calls = [];
  return {
    calls,
    async get(resource) {
      calls.push(resource);
      if (fail) throw fail;
      return { CompanyInfo: { CompanyName: "Sandbox Company_US_2", Country: "US" } };
    },
    async query(q) {
      calls.push(q);
      return {
        QueryResponse: {
          Preferences: [{
            AccountingInfoPrefs: { ClassTrackingPerTxnLine: true, TrackDepartments: false },
            CurrencyPrefs: { MultiCurrencyEnabled: false, HomeCurrency: { value: "USD" } },
            ProductAndServicesPrefs: { QuantityOnHand: false },
            SyncToken: "4",
          }],
        },
      };
    },
  };
}

const httpError = (statusCode, responseBody) =>
  Object.assign(new Error(`QBO HTTP ${statusCode}: ${JSON.stringify(responseBody)}`), { statusCode, responseBody });

test("app settings and a connection are missing separately", () => {
  assert.deepEqual(missingSettings(CONNECTED), []);
  assert.deepEqual(missingSettings({ ...CONNECTED, QUICKBOOKS_CLIENT_ID: "your_client_id" }), ["app"]);
  assert.deepEqual(missingSettings({ ...CONNECTED, QUICKBOOKS_REFRESH_TOKEN: "" }), ["connection"]);
  assert.deepEqual(missingSettings({}), ["app", "connection"]);
});

test("a working connection reports the company and its settings", async () => {
  const client = fakeClient();
  const status = await checkConnection({ env: CONNECTED, client });
  assert.equal(status.ok, true);
  assert.equal(status.companyName, "Sandbox Company_US_2");
  assert.equal(status.realmId, "123");
  assert.equal(status.environment, "sandbox");
  assert.equal(status.capabilities.classPerLine, true);
  assert.equal(status.capabilities.trackDepartments, false);
  assert.equal(status.capabilities.homeCurrency, "USD");
  assert.equal("syncToken" in status.capabilities, false);
  assert.equal(client.calls[0], "companyinfo/123");
});

test("nothing is called when there is nothing to connect with", async () => {
  const client = fakeClient();
  assert.equal((await checkConnection({ env: { ...CONNECTED, QUICKBOOKS_REALM_ID: "" }, client })).reason, "not-connected");
  assert.equal((await checkConnection({ env: {}, client })).reason, "not-configured");
  assert.deepEqual(client.calls, []);
});

test("an expired or revoked refresh token says to connect again", async () => {
  const status = await checkConnection({ env: CONNECTED, client: fakeClient({ fail: httpError(400, { error: "invalid_grant" }) }) });
  assert.equal(status.ok, false);
  assert.equal(status.reason, "expired");
  assert.equal(status.realmId, "123");
});

test("each failure is diagnosed as what to do about it", () => {
  assert.equal(diagnose(httpError(401, { error: "invalid_client" })).reason, "app");
  assert.equal(diagnose(httpError(401, { Fault: {} })).reason, "unauthorized");
  assert.equal(diagnose(httpError(403, { Fault: {} })).reason, "forbidden");
  assert.equal(diagnose(httpError(500, {})).reason, "error");
  const offline = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  assert.deepEqual(diagnose(offline), { reason: "network", detail: "QuickBooks could not be reached (ENOTFOUND)" });
  assert.equal(diagnose(new Error('QUICKBOOKS_ENVIRONMENT must be "sandbox" or "production"')).reason, "error");
});

test("the report names the company, or says what is wrong", async () => {
  const connected = formatStatus(await checkConnection({ env: CONNECTED, client: fakeClient() }));
  assert.match(connected, /^Connected to "Sandbox Company_US_2"/);
  assert.match(connected, /class per line on; locations off; inventory quantity off/);
  const expired = formatStatus({ ok: false, reason: "expired", detail: "the saved connection has expired or was revoked; connect again", realmId: "123", environment: "sandbox" });
  assert.match(expired, /^Not connected: the saved connection has expired/);
  assert.match(expired, /realm 123/);
});
