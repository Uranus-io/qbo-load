// The Advanced path (npm run advanced): one of the four full workbooks, either
// on top of the starter dataset in the sandbox the Basic path loaded, or into a
// sandbox of its own.
//
// On top of the starter, three things differ from a fresh load:
//   - the workbook must hold every starter record unchanged. Checked here before
//     anything else, and again by the loader before it writes anything.
//   - its dates are shifted onto the starter's calendar rather than onto today,
//     so the records the two share sit on the same dates.
//   - the record-count baseline is the one taken before the starter load, so
//     the final count check covers both loads.
import path from "node:path";
import { STARTER_DATASET_PATH, datasetFingerprint } from "../full-load/dataset-path.mjs";
import { formatFeatures } from "../full-load/dataset-features.mjs";
import { checkExtends, timelineEnd } from "../full-load/dataset-subset.mjs";
import { STEPS } from "../full-load/steps.mjs";
import { readWorkbook } from "../full-load/xlsx-reader.mjs";
import { DATA_DIR, SCRIPTS, datasetRef, inspectDataset, isStarter, localLoadState, starterProgress } from "./context.mjs";
import { ensureWorkingConnection, switchSandbox } from "./connection.mjs";
import {
  captureBaseline,
  checkNothingLoadedTwice,
  ensureMulticurrencyEnabled,
  ensurePreferences,
  freshLoad,
  loadAndVerify,
  pickDataset,
  probeCurrencies,
  resumeLoad,
  verify,
} from "./load-steps.mjs";
import { QuitWizard, bold, chooseOrQuit, confirm, dim, green, heading, red, step, yellow } from "./ui.mjs";

export async function advancedPath() {
  heading("Advanced path: a full dataset");
  for (;;) {
    const status = await ensureWorkingConnection();
    const outcome = await advancedInto(status);
    if (outcome !== "switch") return outcome;
    await switchSandbox();
  }
}

// One attempt against the connected company. Returns "switch" to start over
// in another sandbox.
async function advancedInto(status) {
  const company = bold(status.companyName);
  const { runState, mapped } = localLoadState();
  const here = mapped > 0 && runState?.realmId === status.realmId;

  if (here && isStarter(runState.dataset?.name)) {
    const progress = starterProgress();
    if (!progress.complete) {
      console.log(
        `\nThe starter load into ${company} is not finished: ${progress.mapped} of ${progress.total} records are in.\n` +
        "A full dataset goes on top of a finished starter."
      );
      const next = await chooseOrQuit("What next?", [
        { label: "Finish the starter load", value: "resume" },
        { label: "Load a full dataset into a different sandbox", value: "switch" },
      ]);
      if (next === "resume") await resumeLoad(runState);
      return next;
    }
    console.log(`\nThe starter dataset is loaded in ${company} (${progress.mapped} records).`);
    const next = await chooseOrQuit("Where should the full dataset go?", [
      { label: `On top of the starter, in ${status.companyName}`, value: "top" },
      { label: "Into a different sandbox", value: "switch" },
    ]);
    if (next === "top") await onTopOfStarter(status, runState);
    return next;
  }

  if (here) {
    const name = runState.dataset?.name ?? "a workbook";
    console.log(`\n${company} has a load of ${name}${runState.extends ? " on top of the starter dataset" : ""}: ${mapped} records mapped.`);
    const next = await chooseOrQuit("What next?", [
      { label: "Resume / finish that load", value: "resume" },
      { label: "Verify it", value: "verify", hint: "record counts + reconcile" },
      { label: "Load a full dataset into a different sandbox", value: "switch" },
    ]);
    if (next === "resume") await resumeLoad(runState);
    if (next === "verify") await verify(datasetRef(runState.dataset?.name));
    return next;
  }

  const next = await chooseOrQuit(`Load a full dataset into ${status.companyName}?`, [
    { label: `Yes, into ${status.companyName}`, value: "here", hint: "a sandbox with no earlier load" },
    { label: "Connect a different sandbox first", value: "switch" },
  ]);
  if (next !== "here") return next;
  if (mapped > 0 || runState) {
    const owner = runState?.realmId && runState.realmId !== status.realmId ? `company ${runState.realmId}` : "an earlier run";
    console.log(
      yellow(`\nLocal load state (${mapped} mapped records) is left over from ${owner}.`) +
      "\nIt has to be cleared before a fresh load. This deletes local files only, not QBO records."
    );
    if (!(await confirm("Clear it now?", false))) throw new QuitWizard();
    await step("Clean up local files (the connection stays)", SCRIPTS.cleanup, ["--apply", "--yes", "--keep-connection"], { skippable: false });
  }
  await freshLoad();
  return next;
}

async function onTopOfStarter(status, runState) {
  const starter = readWorkbook(STARTER_DATASET_PATH);
  const stepSheets = [...new Set(STEPS.map((entry) => entry.sheet))];
  if (runState.dataset?.hash !== datasetFingerprint(starter, stepSheets).hash) {
    console.log(
      red("\nThe starter dataset on disk is not the one loaded into this sandbox: it has been rebuilt since.") +
      "\nA full dataset cannot be matched to what is in the sandbox, so load it into a different sandbox instead."
    );
    return;
  }

  let dataset;
  for (;;) {
    dataset = await pickDataset();
    heading("Check the workbook contains the starter");
    const extension = checkExtends(starter, readWorkbook(path.join(DATA_DIR, dataset)));
    if (extension.ok) {
      console.log(green(`✔ All ${extension.checked} starter records are in ${dataset}, unchanged`));
      break;
    }
    console.log(red(`✘ ${dataset} does not hold the starter dataset unchanged, so it cannot go on top of it:`));
    for (const problem of extension.problems.slice(0, 8)) console.log(dim(`  ${problem}`));
    await chooseOrQuit("What next?", [{ label: "Pick another workbook", value: "again" }]);
  }
  const { features, foreignVendors } = inspectDataset(dataset);
  console.log(`\n${bold(dataset)} — ${formatFeatures(features)}`);
  const ds = `--dataset=${dataset}`;

  heading("Dates");
  const anchor = timelineEnd(starter);
  if (anchor) {
    console.log(
      `The starter's timeline ends on ${bold(anchor)}. ${dataset} is shifted so its newest date lands there too,\n` +
      "which puts every record the two share on the same date."
    );
    if (features.multiCurrency) {
      console.log(dim(
        "This workbook moves by whole months (its exchange rates are monthly), so it lands up to a month earlier.\n" +
        "The starter's transactions keep the dates they were loaded with."
      ));
    }
    await step("Shift dates onto the starter's calendar", SCRIPTS.shiftDates, [ds, "--anchor=latest", `--today=${anchor}`]);
  } else {
    console.log(yellow("The starter dataset has no Timeline end row to line the dates up with, so they are left as they are."));
  }

  if (features.multiCurrency) await ensureMulticurrencyEnabled();
  await step("Validate schema and references", SCRIPTS.validate, [ds]);
  await step("Check workbook financial totals", SCRIPTS.check, [ds]);
  await ensurePreferences(dataset);
  if (features.multiCurrency) await probeCurrencies(features, foreignVendors);
  await step("Dry run (build payloads, no QBO calls)", SCRIPTS.load, [ds, "--dry-run"]);
  await checkNothingLoadedTwice(dataset);

  if (localLoadState().hasBaseline) {
    console.log(dim("\nKeeping the record-count baseline taken before the starter load, so the final count check covers both loads."));
  } else {
    console.log(yellow(
      "\nThe record-count baseline from before the starter load is gone. A new one counts the starter's records as\n" +
      "already there, so the final count check will report them as not created."
    ));
    await captureBaseline(dataset, { fresh: false });
  }
  await loadAndVerify(dataset, {
    question: `\nLoad ${bold(dataset)} on top of the starter in ${bold(status.companyName)} (realm ${status.realmId})?`,
  });
}
