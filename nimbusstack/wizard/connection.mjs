// The wizard's side of the QuickBooks connection: the Intuit app settings,
// the OAuth sign-in, and the connection check behind "Test connection".
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { writeEnvValuesAtomic } from "../env.mjs";
import {
  ENV_EXAMPLE_PATH,
  ENV_PATH,
  SCRIPTS,
  describeLocalState,
  env,
  isPlaceholder,
  localLoadState,
} from "./context.mjs";
import {
  QuitWizard,
  ask,
  askSecret,
  bold,
  choose,
  confirm,
  dim,
  green,
  heading,
  pause,
  red,
  runJson,
  step,
  yellow,
} from "./ui.mjs";

// The Client ID, Secret and redirect port. `confirmExisting: false` accepts
// settings already in .env without asking, for when the question would only
// interrupt (switching to another sandbox of the same app).
export async function ensureCredentials({ confirmExisting = true } = {}) {
  if (!existsSync(ENV_PATH)) {
    copyFileSync(ENV_EXAMPLE_PATH, ENV_PATH);
    chmodSync(ENV_PATH, 0o600);
    console.log(green("Created .env from .env.example."));
  }
  const current = env();
  const redirect = new URL(current.QUICKBOOKS_REDIRECT_URI || "http://localhost:8000/callback");
  if (!isPlaceholder(current.QUICKBOOKS_CLIENT_ID) && !isPlaceholder(current.QUICKBOOKS_CLIENT_SECRET)) {
    if (!confirmExisting) return;
    const keep = await choose("Intuit app settings found in .env.", [
      { label: "Use them", value: true, hint: `client id ${current.QUICKBOOKS_CLIENT_ID.slice(0, 6)}…, redirect ${redirect}` },
      { label: "Enter new Client ID, Secret and port", value: false },
    ]);
    if (keep) return;
  }

  heading("Intuit app settings");
  console.log(
    "From your QuickBooks app in the Intuit Developer portal (https://developer.intuit.com), with the\n" +
    `${bold("com.intuit.quickbooks.accounting")} scope, copy the ${bold("Development")} keys below.`
  );
  let clientId = "";
  while (!clientId) clientId = await ask("Client ID:");
  let clientSecret = "";
  while (!clientSecret) clientSecret = await askSecret("Client Secret (hidden):");
  let port = "";
  while (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    port = await ask("Redirect port:", redirect.port || "8000");
  }
  redirect.port = port;
  writeEnvValuesAtomic(ENV_PATH, {
    QUICKBOOKS_CLIENT_ID: clientId,
    QUICKBOOKS_CLIENT_SECRET: clientSecret,
    QUICKBOOKS_REDIRECT_URI: redirect.toString(),
    QUICKBOOKS_ENVIRONMENT: "sandbox",
  });
  console.log(
    green("Saved to .env.") +
    `\nMake sure this exact URI is in the app's Development redirect URIs:\n\n    ${bold(redirect)}\n`
  );
  await pause("Press Enter once it is registered.");
}

function portIsFree(port, host) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

function portHolder(port) {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

// The OAuth callback must arrive on exactly the registered redirect URI, so a
// busy port cannot be worked around silently: free it, or move both the .env
// value and the Intuit app's registered URI to another port.
async function ensureCallbackPortFree() {
  for (;;) {
    const redirect = new URL(env().QUICKBOOKS_REDIRECT_URI || "http://localhost:8000/callback");
    const port = Number(redirect.port || 80);
    if (await portIsFree(port, redirect.hostname)) return;
    console.log(red(`\nPort ${port} is already in use, so the QuickBooks callback (${redirect}) cannot be received.`));
    const holder = portHolder(port);
    if (holder) console.log(dim(holder));
    const next = await choose("What next?", [
      { label: "I've stopped that process — check again", value: "retry" },
      { label: "Use a different port", value: "change", hint: "you must also register it on your Intuit app" },
      { label: "Quit", value: "quit" },
    ]);
    if (next === "quit") throw new QuitWizard();
    if (next === "change") {
      const newPort = await ask("New port:", "8010");
      redirect.port = newPort;
      writeEnvValuesAtomic(ENV_PATH, { QUICKBOOKS_REDIRECT_URI: redirect.toString() });
      console.log(
        `Saved QUICKBOOKS_REDIRECT_URI=${bold(redirect)}.\n` +
        "Add this exact URI to your app's Development redirect URIs in the Intuit Developer portal."
      );
      await pause("Press Enter once it is registered.");
    }
  }
}

export async function connect() {
  heading("Connect a sandbox");
  await ensureCallbackPortFree();
  console.log(
    "A browser window will open. Sign in and pick the sandbox company to load into.\n" +
    dim("Use a newly created sandbox for a first load, with no earlier uploads or manual transactions.")
  );
  await step("Authorize QuickBooks", SCRIPTS.auth, ["--open"], { skippable: false });
}

// Local load state belongs to the company it was made in, so it has to go
// before another company is connected — after saying what goes with it.
async function clearStateForAnotherCompany() {
  const { runState, mapped } = localLoadState();
  if (!runState && !mapped) return;
  const realm = runState?.realmId ?? env().QUICKBOOKS_REALM_ID;
  console.log(
    yellow(`\nLocal load state (${mapped} mapped records) belongs to company ${realm}.`) +
    "\nA full cleanup comes first: it deletes those local files and the saved connection (realm ID and refresh" +
    "\ntoken), and you then sign in to the other sandbox. Nothing in QBO is touched, but that load can no longer" +
    "\nbe resumed or verified from this checkout."
  );
  if (!(await confirm("Run the full cleanup now?", false))) throw new QuitWizard();
  await step("Full cleanup: local files and the connection", SCRIPTS.cleanup, ["--apply", "--yes"], { skippable: false });
}

// The opening question of `npm start`: keep the connected company or switch.
export async function ensureConnection() {
  const current = env();
  if (current.QUICKBOOKS_ENVIRONMENT && current.QUICKBOOKS_ENVIRONMENT !== "sandbox") {
    console.log(yellow(`Warning: QUICKBOOKS_ENVIRONMENT is "${current.QUICKBOOKS_ENVIRONMENT}". BulkFlow is meant for sandboxes.`));
  }
  if (!current.QUICKBOOKS_REFRESH_TOKEN || !current.QUICKBOOKS_REALM_ID) {
    await connect();
    return;
  }
  const choice = await choose(`Connected to sandbox company ${bold(current.QUICKBOOKS_REALM_ID)}.`, [
    { label: "Keep using this company", value: "keep" },
    { label: "Connect a different sandbox company", value: "switch" },
  ]);
  if (choice === "keep") return;
  await clearStateForAnotherCompany();
  await connect();
}

// Connects a different company, clearing the current one's local state first.
export async function switchSandbox() {
  await clearStateForAnotherCompany();
  await ensureCredentials({ confirmExisting: false });
  await connect();
}

// The connection check (qbo-status.mjs), as the object it reports.
export async function checkStatus() {
  const { code, json } = await runJson(SCRIPTS.status, ["--json"]);
  return json ?? { ok: false, reason: "error", detail: `the connection check exited with code ${code} and no report` };
}

const onOff = (flag) => (flag ? "on" : "off");

export function showStatus(status) {
  if (!status.ok) {
    console.log(red(`✘ Not connected: ${status.detail}.`) + (status.realmId ? dim(`  (saved company: realm ${status.realmId})`) : ""));
    return;
  }
  const caps = status.capabilities || {};
  console.log(green(`✔ Connected to ${bold(status.companyName)}`) + dim(`  realm ${status.realmId}, ${status.environment}`));
  console.log(
    dim(
      `  home currency ${caps.homeCurrency || "not stated"} · multicurrency ${onOff(caps.multiCurrency)} · ` +
      `class per line ${onOff(caps.classPerLine)} · locations ${onOff(caps.trackDepartments)} · ` +
      `inventory quantity ${onOff(caps.trackInventory)}`
    )
  );
  if (status.environment !== "sandbox") {
    console.log(yellow(`  This is a ${String(status.environment).toUpperCase()} company. BulkFlow is meant for sandboxes.`));
  }
}

// Checks the connection and, while there is no working one, helps make one.
// Returns the status of the company that ends up connected.
export async function ensureWorkingConnection() {
  for (;;) {
    console.log(dim("\nChecking the QuickBooks connection…"));
    const status = await checkStatus();
    showStatus(status);
    if (status.ok) return status;
    const options = [];
    if (status.reason === "network" || status.reason === "error") {
      options.push({ label: "Check again", value: "retry" });
    }
    options.push({
      label: status.reason === "not-configured" ? "Set up the Intuit app and connect a sandbox" : "Connect a sandbox now",
      value: "connect",
      hint: "opens the Intuit sign-in page",
    });
    options.push({ label: "Quit", value: "quit" });
    const next = await choose("What next?", options);
    if (next === "quit") throw new QuitWizard();
    if (next === "connect") {
      await ensureCredentials({ confirmExisting: status.reason === "app" });
      await connect();
    }
  }
}

// "Test connection": the check, the guided connect if it fails, and what the
// local state says about the company that is connected.
export async function testConnection() {
  heading("Test connection");
  const status = await ensureWorkingConnection();
  console.log(dim(`  local load state: ${describeLocalState(status.realmId)}`));
  return status;
}
