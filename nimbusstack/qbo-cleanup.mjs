// Cleans up local state so this checkout can start a load from nothing. Two
// modes, told apart by one flag:
//
//   full (default)      deletes every local state file AND clears the
//                       connection (QUICKBOOKS_REFRESH_TOKEN and
//                       QUICKBOOKS_REALM_ID) from .env, so another company can
//                       be connected. --revoke also revokes the token at Intuit.
//   --keep-connection   deletes the same files and leaves .env alone, for a
//                       fresh load into the company already connected (the
//                       Basic path does this before it loads the starter dataset).
//
// Either way it is a preview unless --apply is supplied, and it never deletes
// tracked files, the workbooks, the app credentials, or anything in QBO.
//
// Usage:
//   npm run cleanup
//   npm run cleanup -- --apply
//   npm run cleanup -- --apply --yes
//   npm run cleanup -- --apply --revoke
//   npm run cleanup -- --apply --keep-connection
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { readEnvFile, writeEnvValuesAtomic } from "./env.mjs";
import { revokeConnection } from "./qbo-revoke.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");
const ORG_ENV_KEYS = ["QUICKBOOKS_REFRESH_TOKEN", "QUICKBOOKS_REALM_ID"];

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function classifyName(name) {
  if (/^id_map(?:\.[A-Za-z0-9_-]+)?\.json$/.test(name)) return "id-map";
  if (/^id_map(?:\.[A-Za-z0-9_-]+)?\.json\.tmp\.\d+$/.test(name)) return "id-map-temp";
  if (/^id_map(?:\.[A-Za-z0-9_-]+)?\.json\.run-state\.json$/.test(name)) return "run-state";
  if (/^faults(?:\.[A-Za-z0-9_-]+)?\.json$/.test(name)) return "faults";
  if (/^faults(?:\.[A-Za-z0-9_-]+)?\.json\.tmp\.\d+$/.test(name)) return "faults-temp";
  if (/^id_map(?:\.[A-Za-z0-9_-]+)?\.json\.counts-baseline\.json$/.test(name)) return "counts-baseline";
  if (/^id_map(?:\.[A-Za-z0-9_-]+)?\.json\.counts-baseline\.json\.tmp\.\d+$/.test(name)) return "counts-baseline-temp";
  if (/^id_map(?:\.[A-Za-z0-9_-]+)?\.json\.counts-baseline-comparison\.json$/.test(name)) return "counts-comparison";
  if (/^id_map(?:\.[A-Za-z0-9_-]+)?\.json\.counts-baseline-comparison\.json\.tmp\.\d+$/.test(name)) return "counts-comparison-temp";
  if (/^load-warnings(?:\.[A-Za-z0-9_-]+)?\.json$/.test(name)) return "warnings";
  if (/^reconcile-report(?:\.[A-Za-z0-9_-]+)?\.json$/.test(name)) return "reconcile-report";
  if (name === "remaining_worklist.json") return "worklist";
  if (/^\.env\.tmp\.\d+$/.test(name)) return "env-temp";
  return null;
}

function trackedFiles(repoRoot) {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return new Set(output.split("\0").filter(Boolean).map((file) => path.resolve(repoRoot, file)));
}

function gitRoot(repoRoot) {
  return realpathSync(path.resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim()));
}

const REALM_BEARING_KINDS = new Set(["run-state", "counts-baseline"]);

function runStatesFrom(files) {
  return files.filter((file) => REALM_BEARING_KINDS.has(file.kind)).map((file) => {
    try {
      const value = JSON.parse(readFileSync(file.path, "utf8"));
      return {
        path: file.path,
        kind: file.kind,
        realmId: String(value.realmId || ""),
        idMapPath: value.idMapPath || "",
      };
    } catch (error) {
      return { path: file.path, kind: file.kind, realmId: "", idMapPath: "", error: error.message };
    }
  });
}

export function planCleanup({
  repoRoot = DEFAULT_REPO_ROOT,
  envPath = path.join(repoRoot, ".env"),
  tracked = trackedFiles(repoRoot),
} = {}) {
  repoRoot = path.resolve(repoRoot);
  const scanDirs = [
    repoRoot,
    path.join(repoRoot, "nimbusstack"),
    path.join(repoRoot, "nimbusstack", "full-load"),
  ];
  const files = [];
  for (const dir of scanDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const kind = classifyName(entry.name);
      if (!kind) continue;
      const absolute = path.resolve(dir, entry.name);
      if (!isInside(repoRoot, absolute)) throw new Error(`Refusing path outside repository: ${absolute}`);
      if (tracked.has(absolute)) throw new Error(`Refusing to remove tracked file: ${path.relative(repoRoot, absolute)}`);
      files.push({ path: absolute, relative: path.relative(repoRoot, absolute), kind });
    }
  }

  const env = readEnvFile(envPath);
  const states = runStatesFrom(files);
  const stateRealms = [...new Set(states.map((state) => state.realmId).filter(Boolean))];
  const envRealm = env.QUICKBOOKS_REALM_ID || "";
  const realmMismatch = Boolean(envRealm && stateRealms.some((realm) => realm !== envRealm));

  const order = {
    "id-map": 1,
    "id-map-temp": 2,
    faults: 3,
    "faults-temp": 4,
    warnings: 5,
    "reconcile-report": 6,
    "counts-baseline": 7,
    "counts-baseline-temp": 8,
    "counts-comparison": 9,
    "counts-comparison-temp": 10,
    worklist: 11,
    "env-temp": 12,
    "run-state": 13,
  };
  files.sort((a, b) => order[a.kind] - order[b.kind] || a.relative.localeCompare(b.relative));
  return {
    repoRoot,
    envPath: path.resolve(envPath),
    files,
    states,
    envRealm,
    environment: env.QUICKBOOKS_ENVIRONMENT || "sandbox",
    hasRefreshToken: Boolean(env.QUICKBOOKS_REFRESH_TOKEN),
    stateRealms,
    realmMismatch,
  };
}

// Commands that write realm-bound state. Deleting their files mid-write would
// leave a half-written map or baseline behind, so a cleanup refuses to run
// while any of them is active. Read-only commands are not listed.
const STATE_WRITING_SCRIPTS = ["run-load.mjs", "snapshot-counts.mjs"];

// The working folder of another process, or null when it cannot be read
// (the process exited, permission was denied, or no lookup tool exists).
function processCwd(pid) {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {}
  try {
    const output = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const line = output.split("\n").find((entry) => entry.startsWith("n"));
    return line ? line.slice(1) : null;
  } catch {
    return null;
  }
}

function canonicalPath(candidate) {
  try {
    return realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

// Each worktree has its own .env and state files, so only a writer running
// this checkout's scripts can be affected by a cleanup here. A writer whose
// script location cannot be established still blocks, marked unverified.
export function findStateWriter(processes, ownPid = process.pid, {
  repoRoot = DEFAULT_REPO_ROOT,
  cwdOf = processCwd,
} = {}) {
  const root = canonicalPath(repoRoot);
  // Match a Node invocation from the start of the command, not script names
  // mentioned later in editor, notification, or other process arguments.
  const invocation = /^(?:node(?:js)?|\/\S*\/node(?:js)?)\s+(.*)$/;
  const options = /^(?:(?:--[\w-]+(?:=\S+)?)\s+)*(?:--\s+)?/;
  for (const line of processes.split("\n")) {
    const row = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!row || Number(row[1]) === Number(ownPid)) continue;
    const pid = Number(row[1]);
    // The current Node executable and this checkout's absolute script paths
    // can contain spaces, which ps does not quote.
    const args = row[2].startsWith(`${process.execPath} `)
      ? row[2].slice(process.execPath.length + 1)
      : invocation.exec(row[2])?.[1];
    if (args == null) continue;
    const entry = args.replace(options, "");
    const firstArg = entry.split(/\s+/, 1)[0];
    for (const name of STATE_WRITING_SCRIPTS) {
      const absolute = path.join(repoRoot, "nimbusstack", "full-load", name);
      if (entry === absolute || entry.startsWith(`${absolute} `)) return { pid, script: name };
      if (path.basename(firstArg) !== name) continue;
      let script = firstArg;
      if (!path.isAbsolute(script)) {
        const cwd = cwdOf(pid);
        if (!cwd) return { pid, script: name, unverified: true };
        script = path.resolve(cwd, script);
      }
      if (isInside(root, canonicalPath(script))) return { pid, script: name };
    }
  }
  return null;
}

export function assertNoLoaderRunning() {
  let processes;
  try {
    processes = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  } catch {
    throw new Error("Could not verify that the QBO loader is stopped.");
  }
  const active = findStateWriter(processes);
  if (active?.unverified) {
    throw new Error(`Refusing to clean up: PID ${active.pid} (${active.script}) is running and its working folder could not be read, so it may belong to this checkout. Stop it before retrying.`);
  }
  if (active) throw new Error(`Refusing to clean up while a QBO command is running in this checkout: PID ${active.pid} (${active.script}). Stop it before retrying.`);
}

function assertEnvNotShadowed() {
  const shadowed = ORG_ENV_KEYS.filter((key) => process.env[key]);
  if (shadowed.length) {
    throw new Error(`Refusing because shell variables override .env: ${shadowed.join(", ")}. Unset them first.`);
  }
}

function assertDeletionStillSafe(plan, file, tracked) {
  if (!isInside(plan.repoRoot, file.path)) throw new Error(`Refusing path outside repository: ${file.path}`);
  if (!classifyName(path.basename(file.path))) throw new Error(`Refusing unrecognized state file: ${file.relative}`);
  if (tracked.has(file.path)) throw new Error(`Refusing to remove tracked file: ${file.relative}`);
}

export async function applyCleanup(plan, {
  revoke = false,
  keepConnection = false,
  revokeImpl = revokeConnection,
  checkLoader = true,
  tracked = trackedFiles(plan.repoRoot),
} = {}) {
  if (revoke && keepConnection) throw new Error("--revoke and --keep-connection contradict each other; choose one.");
  if (gitRoot(plan.repoRoot) !== realpathSync(plan.repoRoot)) {
    throw new Error(`Repository root mismatch: expected ${plan.repoRoot}`);
  }
  if (checkLoader) assertNoLoaderRunning();
  assertEnvNotShadowed();

  if (keepConnection) {
    // Nothing to do to .env: the connection is what this mode keeps.
  } else if (revoke && plan.hasRefreshToken) {
    if (plan.realmMismatch) {
      throw new Error(
        `Refusing to revoke: .env realm ${plan.envRealm} differs from saved state realm(s) ${plan.stateRealms.join(", ")}.`
      );
    }
    const result = await revokeImpl({ envPath: plan.envPath, assumeYes: true });
    if (!result.revoked && result.reason !== "no-token") {
      throw new Error(`Token revocation did not complete: ${result.reason}`);
    }
  } else if (!revoke && existsSync(plan.envPath)) {
    writeEnvValuesAtomic(plan.envPath, {
      QUICKBOOKS_REFRESH_TOKEN: "",
      QUICKBOOKS_REALM_ID: "",
    });
  }

  const deleted = [];
  for (const file of plan.files) {
    assertDeletionStillSafe(plan, file, tracked);
    try {
      unlinkSync(file.path);
      deleted.push(file.relative);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return { deleted, clearedEnv: keepConnection ? [] : ORG_ENV_KEYS };
}

function printPlan(plan, { revoke, keepConnection }) {
  console.log("QBO local cleanup plan");
  console.log(
    keepConnection
      ? "  Mode: local files only (--keep-connection); the connection stays in .env"
      : `  Mode: full${revoke ? ", with revocation (--revoke)" : ""}; local files and the connection in .env are cleared`
  );
  console.log(`  Environment: ${plan.environment}`);
  console.log(`  .env realm: ${plan.envRealm || "(none)"}`);
  console.log(`  Saved-state realm(s): ${plan.stateRealms.join(", ") || "(none)"}`);
  if (plan.realmMismatch) console.log("  WARNING: realms differ; --revoke is blocked to protect the current connection.");
  if (keepConnection) {
    console.log("  Keep in .env: QUICKBOOKS_REFRESH_TOKEN, QUICKBOOKS_REALM_ID");
  } else {
    console.log(`  Remote token: ${revoke ? "revoke before cleanup" : "leave active; clear only the local copy"}`);
    console.log("  Clear in .env: QUICKBOOKS_REFRESH_TOKEN, QUICKBOOKS_REALM_ID");
  }
  console.log("  Delete local state:");
  if (!plan.files.length) console.log("    (none)");
  for (const file of plan.files) console.log(`    ${file.relative} [${file.kind}]`);
  console.log(
    `  Preserve: ${keepConnection ? ".env as it is" : "the rest of .env, including the app credentials"}, ` +
    "source code, dataset workbooks and their .original baselines"
  );
}

async function confirmApply(plan) {
  const rl = createInterface({ input, output });
  try {
    const expected = plan.envRealm ? `cleanup ${plan.envRealm}` : "cleanup";
    const answer = await rl.question(`Type '${expected}' to apply this plan: `);
    return answer.trim() === expected;
  } finally {
    rl.close();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has("--apply");
  const yes = args.has("--yes") || args.has("-y");
  const revoke = args.has("--revoke");
  const keepConnection = args.has("--keep-connection");
  const known = ["--apply", "--dry-run", "--yes", "-y", "--revoke", "--keep-connection"];
  const unknown = [...args].filter((arg) => !known.includes(arg));
  if (unknown.length) throw new Error(`Unknown option(s): ${unknown.join(", ")}`);
  if (revoke && keepConnection) throw new Error("--revoke and --keep-connection contradict each other; choose one.");

  const plan = planCleanup();
  printPlan(plan, { revoke, keepConnection });
  if (!apply) {
    console.log("\nPreview only. Re-run with --apply to perform the cleanup.");
    return;
  }
  if (!yes && !(await confirmApply(plan))) {
    console.log("Cleanup cancelled; nothing changed.");
    return;
  }
  const result = await applyCleanup(plan, { revoke, keepConnection });
  console.log(`\nCleanup complete: deleted ${result.deleted.length} local state file(s).`);
  if (keepConnection) {
    console.log(`Still connected to company ${plan.envRealm || "(none)"}; a load into it now starts fresh.`);
  } else {
    console.log("Run `npm run auth` to connect the next QBO company, then `npm run check` and `npm run dry-run`.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
