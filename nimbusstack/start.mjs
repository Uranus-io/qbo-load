// Guided, single-command walkthrough of the README.
//
//   npm start            the full menu
//   npm run status       test the QuickBooks connection, and connect if there is none
//   npm run basic        the Basic path: the starter dataset, one line per stage
//
// Every step is still its own npm script; this only decides which ones to run,
// in what order, with which --dataset, and asks the questions the README
// otherwise leaves to the reader. Each step runs as a child process, so its
// output and any prompts of its own appear as usual — except in the Basic
// path, which logs that output and shows one line per stage. Nothing here
// talks to QBO directly. The pieces live in wizard/.
import { advancedPath } from "./wizard/advanced.mjs";
import { basicPath } from "./wizard/basic.mjs";
import { ensureConnection, ensureCredentials, testConnection } from "./wizard/connection.mjs";
import { datasetRef, env, isStarter, localLoadState, starterProgress } from "./wizard/context.mjs";
import { freshLoad, pickDataset, resumeLoad, verify } from "./wizard/load-steps.mjs";
import { otherTools } from "./wizard/tools.mjs";
import { QuitWizard, bold, choose, cyan, dim, red } from "./wizard/ui.mjs";

function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) {
    console.error(red(`Node.js 20+ is required; this is ${process.versions.node}.`));
    process.exit(1);
  }
}

async function mainMenu() {
  for (;;) {
    const realm = env().QUICKBOOKS_REALM_ID;
    if (!realm) return; // disconnected or cleared from Other tools
    const { runState, mapped } = localLoadState();
    const inProgress = mapped > 0 && runState?.realmId === realm;
    const options = [];
    if (inProgress && isStarter(runState.dataset?.name)) {
      const progress = starterProgress();
      options.push(
        progress.complete
          ? { label: "Verify the starter load", value: "verify", hint: "record counts + reconcile" }
          : { label: "Resume the starter load", value: "basic", hint: `${progress.mapped}/${progress.total} records in` }
      );
    } else if (inProgress) {
      options.push(
        { label: `Resume / finish the load of ${runState.dataset?.name ?? "the workbook"}`, value: "resume", hint: `${mapped} records mapped` },
        { label: "Verify the load", value: "verify", hint: "record counts + reconcile" }
      );
    } else {
      options.push(
        { label: "Load a workbook into this sandbox", value: "fresh", hint: "guided, start to finish" },
        { label: "Basic: load the starter dataset", value: "basic", hint: `${starterProgress().total} records, one command` }
      );
    }
    options.push(
      { label: "Test connection", value: "status" },
      { label: "Other tools", value: "tools" },
      { label: "Quit", value: "quit" }
    );
    const action = await choose(`What would you like to do in company ${realm}?`, options);
    if (action === "quit") return;
    if (action === "tools") {
      await otherTools();
      continue;
    }
    if (action === "status") {
      await testConnection();
      continue;
    }
    if (action === "fresh") await freshLoad();
    if (action === "basic") await basicPath();
    if (action === "resume") await resumeLoad(runState);
    if (action === "verify") await verify(datasetRef(runState.dataset?.name) ?? (await pickDataset()));
    // A load or verification is the end of the walkthrough, so close on that
    // rather than dropping back into the full menu.
    const next = await choose("That's the end of this run.", [
      { label: "Quit", value: "quit" },
      { label: "Do something else…", value: "more", hint: "resume, verify, other tools" },
    ]);
    if (next === "quit") return;
  }
}

const MODES = {
  "--status": { title: "test the QuickBooks connection", run: testConnection },
  // Not offered yet: no npm script, menu entry or document points here.
  "--advanced": { title: "load a full dataset into a sandbox", run: advancedPath },
};

async function main() {
  checkNode();
  const args = process.argv.slice(2);
  // The Basic path reports in its own few lines, from its title to its end.
  if (args.includes("--basic")) return basicPath();
  const mode = MODES[args.find((arg) => arg in MODES)];
  console.log(bold(cyan("\nQBO BulkFlow")) + dim(`  — ${mode?.title ?? "load an Excel dataset into a QuickBooks Online sandbox"}`));
  try {
    if (mode) {
      await mode.run();
    } else {
      await ensureCredentials();
      await ensureConnection();
      await mainMenu();
    }
  } catch (error) {
    if (!(error instanceof QuitWizard)) throw error;
  }
  console.log(dim("\nBye. Run the same command any time to continue."));
}

main().catch((error) => {
  console.error(red(error.message));
  process.exit(1);
});
