// Is there a working connection to a QuickBooks company, and which one?
//
// Read-only: one token refresh, one CompanyInfo read, one Preferences read.
// It never prompts. `npm run status` runs it inside the guided wizard, which
// offers to connect when this reports there is no connection.
//
// Usage:
//   node nimbusstack/qbo-status.mjs          a report for people
//   node nimbusstack/qbo-status.mjs --json   one JSON object (what the wizard reads)
//
// Exits 0 when connected and 1 when not.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "./env.mjs";
import { createQboClient } from "./qbo-client.mjs";
import { describeCapabilities, readPreferences } from "./full-load/preferences.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "..", ".env");

// The client reads the shell's environment ahead of .env, so this does too.
function currentEnv() {
  const fromShell = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("QUICKBOOKS_")));
  return { ...readEnvFile(ENV_PATH), ...fromShell };
}

const isPlaceholder = (value) => !value || /^your_/i.test(value);

// What has to exist before a connection can even be tried.
export function missingSettings(env) {
  const missing = [];
  if (isPlaceholder(env.QUICKBOOKS_CLIENT_ID) || isPlaceholder(env.QUICKBOOKS_CLIENT_SECRET)) missing.push("app");
  if (!env.QUICKBOOKS_REFRESH_TOKEN || !env.QUICKBOOKS_REALM_ID) missing.push("connection");
  return missing;
}

// Why an attempt failed, said in terms of what to do about it. The token
// endpoint answers with an OAuth error code; the API with an HTTP status.
export function diagnose(error) {
  const oauthError = error?.responseBody?.error;
  if (oauthError === "invalid_grant") {
    return { reason: "expired", detail: "the saved connection has expired or was revoked; connect again" };
  }
  if (oauthError === "invalid_client") {
    return {
      reason: "app",
      detail: "Intuit rejected the app's Client ID or Secret; check them against the app's Development keys",
    };
  }
  if (error?.statusCode === 401) {
    return { reason: "unauthorized", detail: "QuickBooks refused the saved token for this company; connect again" };
  }
  if (error?.statusCode === 403) {
    return { reason: "forbidden", detail: "QuickBooks denied access to this company (HTTP 403); connect again or pick another" };
  }
  if (!error?.statusCode && (error?.cause?.code || NETWORK_FAILURE.test(error?.message || ""))) {
    return { reason: "network", detail: `QuickBooks could not be reached (${error.cause?.code || error.message})` };
  }
  return { reason: "error", detail: error?.message || String(error) };
}

// What fetch() says when the request never got an answer at all.
const NETWORK_FAILURE = /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i;

export async function checkConnection({ env = currentEnv(), client } = {}) {
  const missing = missingSettings(env);
  if (missing.includes("app")) {
    return { ok: false, reason: "not-configured", detail: "no Intuit app settings (Client ID and Secret) in .env yet" };
  }
  if (missing.includes("connection")) {
    return { ok: false, reason: "not-connected", detail: "no QuickBooks company is connected yet" };
  }
  const where = { realmId: env.QUICKBOOKS_REALM_ID, environment: env.QUICKBOOKS_ENVIRONMENT || "sandbox" };
  try {
    const qb = client ?? createQboClient();
    const info = (await qb.get(`companyinfo/${encodeURIComponent(where.realmId)}`))?.CompanyInfo || {};
    const { syncToken, ...capabilities } = describeCapabilities(await readPreferences(qb));
    return {
      ok: true,
      ...where,
      companyName: info.CompanyName || info.LegalName || "(unnamed company)",
      country: info.Country || "",
      capabilities,
    };
  } catch (error) {
    return { ok: false, ...where, ...diagnose(error) };
  }
}

const onOff = (flag) => (flag ? "on" : "off");

export function formatStatus(status) {
  if (!status.ok) {
    return `Not connected: ${status.detail}.` + (status.realmId ? `\n  Saved company: realm ${status.realmId} (${status.environment})` : "");
  }
  const caps = status.capabilities || {};
  const lines = [
    `Connected to "${status.companyName}"`,
    `  Realm        ${status.realmId}`,
    `  Environment  ${status.environment}${status.country ? `, ${status.country}` : ""}`,
    `  Currency     home ${caps.homeCurrency || "not stated"}; multicurrency ${onOff(caps.multiCurrency)}`,
    `  Tracking     class per line ${onOff(caps.classPerLine)}; locations ${onOff(caps.trackDepartments)}; ` +
      `inventory quantity ${onOff(caps.trackInventory)}`,
  ];
  if (status.environment === "production") lines.push("  This is a PRODUCTION company. BulkFlow is meant for sandboxes.");
  return lines.join("\n");
}

async function main() {
  const status = await checkConnection();
  console.log(process.argv.includes("--json") ? JSON.stringify(status) : formatStatus(status));
  process.exitCode = status.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
