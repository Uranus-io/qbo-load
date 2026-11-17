// Will this company store a vendor in the currency it is sent in?
//
// Some companies do not. A live multicurrency load sent four vendors with
// CurrencyRef CAD or EUR and QBO created all four in USD, returning success
// (see currency-guard.mjs). The load catches that before the first
// transaction, but only after every master record has been posted — five
// thousand customers into a company that has to be abandoned anyway.
//
// Nothing readable beforehand gives it away. Preferences look identical, and
// the company's own sample vendors were numbered normally; the tell only
// appeared on the vendors the load CREATED, which were numbered from
// 200000001 while every other entity counted up from the sample data. So the
// only way to know is to create one foreign vendor and read it back. That is
// what this does, and then it makes the probe vendor inactive, which also
// keeps it out of `npm run counts` (QBO's queries return active records only).
//
// Run it before `npm run counts` and `npm run load`. It changes the company in
// two ways: it adds the probe currency if missing (the load would add it
// anyway) and leaves one inactive vendor behind.
//
// Usage:
//   node probe-currency.mjs                 probe with CAD
//   node probe-currency.mjs --currency=EUR  probe with another currency
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureCurrencies } from "./company-setup.mjs";
import { describeCapabilities, readPreferences } from "./preferences.mjs";
import { queryAll } from "./qbo-query.mjs";
import { createQboClient } from "../qbo-client.mjs";

// Every company seen to drop CurrencyRef issued new vendor Ids from
// 200000001; every company that kept it numbered vendors in sequence with its
// other records. Two companies is a warning sign, not a law, so the Id is
// checked alongside the currency rather than instead of it.
export const SUSPECT_ID_FLOOR = 200000000;

// No colons in the name: QBO reads ":" as the parent:child separator and
// rejects "ZZ Currency Probe CAD 2026-09-25T09:51:51" with 6080 "No name
// provided", although DisplayName is plainly set.
export function probeVendorBody(currency, stamp) {
  return {
    DisplayName: `ZZ Currency Probe ${currency} ${String(stamp).replace(/:/g, "")}`,
    CurrencyRef: { value: currency },
  };
}

// The verdict, from what was sent and what QBO holds. Pure, so the rule can
// be tested without a company.
export function judgeProbe({ expected, created, existingIds }) {
  const suspectExisting = existingIds.filter((id) => Number(id) >= SUSPECT_ID_FLOOR);
  const actual = created.CurrencyRef?.value;
  const checks = [
    {
      label: "existing vendors are numbered in sequence",
      ok: suspectExisting.length === 0,
      detail: suspectExisting.length
        ? `${suspectExisting.length} of ${existingIds.length} have an Id of ${SUSPECT_ID_FLOOR + 1} or more`
        : `${existingIds.length} vendor(s), none at ${SUSPECT_ID_FLOOR + 1} or more`,
    },
    {
      label: "probe vendor kept its currency",
      ok: actual === expected,
      detail: `sent ${expected}, QBO holds ${actual ?? "none"}`,
    },
    {
      label: "probe vendor Id is in sequence",
      ok: Number(created.Id) < SUSPECT_ID_FLOOR,
      detail: `Id ${created.Id}`,
    },
  ];
  return { ok: checks.every((c) => c.ok), checks };
}

function batchCreate(qb, entity, body) {
  return new Promise((resolve, reject) => {
    qb.batch([{ bId: "probe", operation: "create", [entity]: body }], (err, response) => {
      if (err) return reject(err);
      const item = response?.BatchItemResponse?.[0];
      if (item?.[entity]?.Id) return resolve(item[entity]);
      const fault = item?.Fault?.Error?.[0];
      reject(new Error(fault ? `${fault.Message}: ${fault.Detail}` : `no ${entity}.Id in batch response`));
    });
  });
}

export async function runProbe(qb, { currency = "CAD", stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, ""), log = () => {} } = {}) {
  const caps = describeCapabilities(await readPreferences(qb));
  if (!caps.multiCurrency) {
    throw new Error(
      "Multicurrency is OFF in this company, so there is nothing to probe. It is permanent once on; " +
      "see README.md, Multicurrency, before turning it on."
    );
  }
  if (currency === caps.homeCurrency) {
    throw new Error(`${currency} is this company's home currency; probe with a foreign one (--currency=CAD).`);
  }

  // Inactive vendors too, so a probe left by an earlier run is counted.
  const existing = await queryAll(qb, "Vendor", { where: "Active IN (true, false)" });

  // QBO rejects a CurrencyRef the company does not hold, which would read as
  // a failed probe rather than the question being asked.
  const currencies = await ensureCurrencies(qb, [{ code: currency, name: currency }], {
    post: (resource, body) => qb.post(resource, body),
    log,
  });
  if (currencies.failed.length) {
    throw new Error(`Could not add ${currency} to the company: ${currencies.failed[0].error}`);
  }
  if (currencies.added.length) log(`[probe] added ${currency} to the company`);

  // Through the Batch API, as the load sends vendors: the failure was seen on
  // batch creates, and a probe down a different path would prove less.
  const sent = await batchCreate(qb, "Vendor", probeVendorBody(currency, stamp));
  const response = await qb.query(`select * from Vendor where Id = '${sent.Id}'`);
  const created = response?.QueryResponse?.Vendor?.[0] || sent;
  log(`[probe] created vendor "${created.DisplayName}" (Id ${created.Id})`);

  let deactivated = true;
  try {
    await qb.post("vendor", { Id: created.Id, SyncToken: created.SyncToken, sparse: true, Active: false });
  } catch (error) {
    deactivated = false;
    log(`[probe] could not make the probe vendor inactive: ${error.message}`);
  }

  return {
    ...judgeProbe({ expected: currency, created, existingIds: existing.map((v) => v.Id) }),
    created,
    deactivated,
    homeCurrency: caps.homeCurrency,
  };
}

async function main() {
  const flag = process.argv.find((arg) => arg.startsWith("--currency="));
  const currency = (flag ? flag.slice("--currency=".length) : "CAD").trim().toUpperCase();
  const qb = createQboClient();
  console.log(`Company ${qb.config.realmId} (${qb.config.environment}) — probing with one ${currency} vendor\n`);

  const result = await runProbe(qb, { currency, log: (line) => console.log(line) });
  console.log("");
  const width = Math.max(...result.checks.map((c) => c.label.length));
  for (const check of result.checks) {
    console.log(`${check.ok ? "PASS" : "FAIL"}  ${check.label.padEnd(width)} ${check.detail}`);
  }
  console.log(
    result.deactivated
      ? `\nThe probe vendor is now inactive (Id ${result.created.Id}).`
      : `\nMake the probe vendor inactive in QBO by hand (Id ${result.created.Id}).`
  );

  if (result.ok) {
    console.log("This company stores foreign vendors correctly. Next: npm run counts, then npm run load.");
    return;
  }
  console.log(
    "\nDo not load a multicurrency workbook into this company: its foreign vendors would land in " +
    `${result.homeCurrency || "the home currency"} and every transaction against them with them. ` +
    "Use a different sandbox company and probe it first."
  );
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
