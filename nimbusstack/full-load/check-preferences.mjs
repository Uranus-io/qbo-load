// Reports whether the connected QBO company is configured to store the class
// and location values this dataset carries, and to accept the Inventory
// items it holds — before a load, not after.
//
// QBO accepts ClassRef and DepartmentRef on a company that tracks neither,
// returns success, and stores nothing. It rejects an Inventory item on a
// company that does not track quantity on hand, and every invoice line
// referencing that item then fails to build. Running this first turns a
// silent 16,000-record data loss into a ten-second check.
//
// This reads the workbook, unlike the other QBO-only commands: whether the
// inventory preference is REQUIRED depends on whether the dataset has any
// Inventory rows to load.
//
// Usage:
//   node check-preferences.mjs          report only (no changes)
//   node check-preferences.mjs --enable turn the required settings on
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkbook } from "./xlsx-reader.mjs";
import { detectFeatures, formatFeatures } from "./dataset-features.mjs";
import { resolveDatasetOrExit } from "./dataset-path.mjs";
import {
  describeCapabilities,
  enableTracking,
  formatCapabilities,
  missingRequirements,
  PreferencesNotWritableError,
  readPreferences,
  UI_INSTRUCTIONS,
} from "./preferences.mjs";
import { createQboClient } from "../qbo-client.mjs";

async function main() {
  const enable = process.argv.includes("--enable");
  const wb = readWorkbook(resolveDatasetOrExit());
  const features = detectFeatures(wb);
  const needsInventory = features.inventory;
  const prefsOptions = {
    needsInventory,
    needsMultiCurrency: features.multiCurrency,
    homeCurrency: features.homeCurrency,
  };
  const qb = createQboClient();
  const prefs = await readPreferences(qb);
  let caps = describeCapabilities(prefs);

  console.log(`Company ${qb.config.realmId} (${qb.config.environment})`);
  console.log(`  ${formatCapabilities(caps)}`);
  console.log(`  dataset: ${formatFeatures(features)}`);

  let unmet = missingRequirements(caps, prefsOptions);
  let apiRefused = false;
  if (unmet.length && enable) {
    console.log(`\nEnabling class (per line), location${needsInventory ? " and inventory" : ""} tracking ...`);
    try {
      caps = await enableTracking(qb, prefs, { needsInventory });
      console.log(`  ${formatCapabilities(caps)}`);
      unmet = missingRequirements(caps, prefsOptions);
    } catch (error) {
      if (!(error instanceof PreferencesNotWritableError)) throw error;
      // Some companies only allow these settings to be changed in the UI.
      // Say so plainly instead of surfacing a raw validation fault.
      apiRefused = true;
      console.log(`  ${error.message.split("\n")[0]}`);
    }
  }

  if (!unmet.length) {
    console.log(
      "\nReady to load: class and location values will be stored" +
      (needsInventory ? ", and Inventory items will be accepted" : "") + "."
    );
    return;
  }

  console.log("");
  for (const item of unmet) {
    console.log(`MISSING  ${item.field}`);
    console.log(`         ${item.impact}`);
    console.log(`         Enable in: ${item.uiPath}`);
  }
  if (enable || apiRefused) {
    console.log(`\n${UI_INSTRUCTIONS}`);
  } else {
    console.log("\nRe-run with --enable to turn these on, or set them in the QBO UI.");
  }
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
