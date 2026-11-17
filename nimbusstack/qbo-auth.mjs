import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile, writeEnvValuesAtomic } from "./env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const ENV_PATH = path.join(REPO_ROOT, ".env");
const env = { ...readEnvFile(ENV_PATH), ...process.env };
const clientId = env.QUICKBOOKS_CLIENT_ID;
const clientSecret = env.QUICKBOOKS_CLIENT_SECRET;
const redirectUri = env.QUICKBOOKS_REDIRECT_URI || "http://localhost:8000/callback";

if (!clientId || !clientSecret) {
  throw new Error("Set QUICKBOOKS_CLIENT_ID and QUICKBOOKS_CLIENT_SECRET in .env first");
}

const redirect = new URL(redirectUri);
if (redirect.hostname !== "localhost" && redirect.hostname !== "127.0.0.1") {
  throw new Error("This standalone auth helper requires a localhost QUICKBOOKS_REDIRECT_URI");
}
const state = randomBytes(24).toString("hex");
let exchangeStarted = false;
const authorize = new URL("https://appcenter.intuit.com/connect/oauth2");
authorize.search = new URLSearchParams({
  client_id: clientId,
  response_type: "code",
  scope: "com.intuit.quickbooks.accounting",
  redirect_uri: redirectUri,
  state,
}).toString();

const server = createServer(async (request, response) => {
  const incoming = new URL(request.url || "/", redirectUri);
  if (incoming.pathname !== redirect.pathname) {
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("Waiting for the QuickBooks OAuth callback.");
    return;
  }
  try {
    if (incoming.searchParams.get("state") !== state) throw new Error("OAuth state mismatch");
    const code = incoming.searchParams.get("code");
    const realmId = incoming.searchParams.get("realmId");
    if (!code || !realmId) throw new Error(incoming.searchParams.get("error") || "Missing OAuth code or realmId");
    if (exchangeStarted) {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("Authorization is already being processed.");
      return;
    }
    exchangeStarted = true;
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const tokenResponse = await fetch("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    });
    const token = await tokenResponse.json();
    if (!tokenResponse.ok || !token.refresh_token) {
      throw new Error(`Token exchange failed (${tokenResponse.status}): ${JSON.stringify(token)}`);
    }
    writeEnvValuesAtomic(ENV_PATH, {
      QUICKBOOKS_REFRESH_TOKEN: token.refresh_token,
      QUICKBOOKS_REALM_ID: realmId,
    });
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<h2>QuickBooks connected.</h2><p>You can close this window.</p>");
    console.log(`\nConnected realm ${realmId}. Credentials saved to .env.`);
    server.close();
  } catch (error) {
    response.writeHead(500, { "Content-Type": "text/plain" });
    response.end(error.message);
    console.error(error);
    server.close(() => process.exitCode = 1);
  }
});

const port = Number(redirect.port || 80);
server.on("error", (error) => {
  if (error.code !== "EADDRINUSE") throw error;
  console.error(
    `Port ${port} is already in use, so the OAuth callback at ${redirectUri} cannot be received.\n` +
    `Stop whatever is using it (see: lsof -nP -iTCP:${port} -sTCP:LISTEN) and retry. Intuit only accepts the\n` +
    "redirect URI registered on your app, so a different port also needs QUICKBOOKS_REDIRECT_URI and the app updated."
  );
  process.exitCode = 1;
});
server.listen(port, redirect.hostname, () => {
  console.log(`Open this URL in your browser:\n\n${authorize}\n\nWaiting at ${redirectUri} ...`);
  // --open (used by npm start) also launches the browser; the URL above stays
  // the fallback if that fails.
  if (process.argv.includes("--open")) {
    const [command, ...args] = process.platform === "darwin" ? ["open"]
      : process.platform === "win32" ? ["cmd", "/c", "start", ""]
      : ["xdg-open"];
    execFile(command, [...args, authorize.toString()], () => {});
  }
});
