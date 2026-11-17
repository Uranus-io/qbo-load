// The "Other tools" menu: the commands a guided run does not need on its way
// through, one at a time.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { DATA_DIR, REPO_ROOT, RUN_STATE_PATH, SCRIPTS, datasetRef, env, readJson } from "./context.mjs";
import { choose, confirm, run } from "./ui.mjs";

export async function otherTools() {
  const realm = env().QUICKBOOKS_REALM_ID;
  const tool = await choose("Other tools", [
    { label: "List records not yet loaded", value: "worklist" },
    { label: "Check company settings", value: "preferences" },
    { label: "Preview exchange-rate repairs", value: "rates" },
    { label: "Explain account-count differences", value: "explain" },
    { label: "Clean up local files", value: "cleanup-local", hint: "keeps the connection; preview first" },
    { label: "Full cleanup", value: "cleanup-full", hint: "local files and the connection; preview first" },
    { label: `Disconnect from company ${realm}`, value: "disconnect" },
    { label: "Run automated tests", value: "test" },
    { label: "Back", value: "back" },
  ], 8);
  const dataset = datasetRef(readJson(RUN_STATE_PATH)?.dataset?.name);
  const ds = dataset && existsSync(path.join(DATA_DIR, dataset)) ? [`--dataset=${dataset}`] : [];
  switch (tool) {
    case "worklist":
      await run(SCRIPTS.worklist, ds);
      break;
    case "preferences":
      await run(SCRIPTS.preferences, ds);
      break;
    case "rates":
      if ((await run(SCRIPTS.repairRates, ds)) === 0 && (await confirm("Apply these corrections in QBO?", false))) {
        await run(SCRIPTS.repairRates, [...ds, "--apply"]);
      }
      break;
    case "explain":
      await run(SCRIPTS.counts, [...ds, "--explain=Account"]);
      break;
    case "cleanup-local":
      await run(SCRIPTS.cleanup, ["--keep-connection"]);
      if (await confirm("Delete these local files? (QBO records are not touched; the connection stays)", false)) {
        await run(SCRIPTS.cleanup, ["--apply", "--yes", "--keep-connection"]);
      }
      break;
    case "cleanup-full":
      await run(SCRIPTS.cleanup);
      if (await confirm("Delete these local files and the connection? (QBO records are not touched; you will need to reconnect)", false)) {
        await run(SCRIPTS.cleanup, ["--apply", "--yes"]);
      }
      break;
    case "disconnect":
      if (await confirm("Revoke the connection? Local load state is kept.", false)) await run(SCRIPTS.disconnect);
      break;
    case "test":
      await new Promise((resolve) => {
        spawn(process.execPath, ["--test"], { cwd: REPO_ROOT, stdio: "inherit" }).on("exit", resolve);
      });
      break;
  }
}
