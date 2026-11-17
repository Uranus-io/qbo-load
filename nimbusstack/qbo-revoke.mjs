import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { readEnvFile, writeEnvValuesAtomic } from "./env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_PATH = path.resolve(__dirname, "..", ".env");
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";

async function confirmDisconnect({ realmId, environment }) {
  const rl = createInterface({ input, output });
  try {
    const target = realmId ? ` realm ${realmId}` : " the current company";
    const warning = environment === "production" ? " PRODUCTION" : "";
    const answer = await rl.question(
      `Revoke the${warning} QBO connection for${target}? A new OAuth authorization will be required. [y/N] `
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export async function revokeConnection({
  envPath = DEFAULT_ENV_PATH,
  fetchImpl = fetch,
  assumeYes = false,
  confirmImpl = confirmDisconnect,
} = {}) {
  const fileEnv = readEnvFile(envPath);
  const value = (key, fallback = "") => process.env[key] || fileEnv[key] || fallback;
  const clientId = value("QUICKBOOKS_CLIENT_ID");
  const clientSecret = value("QUICKBOOKS_CLIENT_SECRET");
  const refreshToken = value("QUICKBOOKS_REFRESH_TOKEN");
  const realmId = value("QUICKBOOKS_REALM_ID");
  const environment = value("QUICKBOOKS_ENVIRONMENT", "sandbox");

  if (!clientId || !clientSecret) {
    throw new Error("QUICKBOOKS_CLIENT_ID and QUICKBOOKS_CLIENT_SECRET must be set in .env");
  }
  if (!refreshToken) {
    return { revoked: false, reason: "no-token" };
  }

  if (!assumeYes && !(await confirmImpl({ realmId, environment }))) {
    return { revoked: false, reason: "cancelled" };
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const response = await fetchImpl(REVOKE_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: refreshToken }),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Intuit token revocation failed (${response.status}): ${detail || response.statusText}`);
  }

  writeEnvValuesAtomic(envPath, {
    QUICKBOOKS_REFRESH_TOKEN: "",
    QUICKBOOKS_REALM_ID: "",
  });
  return { revoked: true, realmId, environment };
}

async function main() {
  const result = await revokeConnection({
    assumeYes: process.argv.includes("--yes") || process.argv.includes("-y"),
  });
  if (result.revoked) {
    console.log("QBO token revoked. Refresh token and realm ID were cleared from .env.");
    console.log("Run `npm run auth` to connect again. Existing ID maps were preserved.");
  } else if (result.reason === "no-token") {
    console.log("Nothing to revoke: QUICKBOOKS_REFRESH_TOKEN is already empty.");
  } else {
    console.log("Disconnect cancelled.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
