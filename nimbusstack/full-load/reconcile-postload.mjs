// Post-load reconciliation: queries the QBO company that was just loaded and
// proves that what is IN QBO matches what the workbook said to load.
//
// The offline pre-flight (reconcile-preflight.mjs) validates the workbook
// against its own _Reconciliation sheet. It cannot see QBO, so it cannot
// catch the failure mode that actually bit this dataset: QBO accepting a
// field, returning 200, and storing nothing. Class and location were dropped
// on every transaction because the company's tracking preferences were off,
// and the load reported zero faults. This script exists to make that class of
// silent loss impossible to miss.
//
// It answers four questions:
//   1. Mapping     — is every source record mapped to a QBO id?
//   2. Existence   — does every mapped id still exist in QBO?
//   3. Money       — do QBO's totals match the workbook's _Reconciliation?
//   4. Fidelity    — did every field we sent actually land (class, location,
//                    email, phone, terms, dates, amounts)?
//
// Question 4 is the one that distinguishes a DELIBERATE gap in the source
// (the workbook seeds 441 unclassed and 307 unlocated transactions on
// purpose) from a value that was present in the source and lost on the way
// into QBO. Only the latter is a failure.
//
// Usage:
//   node reconcile-postload.mjs
//   node reconcile-postload.mjs --id-map=... --report=...
//   node reconcile-postload.mjs --verbose        list every offending record
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { resolveDatasetOrExit } from "./dataset-path.mjs";
import { CURRENCY_METRICS, INVENTORY_METRICS, METRICS, basisOf, mapMetrics } from "./reconciliation-metrics.mjs";
import { detectFeatures, monthRateLookup, partyCurrencyIndex } from "./dataset-features.mjs";
import { queryAll } from "./qbo-query.mjs";
import { describeCapabilities, formatCapabilities, readPreferences } from "./preferences.mjs";
import { normalizeEmail, normalizePhone, normalizeRefNumber } from "./field-normalizers.mjs";
import { QBO_FX_SUBTYPE, isDeferredFxAccountRow } from "./fx-account.mjs";
import { withBackoff } from "./rate-limiter.mjs";
import { createQboClient } from "../qbo-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");


const args = process.argv.slice(2);
const VERBOSE = args.includes("--verbose");
const ID_MAP_ARG = args.find((a) => a.startsWith("--id-map="))?.slice("--id-map=".length);
const REPORT_ARG = args.find((a) => a.startsWith("--report="))?.slice("--report=".length);
const FAULTS_ARG = args.find((a) => a.startsWith("--faults="))?.slice("--faults=".length);
const ID_MAP_PATH = ID_MAP_ARG ? path.resolve(ID_MAP_ARG) : path.join(__dirname, "..", "id_map.json");
const REPORT_PATH = REPORT_ARG ? path.resolve(REPORT_ARG) : path.join(__dirname, "reconcile-report.json");
const FAULTS_PATH = FAULTS_ARG ? path.resolve(FAULTS_ARG) : path.join(__dirname, "faults.json");
const SAMPLE_LIMIT = 10;

// A workbook missing an expected sheet should report as "nothing to check"
// rather than crashing the whole reconciliation with a TypeError.
function rowsOf(wb, sheet) {
  const raw = wb?.[sheet];
  return raw ? sheetToObjects(raw) : [];
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Every sheet whose item lines move stock, and which way. Estimates and
// purchase orders are absent on purpose: they are non-posting, so QBO
// changes no quantity for them. Vendor credits are here even though this
// dataset has no item lines on them — a workbook that does return stock to a
// vendor should not silently go uncounted.
// `header` says where to read a movement's date when the quantity sits on a
// line sheet. Sales receipts and refund receipts carry item and date on the
// one row, so they need no join.
const STOCK_MOVEMENTS = [
  { sheet: "18_Bill_Lines", sign: +1, header: { sheet: "17_Bills", key: "BillExternalId" } },
  { sheet: "26_VendorCredit_Lines", sign: -1, header: { sheet: "25_VendorCredits", key: "VendorCreditExternalId" } },
  { sheet: "12_Invoice_Lines", sign: -1, header: { sheet: "11_Invoices", key: "InvoiceExternalId" } },
  { sheet: "16_SalesReceipts", sign: -1 },
  { sheet: "14_CreditMemo_Lines", sign: +1, header: { sheet: "13_CreditMemos", key: "CreditMemoExternalId" } },
  { sheet: "31_RefundReceipts", sign: +1 },
];

// ISO dates compare correctly as strings; this just tolerates a cell that
// arrived as a Date or with a time component attached.
function isoDate(value) {
  return value ? String(value).slice(0, 10) : "";
}

// Closing stock per SKU, as the workbook's own transactions imply it:
// opening quantity, plus everything bought, less everything sold, plus
// everything returned. This is what _InventoryLedger summarises, computed
// from the rows rather than read off a summary that can lag them.
//
// `cutoffs` optionally caps each SKU at a date, so the same derivation can be
// run as at the ledger's last bucket instead of as at the end of the dataset.
function deriveClosingQuantities(wb, inventoryRows, cutoffs) {
  const closing = new Map();
  for (const row of inventoryRows) closing.set(row.ExternalId, Number(row.QtyOnHand) || 0);

  for (const { sheet, sign, header } of STOCK_MOVEMENTS) {
    const headerDates = header
      ? new Map(rowsOf(wb, header.sheet).map((row) => [row.ExternalId, isoDate(row.TxnDate)]))
      : null;
    for (const line of rowsOf(wb, sheet)) {
      const sku = line.ItemRef;
      // Not an inventory SKU (or not an item line at all): nothing moves.
      if (!sku || !closing.has(sku)) continue;
      const qty = Number(line.Qty);
      if (!Number.isFinite(qty)) continue;
      const cutoff = cutoffs?.get(sku);
      if (cutoff) {
        const moved = header ? headerDates.get(line[header.key]) : isoDate(line.TxnDate);
        // An undated movement cannot be shown to fall outside the window, so
        // it stays in rather than silently vanishing from the comparison.
        if (moved && moved > cutoff) continue;
      }
      closing.set(sku, closing.get(sku) + sign * qty);
    }
  }
  return closing;
}

// What each SKU's stock should be WORTH, under FIFO — the method QBO costs
// inventory by.
//
// Quantity alone cannot catch a costing error. On a live Base_MC_Inventory
// load one invoice selling 2 Rack Mount Kits was costed by QBO at 3: COGS
// over by 92.00, Inventory Asset under by the same. The item record still said
// 19 on hand, so every quantity check passed; only the valuation showed it.
//
// Layers are the opening stock (QtyOnHand at PurchaseCost on InvStartDate) and
// each item-based bill line (Qty at UnitCost). Sales and vendor returns
// consume the oldest layer first; customer returns go back in at the cost of
// the oldest layer still held. Same-day movements apply opening, purchases,
// returns, then sales. That model reproduced QBO's valuation to the cent on 7
// of 8 SKUs of the live load, the eighth being the miscosted invoice.
export function fifoValuation(wb, inventoryRows) {
  const skus = new Map();
  const events = [];
  for (const row of inventoryRows) {
    skus.set(row.ExternalId, { qty: 0, layers: [], oversold: 0 });
    const qty = Number(row.QtyOnHand) || 0;
    if (qty) events.push({ sku: row.ExternalId, date: isoDate(row.InvStartDate), order: 0, qty, cost: Number(row.PurchaseCost) || 0 });
  }
  for (const { sheet, sign, header } of STOCK_MOVEMENTS) {
    const headerDates = header
      ? new Map(rowsOf(wb, header.sheet).map((row) => [row.ExternalId, isoDate(row.TxnDate)]))
      : null;
    for (const line of rowsOf(wb, sheet)) {
      if (!skus.has(line.ItemRef)) continue;
      const qty = Number(line.Qty);
      if (!Number.isFinite(qty) || qty === 0) continue;
      const date = header ? headerDates.get(line[header.key]) : isoDate(line.TxnDate);
      const purchase = sign > 0 && String(line.UnitCost ?? "").trim() !== "";
      events.push({
        sku: line.ItemRef,
        date: date || "",
        // 1 purchase, 2 customer return, 3 anything that removes stock
        order: purchase ? 1 : sign > 0 ? 2 : 3,
        qty: sign * qty,
        cost: purchase ? Number(line.UnitCost) : undefined,
      });
    }
  }
  events.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order);

  for (const event of events) {
    const stock = skus.get(event.sku);
    if (event.order <= 1) {
      stock.layers.push({ qty: event.qty, cost: event.cost });
    } else if (event.order === 2) {
      const cost = stock.layers[0]?.cost ?? stock.lastCost ?? 0;
      stock.layers.unshift({ qty: event.qty, cost });
    } else {
      let remaining = -event.qty;
      while (remaining > 0 && stock.layers.length) {
        const layer = stock.layers[0];
        const taken = Math.min(remaining, layer.qty);
        layer.qty -= taken;
        remaining -= taken;
        stock.lastCost = layer.cost;
        if (layer.qty === 0) stock.layers.shift();
      }
      stock.oversold += remaining;
    }
    stock.qty += event.qty;
  }

  const out = new Map();
  for (const [sku, stock] of skus) {
    out.set(sku, {
      qty: stock.qty,
      value: round2(stock.layers.reduce((acc, layer) => acc + layer.qty * layer.cost, 0)),
      oversold: stock.oversold,
    });
  }
  return out;
}

// QBO's InventoryValuationSummary, as item Id -> { qty, value }. The item Id
// rides on the first column; quantity and home-currency value are found by
// ColKey rather than position.
export function inventoryValuationRows(report) {
  const columns = report?.Columns?.Column || [];
  const keyOf = (column) => column?.MetaData?.find((m) => m.Name === "ColKey")?.Value;
  const qtyAt = columns.findIndex((column) => keyOf(column) === "Quantity" || column.ColTitle === "Qty");
  const valueAt = columns.findIndex((column) => keyOf(column) === "HomeAmount" || column.ColTitle === "Asset Value");
  const out = new Map();
  const walk = (rows) => {
    for (const row of rows || []) {
      const id = row.ColData?.[0]?.id;
      if (id) {
        out.set(String(id), {
          name: row.ColData[0].value,
          qty: Number(row.ColData[qtyAt]?.value || 0),
          value: Number(row.ColData[valueAt]?.value || 0),
        });
      }
      walk(row.Rows?.Row);
    }
  };
  walk(report?.Rows?.Row);
  return out;
}

// Groups line rows by the header ExternalId they belong to.
function groupBy(rows, key) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row[key])) map.set(row[key], []);
    map.get(row[key]).push(row);
  }
  return map;
}

function sum(values) {
  return round2(values.reduce((acc, value) => acc + Number(value || 0), 0));
}

// What a transaction is worth in the company's home currency.
//
// QBO states HomeTotalAmt on a multicurrency transaction, and that is the
// figure to trust. Where it does not, the home value is the transaction
// amount at the transaction's own rate — rounded PER RECORD before summing,
// because that is how the workbook's HomeTotalAmt column was built and a sum
// of unrounded products drifts a few cents from a sum of rounded ones.
function homeAmount(entity, txnAmount) {
  const stated = entity?.HomeTotalAmt;
  if (stated !== undefined && stated !== null && String(stated) !== "") return Number(stated);
  const rate = Number(entity?.ExchangeRate);
  return Number.isFinite(rate) && rate > 0 ? round2(txnAmount * rate) : txnAmount;
}

// A metric in both bases, so the comparison can pick whichever the
// workbook's label asked for. See metricBasis in reconciliation-metrics.mjs.
function bothBases(entities, amountOf) {
  let txn = 0;
  let home = 0;
  for (const entity of entities) {
    const value = Number(amountOf(entity) || 0);
    txn += value;
    home += homeAmount(entity, value);
  }
  return { txn: round2(txn), home: round2(home) };
}

// Entity types are the QBO names used both in queries and in id_map entries.
// `amount` says how to work out what a transaction SHOULD be worth from the
// workbook, and where to read what it IS worth in QBO:
//   from: "lines"  sum the line sheet's Amount column
//   from: a column  read that column on the header row
//   qbo:  "lines"  sum the QBO record's line amounts
//   qbo:  "total"  read the QBO record's TotalAmt
//   qbo:  "amount" read the QBO record's Amount
// Payment and BillPayment must use TotalAmt: their Line entries are LinkedTxn
// applications with no DetailType, so a line sum would read as zero. Deposit
// is the same story — its sweep lines are LinkedTxn applications. Transfer
// and CreditCardPayment have neither a TotalAmt nor a Line array; their whole
// value is the header Amount.
//
// `queryEntity` is the name to ASK QBO for when it differs from the name the
// id map records. Only CreditCardPayment needs it.
const TXN_SOURCES = [
  { sheet: "11_Invoices", type: "Invoice", linesSheet: "12_Invoice_Lines", linesKey: "InvoiceExternalId", classable: true, locatable: true, amount: { from: "lines", qbo: "lines" } },
  { sheet: "17_Bills", type: "Bill", linesSheet: "18_Bill_Lines", linesKey: "BillExternalId", classable: true, locatable: true, amount: { from: "lines", qbo: "lines" } },
  { sheet: "20_Expenses", type: "Purchase", classable: true, locatable: true, amount: { from: "Amount", qbo: "lines" } },
  { sheet: "21_JournalEntries", type: "JournalEntry", linesSheet: "22_JE_Lines", linesKey: "JEExternalId", classable: true, locatable: false },
  { sheet: "09_Estimates", type: "Estimate", linesSheet: "10_Estimate_Lines", linesKey: "EstimateExternalId", amount: { from: "lines", qbo: "lines" } },
  { sheet: "13_CreditMemos", type: "CreditMemo", linesSheet: "14_CreditMemo_Lines", linesKey: "CreditMemoExternalId", amount: { from: "lines", qbo: "lines" } },
  { sheet: "15_Payments", type: "Payment", amount: { from: "TotalAmt", qbo: "total" }, applies: { column: "LinkedInvoiceExternalId", txnType: "Invoice" } },
  { sheet: "16_SalesReceipts", type: "SalesReceipt", amount: { from: "Amount", qbo: "lines" } },
  { sheet: "19_BillPayments", type: "BillPayment", amount: { from: "TotalAmt", qbo: "total" }, applies: { column: "LinkedBillExternalId", txnType: "Bill" } },
  { sheet: "23_PurchaseOrders", type: "PurchaseOrder", linesSheet: "24_PurchaseOrder_Lines", linesKey: "POExternalId", amount: { from: "lines", qbo: "lines" } },
  { sheet: "25_VendorCredits", type: "VendorCredit", linesSheet: "26_VendorCredit_Lines", linesKey: "VendorCreditExternalId", amount: { from: "lines", qbo: "lines" } },
  { sheet: "31_RefundReceipts", type: "RefundReceipt", amount: { from: "Amount", qbo: "lines" } },
  { sheet: "27_Deposits", type: "Deposit", linesSheet: "28_Deposit_Lines", linesKey: "DepositExternalId", amount: { from: "lines", qbo: "total" } },
  { sheet: "29_Transfers", type: "Transfer", amount: { from: "Amount", qbo: "amount" } },
  { sheet: "30_CreditCardPayments", type: "CreditCardPayment", queryEntity: "CreditCardPaymentTxn", amount: { from: "Amount", qbo: "amount" } },
];

const MASTER_SOURCES = [
  { sheet: "01_Accounts", type: "Account" },
  { sheet: "02_Terms", type: "Term" },
  { sheet: "03_PaymentMethods", type: "PaymentMethod" },
  { sheet: "03A_Classes", type: "Class" },
  { sheet: "03B_Locations", type: "Department" },
  { sheet: "04_Items", type: "Item" },
  { sheet: "05_Vendors", type: "Vendor", contact: true },
  { sheet: "06_Employees", type: "Employee", contact: true },
  { sheet: "07_Customers", type: "Customer", contact: true },
  { sheet: "08_SubCustomers", type: "Customer" },
];

// Every QBO class id attached to a transaction, wherever QBO put it: the
// header ClassRef on entities that have one, or the per-line detail. Reading
// both is what lets this check stay correct regardless of whether the company
// assigns classes per transaction or per row.
//
// EVERY line detail type has to be listed here, including ones this file
// does not otherwise care about. Omitting ItemBasedExpenseLineDetail made
// the two stock bills report their class as dropped when QBO had stored it
// on all four lines — a check that cries wolf about a correct load is only
// marginally better than one that stays quiet about a broken one.
const CLASSABLE_LINE_DETAILS = [
  "SalesItemLineDetail",
  "AccountBasedExpenseLineDetail",
  "ItemBasedExpenseLineDetail",
  "JournalEntryLineDetail",
];

function qboClassIds(entity) {
  const ids = new Set();
  if (entity?.ClassRef?.value) ids.add(String(entity.ClassRef.value));
  for (const line of entity?.Line || []) {
    for (const key of CLASSABLE_LINE_DETAILS) {
      const value = line[key]?.ClassRef?.value;
      if (value) ids.add(String(value));
    }
  }
  return ids;
}

function qboDepartmentId(entity) {
  return entity?.DepartmentRef?.value ? String(entity.DepartmentRef.value) : undefined;
}

// Sums the amounts of the lines that represent real value on a transaction,
// skipping QBO's synthesized subtotal/discount/tax lines.
function lineAmountTotal(entity) {
  return (entity?.Line || [])
    .filter((line) => line.DetailType && line.DetailType !== "SubTotalLineDetail")
    .reduce((acc, line) => acc + Number(line.Amount || 0), 0);
}

class Report {
  constructor() {
    this.checks = [];
  }

  add(section, name, { pass, detail, expected, actual, samples = [] }) {
    this.checks.push({ section, name, pass, detail, expected, actual, samples });
    return pass;
  }

  get failed() {
    return this.checks.filter((check) => !check.pass);
  }

  print() {
    let section = null;
    for (const check of this.checks) {
      if (check.section !== section) {
        section = check.section;
        console.log(`\n── ${section} ${"─".repeat(Math.max(0, 62 - section.length))}`);
      }
      const status = check.pass ? "PASS" : "FAIL";
      console.log(`${status}  ${check.name.padEnd(46)} ${check.detail}`);
      if (check.samples.length && (VERBOSE || !check.pass)) {
        const shown = VERBOSE ? check.samples : check.samples.slice(0, SAMPLE_LIMIT);
        for (const sample of shown) console.log(`        ${sample}`);
        if (!VERBOSE && check.samples.length > SAMPLE_LIMIT) {
          console.log(`        ...and ${check.samples.length - SAMPLE_LIMIT} more (--verbose for all)`);
        }
      }
    }
  }
}

// The entire comparison, as a pure function over already-fetched data:
// workbook rows, the ID map, QBO records indexed by type and id, and the
// company's capabilities. Keeping this free of network access is what makes
// the silent-drop detection itself testable — the failure it exists to catch
// cannot be reproduced by calling a live sandbox on demand.
// A record can be unmapped for three quite different reasons, and saying
// only "unmapped" makes them look alike. The load already recorded the reason
// in faults.json; reading it turns a list of ids into an explanation, and in
// particular distinguishes the record QBO REJECTED from the records that were
// merely BLOCKED by it.
export function explainUnmapped(externalId, faultsByBid) {
  const fault = faultsByBid?.get(externalId);
  if (!fault) return `unmapped: ${externalId} (no fault recorded — step may not have run)`;
  const blocked = /^build error: No QBO id mapped for ExternalId "([^"]+)"/.exec(fault);
  if (blocked) {
    return `unmapped: ${externalId} — blocked by ${blocked[1]}, which never loaded`;
  }
  return `unmapped: ${externalId} — ${fault}`;
}

export function indexFaults(faults) {
  const byBid = new Map();
  for (const entry of faults || []) {
    if (entry?.bId && !byBid.has(entry.bId)) byBid.set(entry.bId, entry.fault);
  }
  return byBid;
}

// ── Realized FX ─────────────────────────────────────────────────────────
//
// What QBO should post to its exchange gain/loss account, settlement by
// settlement: each foreign payment is worth its amount at its own rate,
// against the same amount at the rate of the invoice it settles; each foreign
// bill payment the reverse, because paying a liability at a higher rate is a
// loss. Gains are positive. Each side is rounded to the cent before the
// difference, which is how QBO arrives at it — a live load matched 447 of 452
// customer payments to the cent this way and the rest within one.
//
// _FXSummary cannot stand in for this. It lists only the payments that settle
// an invoice in full, so it omits the partial payments and every bill payment,
// both of which QBO posts FX for. On Base_MultiCurrency that made its target
// 5,981.15 against the 5,924.65 QBO correctly posted.
export function expectedRealizedFx(wb, features) {
  const settlements = [];
  const settle = (sheet, type, linkColumn, targets, gainOf) => {
    const byId = new Map(rowsOf(wb, targets).map((row) => [row.ExternalId, row]));
    for (const payment of rowsOf(wb, sheet)) {
      const code = String(payment.CurrencyRef || "").trim();
      if (!code || code === features.homeCurrency) continue;
      const target = byId.get(payment[linkColumn]);
      if (!target) continue; // applies to nothing: no settlement, no FX
      const amount = Number(payment.TotalAmt);
      const paid = Number(payment.ExchangeRate);
      const booked = Number(target.ExchangeRate);
      if (![amount, paid, booked].every(Number.isFinite)) continue;
      settlements.push({ sheet, type, externalId: payment.ExternalId, currency: code, expected: gainOf(amount, paid, booked) });
    }
  };
  settle("15_Payments", "Payment", "LinkedInvoiceExternalId", "11_Invoices",
    (amount, paid, booked) => round2(round2(amount * paid) - round2(amount * booked)));
  settle("19_BillPayments", "BillPayment", "LinkedBillExternalId", "17_Bills",
    (amount, paid, booked) => round2(round2(amount * booked) - round2(amount * paid)));
  return settlements;
}

// Postings out of a GeneralLedger report for one account, as
// { txnType, txnId, amount }. Columns are found by their ColKey rather than
// position; the opening-balance and total rows carry no transaction and are
// skipped.
export function ledgerPostings(report, account = {}) {
  const columns = report?.Columns?.Column || [];
  const keyOf = (column) => column?.MetaData?.find((m) => m.Name === "ColKey")?.Value;
  const typeAt = columns.findIndex((column) => keyOf(column) === "txn_type" || column.ColTitle === "Transaction Type");
  const amountAt = columns.findIndex((column) => /^subt_nat(_home)?_amount$/.test(keyOf(column) || "") || column.ColTitle === "Amount");
  const postings = [];
  const walk = (rows) => {
    for (const row of rows || []) {
      const type = row.ColData?.[typeAt];
      if (type?.id && type.value) {
        postings.push({
          accountId: String(account.Id ?? ""),
          accountName: account.Name,
          txnType: type.value,
          txnId: String(type.id),
          amount: Number(row.ColData[amountAt]?.value || 0),
        });
      }
      walk(row.Rows?.Row);
    }
  };
  walk(report?.Rows?.Row);
  return postings;
}

// QBO labels a bill payment by how it was paid; both are one entity.
function settlementKind(txnType) {
  if (/^Bill Payment/i.test(txnType)) return "BillPayment";
  if (/^Payment$/i.test(txnType)) return "Payment";
  return undefined;
}

export function reconcile({ wb, idMap, byType, capabilities, faults = [], fxPostings, inventoryValuation }) {
  const faultsByBid = indexFaults(faults);
  const report = new Report();

  const lookup = (externalId) => {
    const entry = idMap[externalId];
    if (!entry) return { entry: undefined, record: undefined };
    return { entry, record: byType.get(entry.type)?.get(String(entry.qbo_id)) };
  };

  const allSources = [...MASTER_SOURCES, ...TXN_SOURCES];

  // ── 1. Mapping + existence ────────────────────────────────────────────
  for (const source of allSources) {
    const rows = rowsOf(wb, source.sheet);
    const unmapped = rows.filter((row) => !idMap[row.ExternalId]);
    const missing = rows.filter((row) => idMap[row.ExternalId] && !lookup(row.ExternalId).record);

    report.add("Mapping and existence", `${source.sheet} mapped`, {
      pass: unmapped.length === 0,
      detail: `${rows.length - unmapped.length}/${rows.length} mapped`,
      expected: rows.length,
      actual: rows.length - unmapped.length,
      samples: unmapped.slice(0, 50).map((row) => explainUnmapped(row.ExternalId, faultsByBid)),
    });
    if (missing.length) {
      report.add("Mapping and existence", `${source.sheet} present in QBO`, {
        pass: false,
        detail: `${missing.length} mapped id(s) not found in QBO`,
        expected: 0,
        actual: missing.length,
        samples: missing.slice(0, 50).map((row) => `${row.ExternalId} -> id ${idMap[row.ExternalId].qbo_id} not found`),
      });
    }
  }

  // ── 2. Class and location fidelity ────────────────────────────────────
  // The check that catches the silent drop. For every transaction whose
  // source row names a class or location, the loaded QBO record must carry
  // that exact mapped id. A blank source cell is a seeded gap, not a defect,
  // and is counted separately so the two never get confused.
  const classTotals = { expected: 0, landed: 0, dropped: [], wrong: [], seededGaps: 0 };
  const locationTotals = { expected: 0, landed: 0, dropped: [], wrong: [], seededGaps: 0 };

  for (const source of TXN_SOURCES) {
    if (!source.classable && !source.locatable) continue;
    const rows = rowsOf(wb, source.sheet);
    const perSheetClass = { expected: 0, landed: 0, dropped: [], wrong: [] };
    const perSheetLocation = { expected: 0, landed: 0, dropped: [], wrong: [] };

    for (const row of rows) {
      const { record } = lookup(row.ExternalId);
      if (!record) continue;

      if (source.classable) {
        if (!row.ClassRef) {
          classTotals.seededGaps++;
        } else {
          perSheetClass.expected++;
          classTotals.expected++;
          const expectedId = idMap[row.ClassRef]?.qbo_id;
          const found = qboClassIds(record);
          if (found.size === 0) {
            perSheetClass.dropped.push(`${row.ExternalId} (source class ${row.ClassRef}) has no class in QBO`);
            classTotals.dropped.push(row.ExternalId);
          } else if (expectedId && !found.has(String(expectedId))) {
            perSheetClass.wrong.push(`${row.ExternalId} expected class id ${expectedId}, QBO has ${[...found].join(",")}`);
            classTotals.wrong.push(row.ExternalId);
          } else {
            perSheetClass.landed++;
            classTotals.landed++;
          }
        }
      }

      if (source.locatable) {
        if (!row.LocationRef) {
          locationTotals.seededGaps++;
        } else {
          perSheetLocation.expected++;
          locationTotals.expected++;
          const expectedId = idMap[row.LocationRef]?.qbo_id;
          const found = qboDepartmentId(record);
          if (!found) {
            perSheetLocation.dropped.push(`${row.ExternalId} (source location ${row.LocationRef}) has no location in QBO`);
            locationTotals.dropped.push(row.ExternalId);
          } else if (expectedId && found !== String(expectedId)) {
            perSheetLocation.wrong.push(`${row.ExternalId} expected location id ${expectedId}, QBO has ${found}`);
            locationTotals.wrong.push(row.ExternalId);
          } else {
            perSheetLocation.landed++;
            locationTotals.landed++;
          }
        }
      }
    }

    if (source.classable && perSheetClass.expected) {
      report.add("Class fidelity", `${source.sheet} classes landed`, {
        pass: perSheetClass.dropped.length === 0 && perSheetClass.wrong.length === 0,
        detail: `${perSheetClass.landed}/${perSheetClass.expected} landed, ${perSheetClass.dropped.length} dropped, ${perSheetClass.wrong.length} wrong`,
        expected: perSheetClass.expected,
        actual: perSheetClass.landed,
        samples: [...perSheetClass.dropped, ...perSheetClass.wrong],
      });
    }
    if (source.locatable && perSheetLocation.expected) {
      report.add("Location fidelity", `${source.sheet} locations landed`, {
        pass: perSheetLocation.dropped.length === 0 && perSheetLocation.wrong.length === 0,
        detail: `${perSheetLocation.landed}/${perSheetLocation.expected} landed, ${perSheetLocation.dropped.length} dropped, ${perSheetLocation.wrong.length} wrong`,
        expected: perSheetLocation.expected,
        actual: perSheetLocation.landed,
        samples: [...perSheetLocation.dropped, ...perSheetLocation.wrong],
      });
    }
  }

  // When every class is missing, the cause is almost always the company
  // preference rather than thousands of individual failures — say so.
  if (classTotals.expected && classTotals.landed === 0 && !capabilities.classPerLine) {
    report.add("Class fidelity", "class tracking preference", {
      pass: false,
      detail: `class tracking per line is OFF — QBO discarded all ${classTotals.expected} classes`,
      expected: "ClassTrackingPerTxnLine=true",
      actual: "false",
      samples: ["Fix: node run-load.mjs --enable-preferences, then reload the affected transactions"],
    });
  }
  if (locationTotals.expected && locationTotals.landed === 0 && !capabilities.trackDepartments) {
    report.add("Location fidelity", "location tracking preference", {
      pass: false,
      detail: `location tracking is OFF — QBO discarded all ${locationTotals.expected} locations`,
      expected: "TrackDepartments=true",
      actual: "false",
      samples: ["Fix: node run-load.mjs --enable-preferences, then reload the affected transactions"],
    });
  }

  // ── 2b. Currency fidelity ─────────────────────────────────────────────
  //
  // Only for a workbook that carries more than one currency. Three things
  // are worth reading back, and they fail in different ways:
  //
  //   CurrencyRef    the one that cannot be repaired. QBO will not convert a
  //                  customer or vendor that has transactions, so a record
  //                  created in the wrong currency stays wrong.
  //   ExchangeRate   a record can land in the right currency at the wrong
  //                  rate. Every face-value check still passes; only the
  //                  home-currency figures move.
  //   HomeTotalAmt   QBO's own conversion. Comparing it proves the company
  //                  read the rate the way the workbook meant it, rather
  //                  than merely storing the number.
  const features = detectFeatures(wb);
  if (features.multiCurrency) {
    const wrongCurrency = [];
    const wrongRate = [];
    const wrongHome = [];
    let compared = 0;
    // Counted separately from `compared`, because not every QBO entity
    // returns the fields these two checks read. Purchase does not carry a
    // HomeTotalAmt at all, so six mis-rated expenses read as "0 converted
    // differently" — a check that compared nothing and reported a pass.
    // Saying how many were actually comparable is what makes that visible.
    let rateComparable = 0;
    let homeComparable = 0;
    let foreign = 0;

    // Two sheets state no currency of their own, and the loader sends one
    // anyway: a sub-customer takes its parent's, an estimate its customer's,
    // with its month's rate. Neither was checked while this loop read only a
    // CurrencyRef column, and that is how 14 estimates stored at rate 1 got
    // past it.
    const partyCurrency = partyCurrencyIndex(wb);
    const rateFor = monthRateLookup(wb);
    const expectedCurrencyOf = (source, row) =>
      String(
        row.CurrencyRef ||
        (source.sheet === "08_SubCustomers" ? partyCurrency.get(row.ExternalId) : "") ||
        (source.sheet === "09_Estimates" ? partyCurrency.get(row.CustomerRef) : "") ||
        ""
      ).trim();
    const expectedRateOf = (source, row, code) =>
      row.ExchangeRate !== undefined && String(row.ExchangeRate).trim() !== ""
        ? Number(row.ExchangeRate)
        : source.sheet === "09_Estimates" ? Number(rateFor(code, row.TxnDate)) : NaN;

    for (const source of [...MASTER_SOURCES, ...TXN_SOURCES]) {
      for (const row of rowsOf(wb, source.sheet)) {
        const expected = expectedCurrencyOf(source, row);
        if (!expected) continue;
        const { record } = lookup(row.ExternalId);
        if (!record) continue; // already reported as unmapped or missing
        compared++;

        // An empty CurrencyRef is a failure too. A multicurrency company
        // gives every one of these records a currency, so a record without
        // one is not a pass for want of something to compare.
        const actual = String(record.CurrencyRef?.value || "").trim();
        if (actual !== expected) {
          wrongCurrency.push(`${source.sheet} ${row.ExternalId}: expected ${expected}, QBO holds ${actual || "no currency"}`);
        }

        // Home-currency rows carry no rate by design, so nothing to compare.
        if (expected === features.homeCurrency) continue;
        foreign++;

        const expectedRate = expectedRateOf(source, row, expected);
        const actualRate = Number(record.ExchangeRate);
        if (Number.isFinite(expectedRate) && Number.isFinite(actualRate)) {
          rateComparable++;
          // Rates are quoted to four places; compare at that resolution
          // rather than demanding float equality.
          if (Math.abs(expectedRate - actualRate) > 0.00005) {
            wrongRate.push(`${source.sheet} ${row.ExternalId}: sent rate ${expectedRate}, QBO holds ${actualRate}`);
          }
        }

        const expectedHome = Number(row.HomeTotalAmt);
        const actualHome = Number(record.HomeTotalAmt);
        if (Number.isFinite(expectedHome) && Number.isFinite(actualHome)) {
          homeComparable++;
          // A cent of slack: QBO rounds its own conversion, and the workbook
          // rounded the same product independently.
          if (Math.abs(expectedHome - actualHome) > 0.011) {
            wrongHome.push(
              `${source.sheet} ${row.ExternalId}: workbook says ${expectedHome} ${features.homeCurrency}, QBO says ${actualHome}`
            );
          }
        }
      }
    }

    if (compared) {
      report.add("Currency fidelity", "records are in the currency they were sent in", {
        pass: wrongCurrency.length === 0,
        detail: `${compared - wrongCurrency.length}/${compared} correct`,
        expected: compared,
        actual: compared - wrongCurrency.length,
        samples: wrongCurrency,
      });
      // Both details name how many of the foreign records could actually be
      // inspected. "0 differ" out of 0 comparable is not a pass worth having.
      const coverage = (n) =>
        n === foreign ? "" : ` (${n}/${foreign} foreign record(s) comparable — QBO omits this field on some entities)`;
      report.add("Currency fidelity", "foreign records kept their exchange rate", {
        pass: wrongRate.length === 0,
        detail: `${wrongRate.length} rate(s) differ from the workbook${coverage(rateComparable)}`,
        expected: 0,
        actual: wrongRate.length,
        samples: wrongRate,
      });
      report.add("Currency fidelity", "QBO's home-currency conversion matches", {
        pass: wrongHome.length === 0,
        detail: `${wrongHome.length} record(s) converted differently${coverage(homeComparable)}`,
        expected: 0,
        actual: wrongHome.length,
        samples: wrongHome,
      });
    }

    // Realized FX is the one figure nothing in the load produces. A foreign
    // invoice settled at a later month's rate is worth a different number of
    // home dollars than it was booked at, and QBO posts the difference to its
    // exchange gain/loss account on its own. This is the check that proves the
    // company UNDERSTOOD the rates rather than merely storing them: every
    // other currency check above would pass on a load that stored the right
    // numbers and computed nothing from them.
    //
    // It used to compare _FXSummary with _Reconciliation — the workbook with
    // itself — and never read QBO at all. It now reads what QBO posted
    // (`fxPostings`, from the General Ledger of every exchange gain/loss
    // account) and compares that with the settlements, one by one and in
    // total. Offline callers that fetch no ledger skip it.
    const currencyTargets = mapMetrics(rowsOf(wb, "_Reconciliation"), CURRENCY_METRICS).targets;
    if (fxPostings) {
      const settlements = expectedRealizedFx(wb, features);
      const expectedTotal = sum(settlements.map((s) => s.expected));
      // A gain is a credit to an expense-type account, so it posts negative.
      const actualTotal = round2(-fxPostings.reduce((acc, p) => acc + p.amount, 0));

      const postedBy = new Map();
      for (const posting of fxPostings) {
        const kind = settlementKind(posting.txnType);
        if (!kind) continue;
        const key = `${kind}|${posting.txnId}`;
        postedBy.set(key, round2((postedBy.get(key) || 0) - posting.amount));
      }
      const off = [];
      let checked = 0;
      for (const s of settlements) {
        const qboId = idMap[s.externalId]?.qbo_id;
        if (!qboId) continue; // unmapped: the mapping check already says so
        checked++;
        const posted = postedBy.get(`${s.type}|${qboId}`) ?? 0;
        // A cent of slack per settlement: QBO rounds each side itself.
        if (Math.abs(posted - s.expected) > 0.011) {
          off.push(`${s.sheet} ${s.externalId} (${s.currency}): expected ${s.expected.toFixed(2)}, QBO posted ${posted.toFixed(2)}`);
        }
      }
      report.add("Currency fidelity", "each foreign settlement posted its realized FX", {
        pass: off.length === 0,
        detail: `${checked - off.length}/${checked} within a cent`,
        expected: checked,
        actual: checked - off.length,
        samples: off,
      });

      // Every conversion QBO rounds can leave a cent — including the ones on
      // invoice lines, which post ±0.01 to the same account without being a
      // settlement at all. That noise grows with the square root of the
      // record count, so the total is held to it rather than to one cent.
      const foreignInvoices = rowsOf(wb, "11_Invoices").filter(
        (row) => String(row.CurrencyRef || "").trim() && row.CurrencyRef !== features.homeCurrency
      ).length;
      const tolerance = Math.max(0.05, round2(0.005 * Math.sqrt(settlements.length + foreignInvoices)));
      const accounts = [...new Set(fxPostings.map((p) => p.accountName).filter(Boolean))];
      const fxTarget = currencyTargets.get("realizedFx");
      const summaryIds = new Set(rowsOf(wb, "_FXSummary").map((row) => row.PaymentExternalId));
      const omitted = settlements.filter((s) => !summaryIds.has(s.externalId));
      const targetNote =
        fxTarget !== undefined && Math.abs(round2(fxTarget - expectedTotal)) >= 0.01
          ? `; _Reconciliation states ${fxTarget.toFixed(2)} from _FXSummary, which leaves out ` +
            `${omitted.filter((s) => s.type === "Payment").length} partial payment(s) and ` +
            `${omitted.filter((s) => s.type === "BillPayment").length} bill payment(s)`
          : "";
      report.add("Currency fidelity", "realized FX posted by QBO matches the settlements", {
        pass: Math.abs(round2(actualTotal - expectedTotal)) <= tolerance,
        detail:
          `qbo=${actualTotal.toFixed(2)}  expected=${expectedTotal.toFixed(2)}  tolerance=${tolerance.toFixed(2)}` +
          ` (gain positive; posted to ${accounts.length ? accounts.join(", ") : "no exchange gain/loss account"})` +
          targetNote,
        expected: expectedTotal,
        actual: actualTotal,
      });

      // Where it landed matters as well as how much. If the workbook's own
      // FX account is not the one QBO posts to, the P&L shows the gain under
      // a name the workbook never used and the workbook's account at zero.
      const fxRows = rowsOf(wb, "01_Accounts").filter((row) => isDeferredFxAccountRow(row, features));
      const ownIds = new Set(fxRows.map((row) => idMap[row.ExternalId]?.qbo_id).filter(Boolean).map(String));
      if (ownIds.size && fxPostings.length) {
        const elsewhere = fxPostings.filter((p) => !ownIds.has(p.accountId));
        const where = [...new Set(elsewhere.map((p) => p.accountName))];
        report.add("Currency fidelity", "realized FX is posted to the workbook's FX account", {
          pass: elsewhere.length === 0,
          detail: elsewhere.length
            ? `${elsewhere.length} posting(s) in ${where.join(", ")}, not in ${fxRows.map((r) => `${r.ExternalId} (${r.Name})`).join(", ")}`
            : `all ${fxPostings.length} posting(s) in ${fxRows.map((r) => r.ExternalId).join(", ")}`,
          expected: 0,
          actual: elsewhere.length,
          samples: elsewhere.length
            ? ["The loader created the workbook's account before QBO created its own, so QBO took another name. See fx-account.mjs."]
            : [],
        });
      }
    }

    const foreignTarget = currencyTargets.get("foreignFaceValue");
    if (foreignTarget !== undefined) {
      const foreignInvoices = rowsOf(wb, "11_Invoices")
        .filter((row) => row.CurrencyRef && row.CurrencyRef !== features.homeCurrency)
        .map((row) => lookup(row.ExternalId).record)
        .filter(Boolean);
      const actual = sum(foreignInvoices.map(lineAmountTotal));
      report.add("Currency fidelity", "foreign invoices keep their face value", {
        pass: Math.abs(round2(actual - foreignTarget)) < 0.01,
        detail: `qbo=${actual.toFixed(2)}  target=${foreignTarget.toFixed(2)}`,
        expected: foreignTarget,
        actual,
      });
    }
  }

  // ── 3. Contact-field fidelity (the email drop) ────────────────────────
  for (const source of MASTER_SOURCES.filter((s) => s.contact)) {
    const rows = rowsOf(wb, source.sheet);
    const dropped = [];
    const mismatched = [];
    const truncatedPhones = [];
    let expected = 0;
    let landed = 0;
    let unusable = 0;

    for (const row of rows) {
      const { record } = lookup(row.ExternalId);
      if (!record) continue;
      const normalized = normalizeEmail(row.PrimaryEmailAddr);
      if (!normalized.address) {
        // No valid address existed in the source at all — a seeded defect,
        // not something the loader lost.
        if (String(row.PrimaryEmailAddr || "").trim()) unusable++;
        continue;
      }
      expected++;
      const stored = record.PrimaryEmailAddr?.Address;
      if (!stored) {
        dropped.push(`${row.ExternalId} source ${JSON.stringify(row.PrimaryEmailAddr)} -> QBO has no email`);
      } else if (stored.trim().toLowerCase() !== normalized.address.toLowerCase()) {
        mismatched.push(`${row.ExternalId} expected ${normalized.address}, QBO has ${stored}`);
      } else {
        landed++;
      }

      const phone = normalizePhone(row.PrimaryPhone);
      if (phone.truncated) truncatedPhones.push(`${row.ExternalId} phone truncated to 30 chars`);
    }

    report.add("Contact fidelity", `${source.sheet} emails landed`, {
      pass: dropped.length === 0 && mismatched.length === 0,
      detail:
        `${landed}/${expected} landed, ${dropped.length} dropped, ${mismatched.length} mismatched` +
        (unusable ? `, ${unusable} unusable in source` : ""),
      expected,
      actual: landed,
      samples: [...dropped, ...mismatched],
    });
    if (truncatedPhones.length) {
      report.add("Contact fidelity", `${source.sheet} phones truncated`, {
        pass: true,
        detail: `${truncatedPhones.length} phone(s) exceeded QBO's 30-char limit (expected, source data)`,
        expected: 0,
        actual: truncatedPhones.length,
        samples: truncatedPhones,
      });
    }
  }

  // ── 3b. Reference numbers ─────────────────────────────────────────────
  // Compared against the value the loader sends, not the raw cell: about
  // half of 15_Payments stores its reference through a float ("562556.0"),
  // and a load that sent that text verbatim put 1,954 of them into QBO.
  {
    const wrongRefs = [];
    let compared = 0;
    for (const row of rowsOf(wb, "15_Payments")) {
      const expected = normalizeRefNumber(row.PaymentRefNum).value;
      if (!expected) continue;
      const { record } = lookup(row.ExternalId);
      if (!record) continue;
      compared++;
      const stored = String(record.PaymentRefNum ?? "").trim();
      if (stored !== expected) wrongRefs.push(`${row.ExternalId}: expected ${expected}, QBO has ${stored || "none"}`);
    }
    if (compared) {
      report.add("Reference fidelity", "15_Payments reference numbers landed", {
        pass: wrongRefs.length === 0,
        detail: `${compared - wrongRefs.length}/${compared} match`,
        expected: compared,
        actual: compared - wrongRefs.length,
        samples: wrongRefs,
      });
    }
  }

  // ── 4. Per-transaction amounts ────────────────────────────────────────
  // An aggregate total that is off by $1,000 says nothing about WHICH record
  // moved. Comparing every transaction against the workbook names it, which
  // is the difference between a number to investigate and a record to open.
  for (const source of TXN_SOURCES) {
    if (!source.amount) continue;
    const rows = rowsOf(wb, source.sheet);
    const linesByParent = source.linesSheet
      ? groupBy(rowsOf(wb, source.linesSheet), source.linesKey)
      : null;

    const mismatches = [];
    let compared = 0;
    for (const row of rows) {
      const { record } = lookup(row.ExternalId);
      if (!record) continue;
      const want =
        source.amount.from === "lines"
          ? sum((linesByParent?.get(row.ExternalId) || []).map((line) => line.Amount))
          : round2(Number(row[source.amount.from] || 0));
      const got = round2(
        source.amount.qbo === "lines"
          ? lineAmountTotal(record)
          : source.amount.qbo === "amount"
            ? Number(record.Amount || 0)
            : Number(record.TotalAmt || 0)
      );
      compared++;
      const delta = round2(got - want);
      if (Math.abs(delta) >= 0.01) {
        const docNumber = record.DocNumber ? ` doc=${record.DocNumber}` : "";
        mismatches.push(
          `${row.ExternalId}${docNumber}: workbook ${want.toFixed(2)}, QBO ${got.toFixed(2)} ` +
          `(${delta > 0 ? "+" : ""}${delta.toFixed(2)})`
        );
      }
    }

    if (compared) {
      report.add("Amount fidelity", `${source.sheet} amounts match`, {
        pass: mismatches.length === 0,
        detail: `${compared - mismatches.length}/${compared} match`,
        expected: compared,
        actual: compared - mismatches.length,
        samples: mismatches,
      });
    }
  }

  // ── 4b. Applications ─────────────────────────────────────────────────
  // A payment carries the right amount whether or not it is applied to
  // anything, so amount fidelity cannot see this and neither can the money
  // totals: cash that applies to no invoice still counts as cash received.
  // The difference only shows in the customer's balance, as a credit nobody
  // asked for, while the invoice it was meant to settle stays open or is
  // settled by some other record.
  //
  // That is the shape a load leaves behind when a create is re-sent after an
  // ambiguous failure: QBO already applied the first copy, so the second has
  // nothing left to pay and becomes unapplied cash. This check names the
  // records; `npm run counts -- --compare` counts the extra copies.
  for (const source of TXN_SOURCES) {
    if (!source.applies) continue;
    const { column, txnType } = source.applies;
    const problems = [];
    let compared = 0;

    for (const row of rowsOf(wb, source.sheet)) {
      const target = String(row[column] || "").trim();
      if (!target) continue; // unapplied in the source by design
      const { record } = lookup(row.ExternalId);
      if (!record) continue; // already reported by the mapping check

      compared++;
      const applied = new Set(
        (record.Line || []).flatMap((line) =>
          (line.LinkedTxn || [])
            .filter((link) => link.TxnType === txnType)
            .map((link) => String(link.TxnId))
        )
      );
      const wanted = idMap[target]?.qbo_id ? String(idMap[target].qbo_id) : undefined;

      if (applied.size === 0) {
        problems.push(`${row.ExternalId}: applies to nothing in QBO — should pay ${target} (unapplied cash)`);
      } else if (wanted && !applied.has(wanted)) {
        problems.push(`${row.ExternalId}: applies to ${txnType} ${[...applied].join(", ")}, should pay ${target} (${wanted})`);
      }
    }

    if (compared) {
      report.add("Application fidelity", `${source.sheet} applications landed`, {
        pass: problems.length === 0,
        detail: `${compared - problems.length}/${compared} applied to the right ${txnType.toLowerCase()}`,
        expected: compared,
        actual: compared - problems.length,
        samples: problems,
      });
    }
  }

  // ── 5. Financial totals, recomputed from QBO ──────────────────────────
  // Only records this load created are counted; a sandbox may already hold
  // unrelated sample data that would otherwise skew every total.
  const loadedOf = (sheet, type) => {
    const rows = rowsOf(wb, sheet);
    const out = [];
    for (const row of rows) {
      const { entry, record } = lookup(row.ExternalId);
      if (entry?.type === type && record) out.push(record);
    }
    return out;
  };

  const invoices = loadedOf("11_Invoices", "Invoice");
  const payments = loadedOf("15_Payments", "Payment");
  const creditMemos = loadedOf("13_CreditMemos", "CreditMemo");
  const salesReceipts = loadedOf("16_SalesReceipts", "SalesReceipt");
  const bills = loadedOf("17_Bills", "Bill");
  const billPayments = loadedOf("19_BillPayments", "BillPayment");
  const purchases = loadedOf("20_Expenses", "Purchase");
  const journalEntries = loadedOf("21_JournalEntries", "JournalEntry");
  const purchaseOrders = loadedOf("23_PurchaseOrders", "PurchaseOrder");
  const vendorCredits = loadedOf("25_VendorCredits", "VendorCredit");
  const deposits = loadedOf("27_Deposits", "Deposit");
  const transfers = loadedOf("29_Transfers", "Transfer");
  const creditCardPayments = loadedOf("30_CreditCardPayments", "CreditCardPayment");
  const refundReceipts = loadedOf("31_RefundReceipts", "RefundReceipt");

  const jeLines = journalEntries.flatMap((entry) => entry.Line || []);
  const jeDebits = sum(
    jeLines.filter((l) => l.JournalEntryLineDetail?.PostingType === "Debit").map((l) => l.Amount)
  );
  const jeCredits = sum(
    jeLines.filter((l) => l.JournalEntryLineDetail?.PostingType === "Credit").map((l) => l.Amount)
  );

  // Each of these is computed in both currency bases — see bothBases.
  const invoicedBoth = bothBases(invoices, lineAmountTotal);
  const paymentsBoth = bothBases(payments, (p) => p.TotalAmt);
  const creditMemosBoth = bothBases(creditMemos, lineAmountTotal);
  const salesReceiptsBoth = bothBases(salesReceipts, lineAmountTotal);
  const billedBoth = bothBases(bills, lineAmountTotal);
  const billPaymentsBoth = bothBases(billPayments, (p) => p.TotalAmt);
  const expensesBoth = bothBases(purchases, lineAmountTotal);

  // The face-value figures stay available under their old names: the
  // inventory section and the sales-tax check below compare against what QBO
  // stores on the transaction, which is always transaction currency.
  const totalInvoiced = invoicedBoth.txn;

  // Matched by meaning so a differently-worded workbook still reconciles.
  const mapped = mapMetrics(rowsOf(wb, "_Reconciliation"));
  const flat = (value) => ({ txn: value, home: value });
  const minus = (a, b) => ({ txn: round2(a.txn - b.txn), home: round2(a.home - b.home) });
  const fromQbo = {
    totalInvoiced: invoicedBoth,
    customerPayments: paymentsBoth,
    creditMemos: creditMemosBoth,
    openAR: minus(invoicedBoth, paymentsBoth),
    salesReceipts: salesReceiptsBoth,
    totalBilled: billedBoth,
    billPayments: billPaymentsBoth,
    openAP: minus(billedBoth, billPaymentsBoth),
    expenses: expensesBoth,
    jeDebits: flat(jeDebits),
    jeCredits: flat(jeCredits),
    jeOutOfBalance: flat(round2(jeDebits - jeCredits)),
    // PurchaseOrder and VendorCredit carry their value on account-based
    // lines; RefundReceipt on its one item line. Deposit's sweep lines are
    // LinkedTxn applications, so only TotalAmt is meaningful. Transfer and
    // CreditCardPayment have nothing but a header Amount.
    purchaseOrders: bothBases(purchaseOrders, lineAmountTotal),
    vendorCredits: bothBases(vendorCredits, lineAmountTotal),
    refundReceipts: bothBases(refundReceipts, lineAmountTotal),
    deposits: bothBases(deposits, (deposit) => deposit.TotalAmt),
    transfers: bothBases(transfers, (transfer) => transfer.Amount),
    ccPayments: bothBases(creditCardPayments, (payment) => payment.Amount),
  };

  // ── Inventory fidelity ────────────────────────────────────────────────
  // Amounts cannot tell you whether inventory worked. A stock purchase
  // posted as an account-based expense line carries exactly the right
  // total, so every amount check above passes on a load that moved no stock
  // whatsoever — the bill is right and the warehouse is empty. Quantity is
  // the thing to compare, and _InventoryLedger's closing balance per SKU is
  // what it should be: opening stock, plus everything bought, less
  // everything sold.
  const inventoryRows = rowsOf(wb, "04_Items").filter((row) => String(row.Type).trim() === "Inventory");
  if (inventoryRows.length) {
    // _InventoryLedger buckets its movements by month, so its closing
    // Balance is only as complete as its last bucket: a transaction dated
    // after that bucket moves stock in QBO and is absent from the ledger,
    // and the SKU then reads as a load failure when nothing failed. So the
    // expectation is derived from the movement sheets themselves — the same
    // rows the load posted — and the ledger is checked against that
    // derivation separately, as a statement about the dataset rather than
    // about QBO.
    //
    // Both figures come off the ledger: the closing balance, and the date it
    // closes AS AT. Reading the latest bucket explicitly, rather than taking
    // whichever row happens to come last, means a re-sorted sheet still lands
    // on the real closing figure.
    const ledgerClosing = new Map();
    const ledgerCutoff = new Map();
    for (const entry of rowsOf(wb, "_InventoryLedger")) {
      const bucket = isoDate(entry.Date);
      if (ledgerCutoff.has(entry.ItemRef) && bucket <= ledgerCutoff.get(entry.ItemRef)) continue;
      ledgerCutoff.set(entry.ItemRef, bucket);
      ledgerClosing.set(entry.ItemRef, Number(entry.Balance));
    }
    const derivedClosing = deriveClosingQuantities(wb, inventoryRows);

    const wrongQuantities = [];
    const landedQuantities = [];
    let comparable = 0;
    for (const row of inventoryRows) {
      const { record } = lookup(row.ExternalId);
      if (!record) continue; // already reported as unmapped above
      comparable++;
      // A workbook whose movement sheets are missing still states its
      // opening stock, and that is then the only expectation there is.
      const expected = derivedClosing.has(row.ExternalId)
        ? derivedClosing.get(row.ExternalId)
        : Number(row.QtyOnHand);
      const actual = Number(record.QtyOnHand);
      if (Number.isFinite(actual)) landedQuantities.push(actual);
      if (!Number.isFinite(actual) || actual !== expected) {
        wrongQuantities.push(
          `${row.ExternalId} (${row.Name}) on hand ` +
          `${Number.isFinite(actual) ? actual : "absent"}, expected ${expected}`
        );
      }
    }

    report.add("Inventory fidelity", "04_Items quantity on hand", {
      pass: wrongQuantities.length === 0,
      detail: `${comparable - wrongQuantities.length}/${comparable} SKUs at the expected quantity`,
      expected: comparable,
      actual: comparable - wrongQuantities.length,
      samples: wrongQuantities,
    });

    // Said separately from the QBO comparison above, and about a different
    // thing: this one fails when the workbook disagrees with itself, which
    // is a defect in the dataset and not in the load.
    if (ledgerClosing.size) {
      // A ledger can only be held to the movements up to the bucket it closes
      // on. A transaction dated after that — a return booked in a later
      // period, say — moves stock in QBO and is legitimately absent here, so
      // comparing against every movement ever would report a correct ledger
      // as stale. Comparing within the covered window still catches the thing
      // worth catching: buckets whose own arithmetic does not add up.
      const derivedAtCutoff = deriveClosingQuantities(wb, inventoryRows, ledgerCutoff);
      const staleLedger = [];
      for (const row of inventoryRows) {
        if (!ledgerClosing.has(row.ExternalId) || !derivedAtCutoff.has(row.ExternalId)) continue;
        const stated = ledgerClosing.get(row.ExternalId);
        const derived = derivedAtCutoff.get(row.ExternalId);
        if (stated !== derived) {
          const asAt = ledgerCutoff.get(row.ExternalId);
          staleLedger.push(
            `${row.ExternalId} (${row.Name}) ledger closes at ${stated}, ` +
            `its own transactions${asAt ? ` through ${asAt}` : ""} imply ${derived}`
          );
        }
      }
      report.add("Inventory fidelity", "_InventoryLedger agrees with the transaction sheets", {
        pass: staleLedger.length === 0,
        detail: `${inventoryRows.length - staleLedger.length}/${inventoryRows.length} SKUs agree`,
        expected: inventoryRows.length,
        actual: inventoryRows.length - staleLedger.length,
        samples: staleLedger,
      });
    }

    // Negative stock is QBO accepting a sale it had nothing to sell — it
    // does not fault, it just goes below zero, so nothing else would say so.
    if (landedQuantities.length) {
      const lowest = Math.min(...landedQuantities);
      report.add("Inventory fidelity", "no SKU oversold", {
        pass: lowest >= 0,
        detail: `lowest quantity on hand = ${lowest}`,
        expected: 0,
        actual: lowest,
      });
    }

    // What the stock is worth, and whether QBO agrees with itself about how
    // much there is. Needs QBO's valuation report (`inventoryValuation`, item
    // Id -> { qty, value }); offline callers that fetch none skip both.
    if (inventoryValuation) {
      const expectedValue = fifoValuation(wb, inventoryRows);
      const wrongValue = [];
      const splitQty = [];
      let valued = 0;
      for (const row of inventoryRows) {
        const { record } = lookup(row.ExternalId);
        if (!record) continue;
        const reported = inventoryValuation.get(String(record.Id));
        const expected = expectedValue.get(row.ExternalId);
        valued++;
        if (!reported) {
          wrongValue.push(`${row.ExternalId} (${row.Name}) is missing from QBO's inventory valuation report`);
          continue;
        }
        const delta = round2(reported.value - expected.value);
        if (Math.abs(delta) >= 0.01) {
          wrongValue.push(
            `${row.ExternalId} (${row.Name}) valued ${reported.value.toFixed(2)} for ${reported.qty} unit(s), ` +
            `FIFO expects ${expected.value.toFixed(2)} for ${expected.qty} (${delta > 0 ? "+" : ""}${delta.toFixed(2)})`
          );
        }
        // The item record and the valuation report are two QBO figures for
        // one quantity. They should never differ; when they do, the report
        // follows the costed history, so the record is the stale one.
        if (Number.isFinite(Number(record.QtyOnHand)) && Number(record.QtyOnHand) !== reported.qty) {
          splitQty.push(
            `${row.ExternalId} (${row.Name}): item record says ${record.QtyOnHand} on hand, ` +
            `valuation report says ${reported.qty}`
          );
        }
      }
      report.add("Inventory fidelity", "inventory value matches FIFO", {
        pass: wrongValue.length === 0,
        detail: `${valued - wrongValue.length}/${valued} SKUs valued as expected`,
        expected: valued,
        actual: valued - wrongValue.length,
        samples: wrongValue,
      });
      report.add("Inventory fidelity", "QBO's item quantities agree with its valuation", {
        pass: splitQty.length === 0,
        detail: `${valued - splitQty.length}/${valued} SKUs agree`,
        expected: valued,
        actual: valued - splitQty.length,
        samples: splitQty,
      });
    }

    // The two money figures that only exist because of inventory: what the
    // item-based bill lines bought, and what the item lines on invoices
    // sold. Checked only when the workbook states a target for them.
    const inventoryTargets = mapMetrics(rowsOf(wb, "_Reconciliation"), INVENTORY_METRICS).targets;
    const inventoryItemIds = new Set(
      inventoryRows.map((row) => idMap[row.ExternalId]?.qbo_id).filter(Boolean).map(String)
    );
    const linesOf = (entity) => entity?.Line || [];
    const inventoryMoney = [
      {
        key: "inventoryPurchased",
        name: "Inventory purchased (item-based bill lines)",
        actual: sum(
          bills.flatMap((bill) =>
            linesOf(bill)
              .filter((line) => line.DetailType === "ItemBasedExpenseLineDetail")
              .map((line) => line.Amount)
          )
        ),
      },
      {
        key: "inventoryRevenue",
        name: "Inventory revenue (item lines on invoices)",
        actual: sum(
          invoices.flatMap((invoice) =>
            linesOf(invoice)
              .filter(
                (line) =>
                  line.DetailType === "SalesItemLineDetail" &&
                  inventoryItemIds.has(String(line.SalesItemLineDetail?.ItemRef?.value))
              )
              .map((line) => line.Amount)
          )
        ),
      },
    ];
    for (const { key, name, actual } of inventoryMoney) {
      const target = inventoryTargets.get(key);
      if (target === undefined) continue; // this workbook does not state it
      const delta = round2(actual - target);
      report.add("Inventory fidelity", name, {
        pass: Math.abs(delta) < 0.01,
        detail: `qbo=${actual.toFixed(2).padStart(14)}  target=${target.toFixed(2).padStart(14)}  delta=${delta.toFixed(2)}`,
        expected: target,
        actual,
      });
    }
  }

  for (const metric of METRICS) {
    const target = mapped.targets.get(metric.key);
    const label = mapped.sourceLabels.get(metric.key) || metric.label;
    // The workbook's own label says which currency it counted in.
    const basis = basisOf(mapped, metric.key);
    const actual = fromQbo[metric.key]?.[basis];
    if (target === undefined) {
      report.add("Financial totals (QBO vs workbook)", label, {
        pass: false,
        detail: "no row in _Reconciliation measures this — cannot verify",
        expected: null,
        actual,
      });
      continue;
    }
    const delta = round2(actual - target);
    report.add("Financial totals (QBO vs workbook)", label, {
      pass: Math.abs(delta) < 0.01,
      detail:
        `${basis === "home" ? "home" : "face"} qbo=${actual.toFixed(2).padStart(14)}` +
        `  target=${target.toFixed(2).padStart(14)}  delta=${delta.toFixed(2)}`,
      expected: target,
      actual,
    });
  }

  // QBO's stored TotalAmt can diverge from the sum of the lines when
  // Automated Sales Tax recalculates a transaction — worth surfacing because
  // it changes the company's reports without failing any line-level check.
  const invoiceHeaderTotal = sum(invoices.map((invoice) => invoice.TotalAmt));
  const taxDelta = round2(invoiceHeaderTotal - totalInvoiced);
  report.add("Financial totals (QBO vs workbook)", "Invoice TotalAmt vs line sum", {
    pass: Math.abs(taxDelta) < 0.01,
    detail: `header=${invoiceHeaderTotal.toFixed(2)}  lines=${totalInvoiced.toFixed(2)}  delta=${taxDelta.toFixed(2)} (nonzero usually means Automated Sales Tax)`,
    expected: totalInvoiced,
    actual: invoiceHeaderTotal,
  });

  return { report, classTotals, locationTotals };
}

// The dates a report has to cover to see everything the workbook posted: from
// its earliest transaction to its latest or today, whichever is later.
function reportWindow(wb) {
  const dates = Object.values(wb)
    .flatMap((raw) => (raw?.[0]?.includes("TxnDate") ? sheetToObjects(raw).map((row) => isoDate(row.TxnDate)) : []))
    .filter(Boolean)
    .sort();
  const today = new Date().toISOString().slice(0, 10);
  return { start: dates[0] || "2000-01-01", end: [dates.at(-1), today].filter(Boolean).sort().at(-1) };
}

async function main() {
  const XLSX_PATH = resolveDatasetOrExit();
  const wb = readWorkbook(XLSX_PATH);
  let idMap;
  try {
    idMap = JSON.parse(readFileSync(ID_MAP_PATH, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`No ID map at ${ID_MAP_PATH}. Run a load before reconciling.`);
    }
    throw error;
  }
  if (Object.keys(idMap).length === 0) throw new Error(`ID map ${ID_MAP_PATH} is empty; nothing to reconcile.`);

  // Reads only, so every one of them can be retried: a single 429 used to end
  // the whole reconciliation.
  const client = createQboClient();
  const retry = (fn) => withBackoff(fn, { retries: 5, baseDelayMs: 2000 });
  const qb = { ...client, query: (q) => retry(() => client.query(q)), get: (r) => retry(() => client.get(r)) };

  // An ID map belongs to exactly one realm; reconciling it against a
  // different company would compare unrelated records.
  try {
    const runState = JSON.parse(readFileSync(`${ID_MAP_PATH}.run-state.json`, "utf8"));
    if (runState?.realmId && runState.realmId !== qb.config.realmId) {
      throw new Error(
        `ID map belongs to realm ${runState.realmId} but .env selects ${qb.config.realmId}.`
      );
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  console.log(`Post-load reconciliation — realm ${qb.config.realmId} (${qb.config.environment})`);
  console.log(`ID map: ${ID_MAP_PATH} (${Object.keys(idMap).length} mapped records)`);

  const capabilities = describeCapabilities(await readPreferences(qb));
  console.log(`Company preferences: ${formatCapabilities(capabilities)}`);

  // Fetch every entity type once, paged, and index by QBO id.
  // Indexed under the type the ID MAP records, fetched under the name the
  // QUERY language accepts. The two are the same everywhere except
  // CreditCardPayment, which QBO will only answer to as CreditCardPaymentTxn.
  const queryNames = new Map();
  for (const source of [...MASTER_SOURCES, ...TXN_SOURCES]) {
    if (!queryNames.has(source.type)) queryNames.set(source.type, source.queryEntity || source.type);
  }
  const byType = new Map();
  for (const [type, queryEntity] of queryNames) {
    process.stdout.write(`  fetching ${queryEntity} ...\r`);
    const records = await queryAll(qb, queryEntity);
    byType.set(type, new Map(records.map((record) => [String(record.Id), record])));
  }
  console.log(`  fetched ${queryNames.size} entity types, ${[...byType.values()].reduce((a, m) => a + m.size, 0)} records total`.padEnd(70));

  // The loader writes faults next to this script (or wherever --faults put
  // them); reading them lets the report say why a record is missing.
  let faults = [];
  try {
    faults = JSON.parse(readFileSync(FAULTS_PATH, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  // Realized FX is read from the ledger, not from a balance: QBO reports no
  // CurrentBalance for income and expense accounts. Every account QBO posts
  // FX to (its own subtype) is read, plus the one the workbook's FX row maps
  // to, so a gain landing in the wrong account is seen as well as counted.
  let fxPostings;
  if (detectFeatures(wb).multiCurrency) {
    const accounts = [...(byType.get("Account")?.values() || [])];
    const workbookFxIds = new Set(
      rowsOf(wb, "01_Accounts")
        .filter((row) => isDeferredFxAccountRow(row, { multiCurrency: true }))
        .map((row) => idMap[row.ExternalId]?.qbo_id)
        .filter(Boolean)
        .map(String)
    );
    const fxAccounts = accounts.filter(
      (account) => account.AccountSubType === QBO_FX_SUBTYPE || workbookFxIds.has(String(account.Id))
    );
    const { start, end } = reportWindow(wb);
    fxPostings = [];
    for (const account of fxAccounts) {
      const ledger = await qb.get(
        `reports/GeneralLedger?account=${encodeURIComponent(account.Id)}&start_date=${start}&end_date=${end}&accounting_method=Accrual`
      );
      fxPostings.push(...ledgerPostings(ledger, account));
    }
    console.log(`  read ${fxPostings.length} FX posting(s) from ${fxAccounts.map((a) => a.Name).join(", ") || "no FX account"}`);
  }

  // Inventory value comes from QBO's valuation report, which reads the costed
  // history; the item records' QtyOnHand alone missed a miscosted invoice.
  let inventoryValuation;
  if (rowsOf(wb, "04_Items").some((row) => String(row.Type).trim() === "Inventory")) {
    inventoryValuation = inventoryValuationRows(
      await qb.get(`reports/InventoryValuationSummary?report_date=${reportWindow(wb).end}`)
    );
    console.log(`  read QBO's inventory valuation for ${inventoryValuation.size} item(s)`);
  }

  const { report, classTotals, locationTotals } = reconcile({
    wb, idMap, byType, capabilities, faults, fxPostings, inventoryValuation,
  });

  // ── Output ────────────────────────────────────────────────────────────
  report.print();

  const summary = {
    realmId: qb.config.realmId,
    environment: qb.config.environment,
    generatedAt: new Date().toISOString(),
    idMapPath: ID_MAP_PATH,
    preferences: capabilities,
    classes: {
      expected: classTotals.expected,
      landed: classTotals.landed,
      dropped: classTotals.dropped.length,
      wrong: classTotals.wrong.length,
      blankInSource: classTotals.seededGaps,
    },
    locations: {
      expected: locationTotals.expected,
      landed: locationTotals.landed,
      dropped: locationTotals.dropped.length,
      wrong: locationTotals.wrong.length,
      blankInSource: locationTotals.seededGaps,
    },
    checks: report.checks,
  };
  writeFileSync(REPORT_PATH, JSON.stringify(summary, null, 2));

  console.log(`\n${"═".repeat(68)}`);
  console.log(`Classes  : ${classTotals.landed}/${classTotals.expected} landed  (${classTotals.seededGaps} blank in source by design)`);
  console.log(`Locations: ${locationTotals.landed}/${locationTotals.expected} landed  (${locationTotals.seededGaps} blank in source by design)`);
  const failed = report.failed;
  console.log(`Checks   : ${report.checks.length - failed.length}/${report.checks.length} passed`);
  console.log(`Report   : ${REPORT_PATH}`);

  if (failed.length) {
    console.log(`\n${failed.length} check(s) FAILED:`);
    for (const check of failed) console.log(`  - [${check.section}] ${check.name}: ${check.detail}`);
    process.exitCode = 1;
  } else {
    console.log("\nAll post-load checks passed.");
  }
}

// Only run when invoked directly — importing this module (for the tests that
// exercise reconcile() offline) must not try to reach QBO.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Reconciliation failed: ${error.message}`);
    process.exit(1);
  });
}
