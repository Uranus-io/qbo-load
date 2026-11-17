import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile, writeEnvValuesAtomic } from "./env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const ENV_PATH = path.join(REPO_ROOT, ".env");
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";

function loadConfig() {
  const fileEnv = readEnvFile(ENV_PATH);
  const value = (key, fallback = "") => process.env[key] || fileEnv[key] || fallback;
  const config = {
    clientId: value("QUICKBOOKS_CLIENT_ID"),
    clientSecret: value("QUICKBOOKS_CLIENT_SECRET"),
    refreshToken: value("QUICKBOOKS_REFRESH_TOKEN"),
    realmId: value("QUICKBOOKS_REALM_ID"),
    environment: value("QUICKBOOKS_ENVIRONMENT", "sandbox"),
    minorVersion: value("QUICKBOOKS_MINOR_VERSION", "75"),
  };
  const missing = Object.entries(config)
    .filter(([key, val]) => ["clientId", "clientSecret", "refreshToken", "realmId"].includes(key) && !val)
    .map(([key]) => key);
  if (missing.length) {
    throw new Error(`Missing QBO configuration (${missing.join(", ")}). Copy .env.example to .env and run npm run auth.`);
  }
  if (!/^(sandbox|production)$/.test(config.environment)) {
    throw new Error('QUICKBOOKS_ENVIRONMENT must be "sandbox" or "production"');
  }
  return config;
}

async function decodeResponse(response) {
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    const error = new Error(`QBO HTTP ${response.status}: ${JSON.stringify(body)}`);
    error.statusCode = response.status;
    error.responseBody = body;
    throw error;
  }
  return body;
}

// One entity has to be posted as XML.
//
// QBO's creditcardpayment endpoint rejects every JSON request BODY it is
// given. A bare {} gets past the parser and answers with its three missing
// required fields, but a body carrying any property at all comes back as
// code 2010, "failed to parse json object" — including a single documented
// property, and including the exact object QBO itself returns when the same
// record is read back. Verified live against the sandbox: minor versions
// 55 through 75, bodies wrapped in CreditCardPayment and in
// CreditCardPaymentTxn and unwrapped, refs with and without their name,
// with and without a charset on the Content-Type. The identical record
// posted as XML is accepted, and a GET of it answers in JSON perfectly
// well, so this is the endpoint's JSON deserializer and not the payload.
//
// Everything else on the API takes JSON and goes through post()/batch().
const XML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const escapeXml = (text) => String(text).replace(/[&<>"']/g, (c) => XML_ESCAPES[c]);

// Covers what the builders produce: primitives, {value, name} references,
// nested objects and arrays. A reference is not an element with a `value`
// child — its TEXT is the id and `name` is an attribute, which is the one
// place the XML shape differs from the JSON shape.
function xmlElement(name, value) {
  if (value === undefined || value === null || value === "") return "";
  if (Array.isArray(value)) return value.map((item) => xmlElement(name, item)).join("");
  if (typeof value === "object") {
    if ("value" in value) {
      const attr = value.name ? ` name="${escapeXml(value.name)}"` : "";
      return `<${name}${attr}>${escapeXml(value.value)}</${name}>`;
    }
    return `<${name}>${Object.entries(value).map(([k, v]) => xmlElement(k, v)).join("")}</${name}>`;
  }
  return `<${name}>${escapeXml(value)}</${name}>`;
}

export function entityToXml(entityName, body) {
  const inner = Object.entries(body).map(([key, value]) => xmlElement(key, value)).join("");
  return `<${entityName} xmlns="http://schema.intuit.com/finance/v3">${inner}</${entityName}>`;
}

// A create answers with one entity element under IntuitResponse, and the
// only things any caller here needs off it are the id and the sync token.
// That is a narrow enough shape to read with a regex; anything richer
// should read the record back as JSON rather than grow this.
export function parseXmlCreate(text) {
  const root = /<IntuitResponse[^>]*>\s*<([A-Za-z]+)[\s>]/.exec(text);
  const id = /<Id>([^<]+)<\/Id>/.exec(text);
  if (!root || !id) return {};
  const syncToken = /<SyncToken>([^<]+)<\/SyncToken>/.exec(text);
  return { [root[1]]: { Id: id[1], SyncToken: syncToken?.[1] } };
}

export function createQboClient() {
  const config = loadConfig();
  let accessToken;
  let accessTokenExpiresAt = 0;
  let refreshInFlight;

  async function refreshAccessToken() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64");
      const response = await fetch(TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: config.refreshToken }),
      });
      const token = await decodeResponse(response);
      if (!token.access_token) throw new Error("Intuit token response did not include access_token");
      accessToken = token.access_token;
      accessTokenExpiresAt = Date.now() + Number(token.expires_in || 3600) * 1000;
      if (token.refresh_token && token.refresh_token !== config.refreshToken) {
        config.refreshToken = token.refresh_token;
        writeEnvValuesAtomic(ENV_PATH, { QUICKBOOKS_REFRESH_TOKEN: token.refresh_token });
        console.error("[qbo] Rotated refresh token saved to .env");
      }
      return accessToken;
    })().finally(() => {
      refreshInFlight = undefined;
    });
    return refreshInFlight;
  }

  async function getAccessToken() {
    if (!accessToken || Date.now() >= accessTokenExpiresAt - 5 * 60_000) await refreshAccessToken();
    return accessToken;
  }

  function companyUrl(resource) {
    const host = config.environment === "sandbox"
      ? "https://sandbox-quickbooks.api.intuit.com"
      : "https://quickbooks.api.intuit.com";
    return `${host}/v3/company/${encodeURIComponent(config.realmId)}/${resource}`;
  }

  async function send(resource, options = {}) {
    const token = await getAccessToken();
    const separator = resource.includes("?") ? "&" : "?";
    return fetch(`${companyUrl(resource)}${separator}minorversion=${encodeURIComponent(config.minorVersion)}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    });
  }

  async function request(resource, options = {}) {
    return decodeResponse(await send(resource, options));
  }

  // The XML twin of request(), for the one endpoint that will not take a
  // JSON body — see entityToXml. The failure it throws is shaped like the
  // JSON one so callers, retries and the fault log cannot tell them apart.
  async function requestXml(resource, xmlBody) {
    const response = await send(resource, {
      method: "POST",
      body: xmlBody,
      headers: { Accept: "application/xml", "Content-Type": "application/xml" },
    });
    const text = await response.text();
    if (!response.ok) {
      const error = new Error(`QBO HTTP ${response.status}: ${text}`);
      error.statusCode = response.status;
      error.responseBody = { raw: text };
      throw error;
    }
    return text;
  }

  // QBO's idempotency key. A write re-sent under the same requestid is not
  // processed again: QBO answers with the first attempt's result, and does so
  // even when the resend arrives while the first is still being processed —
  // both verified live against the Batch API. See withRequestId.
  function withRequestIdParam(resource, requestId) {
    if (!requestId) return resource;
    const separator = resource.includes("?") ? "&" : "?";
    return `${resource}${separator}requestid=${encodeURIComponent(requestId)}`;
  }

  return {
    config: { realmId: config.realmId, environment: config.environment },
    // Generic escape hatches for endpoints that are not batch/query — the
    // Preferences entity in particular, which has to be read (to learn
    // whether class/location tracking is on) and sometimes written back.
    async get(resource) {
      return request(resource);
    },
    async post(resource, body, { requestId } = {}) {
      return request(withRequestIdParam(resource, requestId), { method: "POST", body: JSON.stringify(body) });
    },
    // Same contract as post(), but sends XML and answers with the same
    // { [entityName]: { Id, SyncToken } } shape a JSON create would.
    // requestid still applies: the idempotency key is a URL parameter and
    // does not care what the body is encoded as.
    async postXml(resource, entityName, body, { requestId } = {}) {
      const text = await requestXml(withRequestIdParam(resource, requestId), entityToXml(entityName, body));
      return parseXmlCreate(text);
    },
    async batch(items, callback, { requestId } = {}) {
      try {
        const body = await request(withRequestIdParam("batch", requestId), {
          method: "POST",
          body: JSON.stringify({ BatchItemRequest: items }),
        });
        callback(null, body, { statusCode: 200 });
      } catch (error) {
        if (!error.code) error.code = error.cause?.code;
        callback(error, undefined, { statusCode: error.statusCode });
      }
    },
    async query(qboQuery) {
      return request(`query?query=${encodeURIComponent(qboQuery)}`);
    },
  };
}
