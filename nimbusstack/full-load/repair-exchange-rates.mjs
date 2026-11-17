// Corrects the exchange rate on records already in QBO.
//
// WHY THIS EXISTS: a record can be created in the right currency at the wrong
// rate, and nothing about it looks wrong afterwards. Its face value is
// correct, its currency is correct, every amount check passes — only the
// company's home-currency figures move, and only by the difference between
// the rate QBO used and the rate it should have.
//
// That happened on the first live multicurrency load. Six expenses were
// written as USD in the workbook but billed to CAD and EUR vendors; QBO takes
// a Purchase's currency from the vendor, so it stored them as CAD and EUR —
// and because the payload carried no ExchangeRate (the workbook thought they
// were home currency, which needs none), QBO defaulted the rate to 1. The
// result books 2,645.00 USD of expense where 2,044.27 is correct.
//
// The workbook and the builders are fixed, so a fresh load creates these
// correctly. This is for the records that already exist.
//
// It only ever changes ExchangeRate, only on records whose rate actually
// disagrees with the workbook, and it re-reads every record afterwards to
// prove the change stuck — a 200 from QBO is not evidence that anything was
// stored, which is the lesson this whole tool exists to encode.
//
// Usage:
//   node repair-exchange-rates.mjs              report what would change
//   node repair-exchange-rates.mjs --apply      perform the updates
//   node repair-exchange-rates.mjs --only=20_Expenses
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { resolveDatasetOrExit } from "./dataset-path.mjs";
import { detectFeatures, monthRateLookup, partyCurrencyIndex } from "./dataset-features.mjs";
import { createLimiter, withBackoff, withRequestId } from "./rate-limiter.mjs";
import { queryAll } from "./qbo-query.mjs";
import { createQboClient } from "../qbo-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const ALLOW_PRODUCTION = args.includes("--allow-production");
const ONLY = args.find((a) => a.startsWith("--only="))?.slice("--only=".length)?.split(",");
const ID_MAP_ARG = args.find((a) => a.startsWith("--id-map="))?.slice("--id-map=".length);
const ID_MAP_PATH = ID_MAP_ARG ? path.resolve(ID_MAP_ARG) : path.join(__dirname, "..", "id_map.json");

// Sheets that can carry a rate, and the QBO resource each posts to. The id
// map records the entity type, so the resource is derived from that rather
// than from a second list that could drift. 09_Estimates carries no
// ExchangeRate column and is handled in expectedRates instead.
const RATED_SHEETS = [
  "11_Invoices", "13_CreditMemos", "15_Payments", "16_SalesReceipts",
  "17_Bills", "19_BillPayments", "20_Expenses", "23_PurchaseOrders",
  "25_VendorCredits", "29_Transfers", "30_CreditCardPayments", "31_RefundReceipts",
];

// CreditCardPayment is the one entity whose names differ three ways: it posts
// to /creditcardpayment, the id map calls it CreditCardPayment, and the query
// language knows it only as CreditCardPaymentTxn.
const RESOURCE_FOR = { CreditCardPayment: "creditcardpayment" };
const QUERY_NAME_FOR = { CreditCardPayment: "CreditCardPaymentTxn" };
const resourceOf = (type) => RESOURCE_FOR[type] || String(type).toLowerCase();
const queryNameOf = (type) => QUERY_NAME_FOR[type] || type;

function loadIdMap() {
  try {
    return JSON.parse(readFileSync(ID_MAP_PATH, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`No ID map at ${ID_MAP_PATH}. Run a load first.`);
    throw error;
  }
}

// Every foreign record and the rate it should hold. Most sheets state it in
// an ExchangeRate column. 09_Estimates states neither currency nor rate: an
// estimate is in its customer's currency at its month's rate from
// 01B_ExchangeRates, which is what the loader now sends — and what the
// estimates of an earlier load lack, since QBO stored every one at rate 1.
export function expectedRates(wb, features) {
  const out = [];
  for (const sheet of RATED_SHEETS) {
    if (ONLY && !ONLY.includes(sheet)) continue;
    const raw = wb?.[sheet];
    if (!raw?.length || !raw[0].includes("ExchangeRate")) continue;
    for (const row of sheetToObjects(raw)) {
      const code = String(row.CurrencyRef || "").trim();
      // A home-currency record has no rate to be wrong about.
      if (!code || code === features.homeCurrency) continue;
      out.push({ sheet, row, code, expected: Number(row.ExchangeRate) });
    }
  }
  if (!ONLY || ONLY.includes("09_Estimates")) {
    const party = partyCurrencyIndex(wb);
    const rateFor = monthRateLookup(wb);
    for (const row of wb?.["09_Estimates"] ? sheetToObjects(wb["09_Estimates"]) : []) {
      const code = String(row.CurrencyRef || party.get(row.CustomerRef) || "").trim();
      if (!code || code === features.homeCurrency) continue;
      const stated = String(row.ExchangeRate ?? "").trim();
      out.push({ sheet: "09_Estimates", row, code, expected: Number(stated || rateFor(code, row.TxnDate)) });
    }
  }
  return out.filter((entry) => Number.isFinite(entry.expected) && entry.expected > 0);
}

// Every mapped record whose workbook rate disagrees with what QBO holds.
// Pure over already-fetched data so the decision is testable without a
// network: `fetched` maps ExternalId -> the QBO entity.
export function planRepairs(wb, idMap, features, fetched) {
  const repairs = [];
  for (const { sheet, row, code, expected } of expectedRates(wb, features)) {
    const entry = idMap[row.ExternalId];
    const record = fetched?.get(row.ExternalId);
    if (!entry || !record) continue;

    const actual = Number(record.ExchangeRate);
    // Rates are quoted to four places; anything closer is the same rate.
    if (Number.isFinite(actual) && Math.abs(actual - expected) <= 0.00005) continue;

    repairs.push({
      sheet,
      externalId: row.ExternalId,
      type: entry.type,
      qboId: String(entry.qbo_id),
      currency: code,
      from: Number.isFinite(actual) ? actual : undefined,
      to: expected,
      syncToken: record.SyncToken,
      record,
    });
  }
  return repairs;
}

// QBO validates every property in an update payload, so the narrowest
// possible request is tried first — the same escalation preferences.mjs uses
// for the tracking flags, and for the same reason: a sparse update is
// accepted by most companies and rejected by some, and a full echo-back is
// rejected by most and accepted by some.
const ENVELOPE_ONLY = ["domain", "sparse", "MetaData", "time"];

function updateBodies(repair) {
  const sparse = {
    Id: repair.qboId,
    SyncToken: repair.syncToken,
    sparse: true,
    ExchangeRate: repair.to,
  };
  const full = { ...repair.record };
  for (const key of ENVELOPE_ONLY) delete full[key];
  full.ExchangeRate = repair.to;
  return [
    { label: "sparse", body: sparse },
    { label: "full", body: full },
  ];
}

async function applyRepair(qb, repair, post) {
  const resource = resourceOf(repair.type);
  const failures = [];
  for (const attempt of updateBodies(repair)) {
    try {
      await post(resource, attempt.body);
    } catch (error) {
      failures.push(`${attempt.label}: ${error.message}`);
      continue;
    }
    // Verify against a fresh read. A 200 does not prove the rate stuck.
    const reread = await qb.get(`${resource}/${repair.qboId}`);
    const stored = Number(reread?.[repair.type]?.ExchangeRate);
    if (Number.isFinite(stored) && Math.abs(stored - repair.to) <= 0.00005) return { ok: true, stored };
    failures.push(`${attempt.label}: accepted but QBO still holds ${stored}`);
  }
  return { ok: false, error: failures.join("; ") };
}

async function main() {
  const wb = readWorkbook(resolveDatasetOrExit());
  const features = detectFeatures(wb);
  if (!features.multiCurrency) {
    console.log("This dataset is single-currency — nothing here can have a wrong exchange rate.");
    return;
  }

  const idMap = loadIdMap();
  const qb = createQboClient();
  if (qb.config.environment === "production" && !ALLOW_PRODUCTION) {
    throw new Error("Refusing to modify a production QBO company. Use a sandbox, or pass --allow-production.");
  }
  console.log(`Realm ${qb.config.realmId} (${qb.config.environment})`);
  console.log(`Home currency ${features.homeCurrency}; checking ${features.currencies.filter((c) => c !== features.homeCurrency).join(", ")}\n`);

  const limiter = createLimiter({ maxConcurrent: 3, maxPerMinute: 80 });
  // Reads are idempotent; the writes below are not, so a throttled one is
  // re-sent under its own requestid. See withRequestId.
  const post = (resource, body) =>
    limiter(() => withRequestId((requestId) => qb.post(resource, body, { requestId }), { retries: 5, baseDelayMs: 2000 }));

  // Which records could have a rate at all, and which entity types they live
  // in. Reading them one GET at a time would be ~1,560 requests against a
  // throttle of 80/minute; one paged query per TYPE is five requests, which
  // is what reconcile-postload already does for the same data.
  const wanted = new Map();          // ExternalId -> id map entry
  const typesNeeded = new Set();
  for (const { row } of expectedRates(wb, features)) {
    const entry = idMap[row.ExternalId];
    if (!entry) continue;
    wanted.set(row.ExternalId, entry);
    typesNeeded.add(entry.type);
  }
  if (!wanted.size) {
    console.log("No mapped foreign-currency records to inspect.");
    return;
  }

  const byTypeAndId = new Map();
  for (const type of typesNeeded) {
    process.stdout.write(`  reading ${type} ...`);
    const records = await limiter(() =>
      withBackoff(() => queryAll(qb, queryNameOf(type)), { retries: 5, baseDelayMs: 1000, idempotent: true })
    );
    byTypeAndId.set(type, new Map(records.map((r) => [String(r.Id), r])));
    process.stdout.write(` ${records.length}\n`);
  }

  const fetched = new Map();
  for (const [externalId, entry] of wanted) {
    const record = byTypeAndId.get(entry.type)?.get(String(entry.qbo_id));
    if (record) fetched.set(externalId, record);
  }
  console.log(`\n${fetched.size}/${wanted.size} foreign record(s) read.\n`);

  const repairs = planRepairs(wb, idMap, features, fetched);
  if (!repairs.length) {
    console.log("Every foreign record already holds the rate the workbook specifies.");
    return;
  }

  console.log(`${repairs.length} record(s) hold a different rate:\n`);
  for (const r of repairs) {
    console.log(`  ${r.sheet} ${r.externalId} (${r.type} ${r.qboId}) ${r.currency}: ${r.from ?? "none"} -> ${r.to}`);
  }

  if (!APPLY) {
    console.log("\nReport only. Re-run with --apply to correct them.");
    return;
  }

  console.log("\nApplying ...");
  let fixed = 0;
  const failed = [];
  for (const repair of repairs) {
    const result = await applyRepair(qb, repair, post);
    if (result.ok) {
      fixed++;
      console.log(`  ok    ${repair.externalId} now holds ${result.stored}`);
    } else {
      failed.push(repair.externalId);
      console.log(`  FAIL  ${repair.externalId}: ${result.error}`);
    }
  }
  console.log(`\n${fixed}/${repairs.length} corrected.`);
  if (failed.length) {
    console.log(
      `Not corrected: ${failed.join(", ")}.\n` +
      "QBO may not permit an exchange-rate change on these once they are posted. " +
      "Deleting and re-loading them through `npm run load` is the fallback."
    );
    process.exitCode = 1;
  } else {
    console.log("Re-run `npm run reconcile` to confirm.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
