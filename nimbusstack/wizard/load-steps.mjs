// The guided steps of a full load from `npm start`: checks, settings, the load
// itself, and its verification.
import { existsSync } from "node:fs";
import path from "node:path";
import { DEFAULT_DATASET } from "../full-load/dataset-path.mjs";
import { formatFeatures, isHomeCurrency } from "../full-load/dataset-features.mjs";
import {
  DATA_DIR,
  SCRIPTS,
  datasetRef,
  env,
  inspectDataset,
  listDatasets,
  localLoadState,
} from "./context.mjs";
import { QuitWizard, bold, choose, confirm, dim, green, heading, pause, red, run, step, yellow } from "./ui.mjs";

export async function pickDataset(preferred) {
  const names = listDatasets();
  if (!names.length) throw new Error(`No .xlsx workbooks found in ${DATA_DIR}.`);
  const options = names.map((name) => {
    const { features } = inspectDataset(name);
    return { label: name, value: name, hint: formatFeatures(features) };
  });
  const defaultIndex = Math.max(0, names.indexOf(preferred ?? DEFAULT_DATASET));
  return choose("Which workbook do you want to load?", options, defaultIndex);
}

export async function ensureMulticurrencyEnabled() {
  heading("Multicurrency");
  console.log(
    "This workbook needs a company with USD home currency and multicurrency turned on.\n" +
    `In QBO: ${bold("Settings ⚙ → Account and settings → Advanced → Currency → Multicurrency: On")}.\n` +
    yellow("Turning multicurrency on is permanent for that company. BulkFlow will not do it for you.")
  );
  while (!(await confirm("Is multicurrency on in this company?", false))) {
    await pause("Turn it on in QBO, then press Enter (Ctrl+C to quit).");
  }
}

export async function ensurePreferences(dataset) {
  heading("Company settings");
  for (;;) {
    if ((await run(SCRIPTS.preferences, [`--dataset=${dataset}`])) === 0) {
      console.log(green("✔ Company settings"));
      return;
    }
    const next = await choose("The settings check did not pass (see above). What next?", [
      { label: "Let BulkFlow turn them on", value: "enable", hint: "uses the QBO API" },
      { label: "I'll turn them on in QBO myself, then recheck", value: "manual" },
      { label: "Continue anyway", value: "skip" },
      { label: "Quit", value: "quit" },
    ]);
    if (next === "quit") throw new QuitWizard();
    if (next === "skip") return;
    if (next === "enable") {
      if ((await run(SCRIPTS.preferences, [`--dataset=${dataset}`, "--enable"])) === 0) return;
      console.log(yellow("QBO rejected part of the change. Enable the remaining settings in its UI."));
    }
    console.log(
      "Turn on class tracking (per transaction line) and location tracking under\n" +
      `${bold("Settings ⚙ → Account and settings → Advanced → Categories")}; inventory workbooks also need\n` +
      `${bold("Sales → Products and services → Track inventory quantity on hand")}.`
    );
    await pause("Press Enter to recheck.");
  }
}

export async function probeCurrencies(features, foreignVendors) {
  heading("Probe multicurrency");
  const foreign = features.currencies.filter((code) => !isHomeCurrency(features, code));
  console.log(
    `Each probe creates one inactive test vendor in ${foreign.join(" and ")} to see whether this sandbox keeps its currency.`
  );
  const failed = [];
  for (const currency of foreign) {
    if ((await run(SCRIPTS.probe, [`--currency=${currency}`])) !== 0) failed.push(currency);
  }
  if (!failed.length) {
    console.log(green("✔ This company stores foreign vendors correctly."));
    return;
  }

  console.log(red(`\nThe ${failed.join("/")} probe failed. Check the reason above.`));
  console.log(
    "If QBO stored the vendor in USD, either use another sandbox, or create these vendors in QBO by hand\n" +
    "(exact display name and currency, active, opening balance blank). The loader fills in the rest.\n"
  );
  const width = Math.max(...foreignVendors.map((vendor) => vendor.name.length), 10);
  for (const vendor of foreignVendors) console.log(`    ${vendor.name.padEnd(width)}  ${vendor.currency}`);
  const next = await choose("What next?", [
    { label: "I've created the vendors above by hand — continue", value: "continue" },
    { label: "Quit (switch to another sandbox and run npm start again)", value: "quit" },
  ], 1);
  if (next === "quit") throw new QuitWizard();
}

// A load into a company that already holds this workbook's transactions,
// unknown to the ID map, creates every one of them again. See check-existing.
export async function checkNothingLoadedTwice(dataset) {
  heading("Check the company has none of these transactions yet");
  for (;;) {
    const code = await run(SCRIPTS.checkExisting, [`--dataset=${dataset}`]);
    if (code === 0) {
      console.log(green("✔ None of this workbook's transactions are in the company yet"));
      return;
    }
    const options = code === 2
      ? [
          { label: "Quit (load into a sandbox with no earlier load)", value: "quit" },
          { label: "Continue anyway", value: "skip", hint: "creates those transactions a second time" },
        ]
      : [
          { label: "Retry", value: "retry" },
          { label: "Continue without this check", value: "skip" },
          { label: "Quit", value: "quit" },
        ];
    const next = await choose(
      code === 2 ? "This company already holds some of these transactions (see above)." : "The check could not run (see above).",
      options
    );
    if (next === "quit") throw new QuitWizard();
    if (next === "skip") return;
  }
}

export async function captureBaseline(dataset, { fresh }) {
  const { hasBaseline, baseline } = localLoadState();
  const args = [`--dataset=${dataset}`];
  if (hasBaseline && fresh) {
    console.log(yellow(`\nA counts baseline from ${baseline?.capturedAt ?? "an earlier run"} already exists.`));
    if (await confirm("Recapture it? Only do this if nothing has been loaded into this company since.", false)) {
      args.push("--force");
    }
  }
  await step("Capture record counts before loading", SCRIPTS.counts, args);
}

// `question` replaces the default confirmation; `confirmFirst: false` skips
// it, for a path that has already asked.
export async function loadAndVerify(dataset, { confirmFirst = true, question } = {}) {
  const realm = env().QUICKBOOKS_REALM_ID;
  if (confirmFirst && !(await confirm(question ?? `\nLoad ${bold(dataset)} into company ${bold(realm)} now?`, true))) {
    throw new QuitWizard();
  }

  heading("Load");
  for (;;) {
    if ((await run(SCRIPTS.load, [`--dataset=${dataset}`])) === 0) {
      console.log(green("✔ Load finished"));
      break;
    }
    console.log(
      red("✘ The load stopped or reported failures.") +
      dim("\n  Details: nimbusstack/full-load/faults.json and load-warnings.json." +
        "\n  Successful records are checkpointed, so a retry resumes where it left off.")
    );
    const next = await choose("What next?", [
      { label: "Resume the load", value: "retry", hint: "after fixing the issue" },
      { label: "Verify what was loaded so far", value: "verify" },
      { label: "Quit (run the same command later to resume)", value: "quit" },
    ]);
    if (next === "quit") throw new QuitWizard();
    if (next === "verify") break;
  }
  return verify(dataset);
}

export async function verify(dataset) {
  const countsOk = await step("Compare record counts", SCRIPTS.counts, [`--dataset=${dataset}`, "--compare"]);
  const reconcileOk = await step("Reconcile stored values and totals", SCRIPTS.reconcile, [`--dataset=${dataset}`]);
  heading("Summary");
  console.log(`${countsOk ? green("✔") : red("✘")} Record counts`);
  console.log(`${reconcileOk ? green("✔") : red("✘")} Values and financial totals`);
  if (!countsOk) {
    console.log(dim("If only account counts differ, QBO may have added its own default accounts — see\n" +
      "  npm run counts -- --explain=Account"));
  }
  if (countsOk && reconcileOk) console.log(green(bold("\nAll done. The sandbox matches the workbook.")));
  return countsOk && reconcileOk;
}

export async function freshLoad() {
  const dataset = await pickDataset();
  const { features, foreignVendors } = inspectDataset(dataset);
  console.log(`\n${bold(dataset)} — ${formatFeatures(features)}`);
  const ds = `--dataset=${dataset}`;

  heading("Dates (optional)");
  console.log("Shifting moves the workbook's dates so the latest one is on or before today. It edits the\n" +
    "workbook (keeping an .original.xlsx copy), not any QBO records, so do it before loading.");
  if (await confirm("Shift the dates?", false)) {
    if ((await run(SCRIPTS.shiftDates, [ds, "--anchor=latest", "--dry-run"])) === 0 &&
        (await confirm("Apply this shift to the workbook?", true))) {
      await step("Shift dates", SCRIPTS.shiftDates, [ds, "--anchor=latest"]);
    }
  }

  if (features.multiCurrency) await ensureMulticurrencyEnabled();
  await step("Validate schema and references", SCRIPTS.validate, [ds]);
  await step("Check workbook financial totals", SCRIPTS.check, [ds]);
  await ensurePreferences(dataset);
  if (features.multiCurrency) await probeCurrencies(features, foreignVendors);
  await step("Dry run (build payloads, no QBO calls)", SCRIPTS.load, [ds, "--dry-run"]);
  await checkNothingLoadedTwice(dataset);
  await captureBaseline(dataset, { fresh: true });
  await loadAndVerify(dataset);
}

export async function resumeLoad(runState) {
  let dataset = datasetRef(runState?.dataset?.name);
  if (!dataset || !existsSync(path.join(DATA_DIR, dataset))) {
    console.log(yellow(`The workbook this load used${dataset ? ` (${dataset})` : ""} is not in data/. Pick the same one.`));
    dataset = await pickDataset();
  }
  console.log(`\nResuming ${bold(dataset)}.`);
  if (!localLoadState().hasBaseline) await captureBaseline(dataset, { fresh: false });
  await loadAndVerify(dataset);
}
