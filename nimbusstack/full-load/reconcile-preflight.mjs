// Pre-flight check: sums the raw xlsx data ourselves and diffs against the
// workbook's own `_Reconciliation` sheet targets. This validates that the
// parser (xlsx-reader.mjs) and our reading of the source data are correct
// BEFORE any QBO API call is made — cheap, no network, no auth needed.
//
// The post-load counterpart is reconcile-postload.mjs, which asks the same
// questions of the company after the load.
//
// ── Currency basis ────────────────────────────────────────────────────────
//
// A multicurrency workbook states some figures in the company's home currency
// and others at the face value of whatever currency the transaction was
// written in, and it says which in the label of each row ("Invoiced — home
// USD" versus plain "Credit memos"). So every metric is computed BOTH ways
// and the comparison picks the basis the label asks for — see metricBasis in
// reconciliation-metrics.mjs.
//
// Home totals are read from the HomeTotalAmt column rather than recomputed as
// amount x rate. That is not a shortcut, it is the only correct reading: the
// workbook rounds each row's home value to the cent as it writes it, so the
// sum of the column and the sum of the products differ by a few cents on
// 4,631 invoices. The column is what the company will hold.
//
// For a single-currency workbook none of this signifies: no label says home,
// every rate is 1, and both bases are the same number.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { datasetPath } from "./dataset-path.mjs";
import { detectFeatures, formatFeatures } from "./dataset-features.mjs";
import {
  CURRENCY_METRICS,
  INVENTORY_METRICS,
  METRICS,
  basisOf,
  mapMetrics,
} from "./reconciliation-metrics.mjs";

function round2(n) {
  return Math.round(n * 100) / 100;
}

// A workbook missing a sheet reports as "nothing to sum" rather than
// crashing, the same contract reconcile-postload's rowsOf() keeps. The
// previous version of this file indexed fourteen sheets unguarded at module
// scope, so a workbook without one of them died on import with a TypeError
// before printing a word about what was wrong.
function rowsOf(wb, sheet) {
  const raw = wb?.[sheet];
  return raw ? sheetToObjects(raw) : [];
}

function sum(rows, field) {
  return round2(rows.reduce((acc, r) => acc + Number(r[field] || 0), 0));
}

// Both bases for one figure.
//
// `txn` is the face value: the amounts exactly as the sheet writes them.
// `home` prefers the pre-rounded HomeTotalAmt column on the header rows and
// falls back to the face value, which is right for a single-currency
// workbook and for the all-home sheets (20_Expenses) that carry no column.
function bothBases(faceRows, faceField, homeRows) {
  const txn = sum(faceRows, faceField);
  const hasHome = (homeRows || []).some((r) => String(r.HomeTotalAmt ?? "").trim() !== "");
  return { txn, home: hasHome ? sum(homeRows, "HomeTotalAmt") : txn };
}

function subtract(a, b) {
  return { txn: round2(a.txn - b.txn), home: round2(a.home - b.home) };
}

// Every metric the two reconcilers share, computed from the workbook alone.
// Exported as a pure function over an already-read workbook so it can be
// tested without a file, a network or a process exit.
export function computePreflight(wb) {
  const invoiceHeaders = rowsOf(wb, "11_Invoices");
  const creditMemoHeaders = rowsOf(wb, "13_CreditMemos");
  const billHeaders = rowsOf(wb, "17_Bills");
  const poHeaders = rowsOf(wb, "23_PurchaseOrders");
  const vendorCreditHeaders = rowsOf(wb, "25_VendorCredits");

  const payments = rowsOf(wb, "15_Payments");
  const billPayments = rowsOf(wb, "19_BillPayments");
  const salesReceipts = rowsOf(wb, "16_SalesReceipts");
  const expenses = rowsOf(wb, "20_Expenses");
  const transfers = rowsOf(wb, "29_Transfers");
  const creditCardPayments = rowsOf(wb, "30_CreditCardPayments");
  const refundReceipts = rowsOf(wb, "31_RefundReceipts");
  const jeLines = rowsOf(wb, "22_JE_Lines");

  // Line sheets are summed at their most granular level — the same reason
  // totalInvoiced comes from 12_Invoice_Lines rather than the headers: a
  // header whose TotalAmt has drifted from its own lines shows up here,
  // offline, instead of at reconcile time. The home figure has to come from
  // the header, because only the header carries HomeTotalAmt.
  const totalInvoiced = bothBases(rowsOf(wb, "12_Invoice_Lines"), "Amount", invoiceHeaders);
  const creditMemos = bothBases(rowsOf(wb, "14_CreditMemo_Lines"), "Amount", creditMemoHeaders);
  const totalBilled = bothBases(rowsOf(wb, "18_Bill_Lines"), "Amount", billHeaders);
  const purchaseOrders = bothBases(rowsOf(wb, "24_PurchaseOrder_Lines"), "Amount", poHeaders);
  const vendorCredits = bothBases(rowsOf(wb, "26_VendorCredit_Lines"), "Amount", vendorCreditHeaders);

  const customerPayments = bothBases(payments, "TotalAmt", payments);
  const billPaymentTotal = bothBases(billPayments, "TotalAmt", billPayments);
  const salesReceiptTotal = bothBases(salesReceipts, "Amount", salesReceipts);
  const expenseTotal = bothBases(expenses, "Amount", expenses);
  const transferTotal = bothBases(transfers, "Amount", transfers);
  const ccPaymentTotal = bothBases(creditCardPayments, "Amount", creditCardPayments);
  const refundTotal = bothBases(refundReceipts, "Amount", refundReceipts);

  // Deposits have no currency columns in any workbook — they sweep records
  // already denominated in the deposit account's own currency.
  const depositTotal = bothBases(rowsOf(wb, "28_Deposit_Lines"), "Amount", []);

  const jeDebits = bothBases(jeLines.filter((l) => l.PostingType === "Debit"), "Amount", []);
  const jeCredits = bothBases(jeLines.filter((l) => l.PostingType === "Credit"), "Amount", []);

  const computed = {
    totalInvoiced,
    customerPayments,
    creditMemos,
    openAR: subtract(totalInvoiced, customerPayments),
    salesReceipts: salesReceiptTotal,
    totalBilled,
    billPayments: billPaymentTotal,
    openAP: subtract(totalBilled, billPaymentTotal),
    expenses: expenseTotal,
    jeDebits,
    jeCredits,
    jeOutOfBalance: subtract(jeDebits, jeCredits),
    purchaseOrders,
    vendorCredits,
    deposits: depositTotal,
    transfers: transferTotal,
    ccPayments: ccPaymentTotal,
    refundReceipts: refundTotal,
  };

  // ── Conditional metrics ────────────────────────────────────────────────
  // Only computed when the workbook carries the feature, and only compared
  // when it states the row — the same opt-in contract INVENTORY_METRICS has
  // had since the inventory workbooks arrived.
  const features = detectFeatures(wb);

  if (features.multiCurrency) {
    const foreign = invoiceHeaders.filter(
      (r) => r.CurrencyRef && r.CurrencyRef !== features.homeCurrency
    );
    // Face value of the foreign invoices only — the home-currency half of the
    // same question is the ordinary totalInvoiced metric.
    const face = sum(foreign, "TotalAmt");
    computed.foreignFaceValue = { txn: face, home: face };
    // Realized FX is QBO's arithmetic, so the workbook states the expectation
    // per invoice/payment pair rather than the loader deriving it.
    const fx = sum(rowsOf(wb, "_FXSummary"), "RealizedFX_USD");
    computed.realizedFx = { txn: fx, home: fx };
  }

  if (features.inventory) {
    const inventoryIds = new Set(
      rowsOf(wb, "04_Items")
        .filter((r) => String(r.Type).trim() === "Inventory")
        .map((r) => r.ExternalId)
    );
    const stockLines = rowsOf(wb, "18_Bill_Lines").filter(
      (l) => String(l.LineType || "").trim() === "ItemBased"
    );
    const purchased = sum(stockLines, "Amount");
    computed.inventoryPurchased = { txn: purchased, home: purchased };

    const itemLines = rowsOf(wb, "12_Invoice_Lines").filter((l) => inventoryIds.has(l.ItemRef));
    const revenue = sum(itemLines, "Amount");
    computed.inventoryRevenue = { txn: revenue, home: revenue };
  }

  return { computed, features };
}

// One metric's verdict, in the basis its own label asked for.
function compare(mapped, key, computed) {
  const basis = basisOf(mapped, key);
  const value = computed?.[basis];
  const target = mapped.targets.get(key);
  const delta = round2(value - target);
  return { basis, value, target, delta, pass: Math.abs(delta) < 0.01 };
}

function main() {
  let file;
  try {
    file = datasetPath();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  const wb = readWorkbook(file);
  const rows = rowsOf(wb, "_Reconciliation");
  if (!rows.length) {
    console.error(`${path.basename(file)} has no _Reconciliation sheet to check against.`);
    process.exit(1);
  }

  // Metrics are matched by meaning, so a workbook that words its labels
  // differently still reconciles (see reconciliation-metrics.mjs).
  const mapped = mapMetrics(rows);
  if (mapped.missing.length) {
    console.error("This workbook's _Reconciliation sheet is missing metrics:");
    for (const metric of mapped.missing) console.error(`  no row measures "${metric.label}"`);
    process.exit(1);
  }

  const { computed, features } = computePreflight(wb);

  console.log(`Pre-flight reconciliation: ${path.basename(file)}`);
  console.log(`Dataset: ${formatFeatures(features)}\n`);

  let allPass = true;
  const report = (metric, group) => {
    const { basis, value, target, delta, pass } = compare(group, metric.key, computed[metric.key]);
    if (!pass) allPass = false;
    // Print the workbook's own wording so the output matches the sheet.
    const label = group.sourceLabels.get(metric.key) || metric.label;
    console.log(
      `${pass ? "PASS" : "FAIL"}  ${label.padEnd(44)} ${basis === "home" ? "home" : "face"}` +
        ` computed=${value.toFixed(2).padStart(14)}  target=${target.toFixed(2).padStart(14)}  delta=${delta.toFixed(2)}`
    );
  };

  for (const metric of METRICS) report(metric, mapped);

  // The conditional sets, each matched against its own list and each checked
  // only for the rows this workbook actually states.
  for (const [title, list] of [["Currency", CURRENCY_METRICS], ["Inventory", INVENTORY_METRICS]]) {
    const group = mapMetrics(rows, list);
    const stated = list.filter((metric) => group.targets.has(metric.key));
    if (!stated.length) continue;
    console.log(`\n${title}:`);
    for (const metric of stated) report(metric, group);
  }

  console.log(allPass ? "\nAll checks passed." : "\nSome checks FAILED — investigate before running a live load.");
  process.exit(allPass ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
