// The Basic path (npm run basic): the starter dataset into the connected
// sandbox in one command, reported as one line per stage.
//
// What the stages print goes to logs/basic.log, not the terminal. A failed
// stage stops the run with the few lines that say why; running npm run basic
// again picks up from there. It does not ask before loading: the Connection
// line names the sandbox it loads into. It asks only what it cannot decide for
// itself: when there is no connection, or when the sandbox already has
// NimbusStack data.
//
// It always starts a fresh load from clean local state, the connection kept,
// and keeps the state it leaves behind: that is what lets a stopped run resume
// and a finished one be verified again.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, SCRIPTS, STARTER_DATASET, isStarter, localLoadState, starterProgress } from "./context.mjs";
import { connect, ensureCredentials } from "./connection.mjs";
import {
  LOG_SHOWN,
  StageFailure,
  faultLines,
  keyLines,
  log,
  openLog,
  quiet,
  requireOk,
  say,
  summarizeExisting,
  stage,
} from "./stages.mjs";
import { QuitWizard, bold, confirm, cyan, green } from "./ui.mjs";

const DATASET = `--dataset=${STARTER_DATASET}`;
const FAULTS_PATH = path.join(REPO_ROOT, "nimbusstack", "full-load", "faults.json");

export async function basicPath() {
  openLog("npm run basic");
  const { total } = starterProgress();
  console.log(`\n${bold(cyan("QBO BulkFlow"))} · Basic path · starter dataset (${total} records)`);
  try {
    console.log(`\n${await basicRun()} Full log: ${LOG_SHOWN}`);
  } catch (error) {
    if (error instanceof StageFailure) {
      console.log(`\nStopped at ${error.stage}. ${error.advice ?? "Fix the issue and run npm run basic again."} Full log: ${LOG_SHOWN}`);
      process.exitCode = 1;
      return;
    }
    if (error instanceof QuitWizard) {
      console.log(`\nStopped. Full log: ${LOG_SHOWN}`);
      return;
    }
    log(`\n${error.stack ?? error}\n`);
    throw error;
  }
}

// The whole run. Returns the closing message; throws a StageFailure to stop.
async function basicRun() {
  for (;;) {
    const status = await connection();
    const company = status.companyName;
    const { runState, mapped } = localLoadState();

    // This checkout's own record says the sandbox already has a load.
    if (mapped > 0 && runState?.realmId === status.realmId) {
      if (!isStarter(runState.dataset?.name)) {
        say(false, "Sandbox check", `${company} already holds a load of ${runState.dataset?.name}`);
        if (await confirm("Connect a different sandbox?", false)) {
          await switchSandbox(company);
          continue;
        }
        return "Nothing changed.";
      }
      const progress = starterProgress();
      if (progress.complete) {
        say(true, "Already loaded", `the starter dataset is in ${company} (${progress.total} records)`);
        await verification();
        return `${green("Done.")} Nothing to load: the starter dataset is in ${company}.`;
      }
      // A run that stopped part-way: carry on with the same load, keeping the
      // dates it was loaded with.
      say(true, "Resume", `${progress.mapped} of ${progress.total} records already in ${company}`);
      await workbookChecks();
      await companySettings();
      await load();
      await verification();
      return `${green("Done.")} The starter dataset is in ${company}.`;
    }

    // Nothing here says so, but the sandbox itself may have been loaded
    // before: from another checkout, or before local state was cleaned up.
    if ((await sandboxCheck(company)) === "loaded") {
      if (await confirm("Connect a different sandbox?", false)) {
        await switchSandbox(company);
        continue;
      }
      return "Nothing changed.";
    }

    await cleanup();
    await dates();
    await workbookChecks();
    await companySettings();
    await load();
    await verification();
    return `${green("Done.")} The starter dataset is in ${company}.`;
  }
}

// ── stages ──────────────────────────────────────────────────────────────────

async function checkConnection() {
  const { output } = await quiet(SCRIPTS.status, ["--json"]);
  const report = output.trim().split("\n").reverse().find((line) => line.startsWith("{"));
  try {
    return JSON.parse(report);
  } catch {
    return { ok: false, reason: "error", detail: "the connection check gave no report" };
  }
}

// The one stage that can hand over to the interactive sign-in.
async function connection() {
  for (;;) {
    let status;
    try {
      await stage("Connection", async () => {
        status = await checkConnection();
        if (!status.ok) throw new StageFailure(status.detail);
        return `${status.companyName} · realm ${status.realmId} · ${status.environment}`;
      });
      return status;
    } catch (failure) {
      if (!(failure instanceof StageFailure)) throw failure;
      const transient = status?.reason === "network" || status?.reason === "error";
      if (!(await confirm(transient ? "Check the connection again?" : "Connect a sandbox now?", true))) {
        failure.advice = "Connect a sandbox with npm run status, then run npm run basic again.";
        throw failure;
      }
      if (!transient) {
        await ensureCredentials({ confirmExisting: status?.reason === "app" });
        await connect();
      }
    }
  }
}

async function sandboxCheck(company) {
  try {
    await stage("Sandbox check", async () => {
      const result = await quiet(SCRIPTS.checkExisting, [DATASET, "--ignore-id-map"]);
      if (result.code === 0) return "no NimbusStack data yet";
      if (result.code === 2) {
        const found = summarizeExisting(result.output);
        throw new StageFailure(`${company} already has the starter's transactions`, found ? [found] : [], { kind: "loaded" });
      }
      throw new StageFailure("could not look up the starter's transactions in QBO", keyLines(result.output));
    });
    return "clear";
  } catch (failure) {
    if (!(failure instanceof StageFailure)) throw failure;
    if (failure.kind === "loaded") return "loaded";
    if (await confirm("Continue without this check?", false)) return "clear";
    throw failure;
  }
}

function cleanup() {
  return stage("Cleanup", async () => {
    const { output } = requireOk(
      await quiet(SCRIPTS.cleanup, ["--apply", "--yes", "--keep-connection"]),
      "could not clean up local files"
    );
    const deleted = Number(/deleted (\d+) local state file/.exec(output)?.[1] ?? 0);
    return deleted ? `${deleted} old local file(s) removed, connection kept` : "no old local files, connection kept";
  });
}

function dates() {
  return stage("Dates", async () => {
    const { output } = requireOk(await quiet(SCRIPTS.shiftDates, [DATASET, "--anchor=latest"]), "could not shift the dates");
    if (/nothing to shift/i.test(output)) return "already current";
    const end = /Newest date now\s*:\s*(\d{4}-\d{2}-\d{2})/.exec(output)?.[1];
    return end ? `timeline now ends ${end}` : "shifted";
  });
}

function workbookChecks() {
  return stage("Workbook checks", async () => {
    requireOk(await quiet(SCRIPTS.validate, [DATASET]), "the schema check failed");
    requireOk(await quiet(SCRIPTS.check, [DATASET]), "the workbook totals do not add up");
    requireOk(await quiet(SCRIPTS.load, [DATASET, "--dry-run"]), "some records do not build in the dry run");
    return "schema, totals and dry run";
  });
}

function companySettings() {
  return stage("Company settings", async () => {
    const result = await quiet(SCRIPTS.preferences, [DATASET, "--enable"]);
    if (result.code !== 0) {
      throw new StageFailure("QBO would not turn on class and location tracking", keyLines(result.output, { pattern: /MISSING|refus|rejected/i }), {
        advice:
          "Turn on class tracking (one class per row) and location tracking in QBO under Settings → Account and " +
          "settings → Advanced → Categories, then run npm run basic again.",
      });
    }
    return "class and location tracking on";
  });
}

function readFaults() {
  try {
    return JSON.parse(readFileSync(FAULTS_PATH, "utf8"));
  } catch {
    return [];
  }
}

function load() {
  return stage("Load", async () => {
    // A fresh load captures the record counts it is later verified against;
    // a resumed one keeps the counts taken before it started.
    if (!localLoadState().hasBaseline) {
      requireOk(await quiet(SCRIPTS.counts, [DATASET]), "could not capture the record counts before loading");
    }
    const before = starterProgress().mapped;
    const result = await quiet(SCRIPTS.load, [DATASET]);
    const after = starterProgress();
    if (result.code !== 0) {
      const faults = existsSync(FAULTS_PATH) ? readFaults() : [];
      throw new StageFailure(
        faults.length ? `${faults.length} record(s) did not load` : "the load stopped",
        faults.length ? faultLines(faults) : keyLines(result.output),
        { advice: "Fix the issue and run npm run basic again; it picks up where it stopped." }
      );
    }
    const records = after.complete ? `all ${after.total} records in` : `${after.mapped} of ${after.total} records in`;
    return before > 0 && after.mapped > before ? `${records} (${after.mapped - before} this run)` : records;
  });
}

function verification() {
  return stage("Verification", async () => {
    const advice = "The starter dataset is loaded, but QBO does not match it everywhere; the log shows where.";
    const counts = await quiet(SCRIPTS.counts, [DATASET, "--compare"]);
    if (counts.code !== 0) throw new StageFailure("record counts differ", keyLines(counts.output), { advice });
    const reconcile = await quiet(SCRIPTS.reconcile, [DATASET]);
    const checks = /Checks\s*:\s*(\d+)\/(\d+) passed/.exec(reconcile.output);
    if (reconcile.code !== 0) {
      const failed = checks ? Number(checks[2]) - Number(checks[1]) : undefined;
      throw new StageFailure(failed ? `${failed} value check(s) failed` : "values do not match", keyLines(reconcile.output, { pattern: /^- \[/ }), {
        advice,
      });
    }
    return `record counts and ${checks ? `${checks[1]}/${checks[2]} ` : ""}value checks match`;
  });
}

// Another sandbox: a full cleanup first when this checkout holds a load (its
// local files and saved connection belong to the old one), then sign-in.
async function switchSandbox(company) {
  const { runState, mapped } = localLoadState();
  if (runState || mapped) {
    const question = `A full cleanup comes first: it deletes this checkout's local files for ${company} and the saved connection. Go ahead?`;
    if (!(await confirm(question, false))) throw new QuitWizard();
    await stage("Full cleanup", async () => {
      requireOk(await quiet(SCRIPTS.cleanup, ["--apply", "--yes"]), "could not clean up");
      return "local files and saved connection removed";
    });
  }
  await ensureCredentials({ confirmExisting: false });
  await connect();
}
