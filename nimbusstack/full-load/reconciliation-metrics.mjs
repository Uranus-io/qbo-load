// The financial metrics both reconcilers check, matched semantically rather
// than by exact label.
//
// These were originally hardcoded as exact strings ("Total customer payments
// (15_Payments)") in three separate files. That made the prose in a
// workbook's _Reconciliation sheet part of the contract: a second workbook
// carrying the same twelve metrics under slightly different names ("Total
// payments (15_Payments)", "Bills (18_Bill_Lines)", "JE debits") failed
// validation even though its data was identical in meaning. The labels are
// documentation for humans; the metric is what it measures.
//
// Each metric is identified by the distinctive words in its label, after
// normalisation. The rules are ordered and mutually exclusive — the first
// match wins — and a label matching none, or a metric matching several
// labels, is reported rather than guessed at.

export function normalizeMetricLabel(label) {
  return String(label || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// ── Which currency is a metric counted in? ────────────────────────────────
//
// A single-currency workbook never had to answer this. A multicurrency one
// does, and answers it inconsistently on purpose: the headline figures are in
// the company's home currency, because that is what a P&L reports and what
// "did the migration land" means to an accountant, while the smaller ones stay
// at face value in whatever currency the transaction was written in.
//
// Rather than hardcode a per-metric constant that a new workbook could
// silently contradict, read it off the label the workbook already writes:
//
//   "Invoiced — home USD"   ->  home     "Credit memos"  ->  txn
//
// Two things make this the right key. It cannot drift out of sync with the
// sheet, because it IS the sheet. And it degrades exactly right for the three
// single-currency workbooks: no label mentions home, every rate is 1, and
// home and face value are the same number anyway.
//
// "home" is checked as a whole word so a metric about, say, a home-office
// expense account does not read as a currency basis.
export function metricBasis(label) {
  return /\bhome\b/.test(normalizeMetricLabel(label)) ? "home" : "txn";
}

// Order matters: the compound cases (open AR/AP, out-of-balance, vendor
// credits, card payments) must be tested before the single-word rules they
// would otherwise satisfy. The six transaction types added in the extended
// workbook made this sharper than it was: "Vendor credits (26)" satisfies the
// jeCredits rule and "CC payments (30)" satisfies customerPayments, so both
// silently stole an existing metric's target until they were given rules of
// their own, ahead of the looser ones.
export const METRICS = [
  {
    key: "openAR",
    label: "Open AR (invoiced - payments)",
    // Mentions both "invoiced" and "payments", so it has to be claimed first.
    match: (n) => n.includes("open ar"),
  },
  {
    key: "openAP",
    label: "Open AP (bills - payments)",
    match: (n) => n.includes("open ap"),
  },
  {
    key: "jeOutOfBalance",
    label: "JE out-of-balance check",
    match: (n) => n.includes("out of balance"),
  },
  {
    key: "vendorCredits",
    label: "Vendor credits (26_VendorCredit_Lines)",
    // Must precede jeCredits, whose "credit" rule would otherwise claim it.
    match: (n) => n.includes("vendor") && n.includes("credit"),
  },
  {
    key: "ccPayments",
    label: "Credit card payments (30_CreditCardPayments)",
    // Must precede both jeCredits (a workbook writing this out in full says
    // "credit card payments") and customerPayments.
    match: (n) => (/\bcc\b/.test(n) || n.includes("credit card")) && n.includes("payment"),
  },
  {
    key: "refundReceipts",
    label: "Refund receipts (31_RefundReceipts)",
    // Ahead of salesReceipts: a workbook may word this "refund receipts
    // (sales returns)".
    match: (n) => n.includes("refund"),
  },
  {
    key: "purchaseOrders",
    label: "Purchase orders (24_PurchaseOrder_Lines)",
    match: (n) => n.includes("purchase order"),
  },
  {
    key: "deposits",
    label: "Deposits (27_Deposits)",
    match: (n) => n.includes("deposit"),
  },
  {
    key: "transfers",
    label: "Transfers (29_Transfers)",
    match: (n) => n.includes("transfer"),
  },
  {
    key: "jeDebits",
    label: "JE debits (22_JE_Lines)",
    match: (n) => n.includes("debit"),
  },
  {
    key: "jeCredits",
    label: "JE credits (22_JE_Lines)",
    // "credit" alone would also claim the credit-memo row.
    match: (n) => n.includes("credit") && !n.includes("memo"),
  },
  {
    key: "creditMemos",
    label: "Total credit memos (14_CreditMemo_Lines)",
    match: (n) => n.includes("credit") && n.includes("memo"),
  },
  {
    key: "salesReceipts",
    label: "Total sales receipts (16_SalesReceipts)",
    match: (n) => n.includes("sales receipt"),
  },
  {
    key: "billPayments",
    label: "Total bill payments (19_BillPayments)",
    match: (n) => n.includes("bill") && n.includes("payment"),
  },
  {
    key: "totalBilled",
    label: "Total billed by vendors (18_Bill_Lines)",
    // "inventory" is excluded for the same reason the compound rules above
    // exist. The MC+Inventory workbook words its stock metric "Inventory
    // purchased (item-based bill lines)", which says "bill", does not say
    // "payment", and therefore satisfied this rule and stole the target from
    // the row that actually measures bills.
    match: (n) => n.includes("bill") && !n.includes("payment") && !n.includes("inventory"),
  },
  {
    key: "expenses",
    label: "Card & bank expenses (20_Expenses)",
    match: (n) => n.includes("expense"),
  },
  {
    key: "customerPayments",
    label: "Total customer payments (15_Payments)",
    match: (n) => n.includes("payment"),
  },
  {
    key: "totalInvoiced",
    label: "Total invoiced (12_Invoice_Lines)",
    // A multicurrency workbook states invoicing twice — once in home currency
    // and once as the foreign face value — and only the first is this metric.
    // The second has a rule of its own in CURRENCY_METRICS; excluding it here
    // is what stops the looser rule claiming it first.
    match: (n) => n.includes("invoic") && !n.includes("foreign"),
  },
];

export const METRIC_KEYS = METRICS.map((metric) => metric.key);

// Inventory metrics live in their own list rather than in METRICS because
// they are conditional on the dataset: a Service-only workbook has no stock
// to measure and must not be failed for the absence of a row about it.
// METRICS stays the set every workbook owes; this is what the post-load
// reconciler's inventory section checks when the workbook states it, matched
// the same way and required of nobody.
//
// Only metrics that can actually be VERIFIED against a loaded company are
// here. Two inventory rows deliberately are not: "Opening inventory value"
// lands in Opening Balance Equity and is not readable back per item, and
// "Minimum stock level across SKUs" is the low-water mark over the whole
// ledger, not the closing quantity QBO reports — comparing it to stock on
// hand would fail a correct load. Both stay unmatched, which is why
// validate reports them as rows no check uses.
export const INVENTORY_METRICS = [
  {
    key: "inventoryPurchased",
    label: "Inventory purchased (item-based bill lines)",
    match: (n) => n.includes("inventory") && n.includes("purchas"),
  },
  {
    key: "inventoryRevenue",
    label: "Inventory revenue (item lines on invoices)",
    match: (n) => n.includes("hardware") && n.includes("revenue"),
  },
];

// The currency counterpart of INVENTORY_METRICS, and conditional the same
// way: a single-currency workbook has no foreign face value to state and no
// realized FX to have earned, and must not be failed for the absence of rows
// about either.
//
// Both are things ONLY a multicurrency load can be judged on, and both are
// checked after the load rather than being required up front:
//
//   foreignFaceValue  what the foreign invoices say on their face, in CAD and
//                     EUR, before conversion. The home-currency figure is the
//                     ordinary totalInvoiced metric; this is the other half,
//                     and a load can get one right while getting the other
//                     wrong — sending the right numbers at the wrong rate
//                     reconciles on face value and nowhere else.
//
//   realizedFx        QBO's own arithmetic, not the workbook's. A foreign
//                     invoice settled at a later month's rate is worth a
//                     different number of home dollars than it was booked at,
//                     and QBO posts the difference to Exchange Gain or Loss by
//                     itself. _FXSummary states the expected total per
//                     invoice/payment pair. Nothing the loader SENDS produces
//                     this figure, which is exactly why it is worth checking:
//                     it is the one number that proves QBO understood the
//                     rates rather than merely storing them.
export const CURRENCY_METRICS = [
  {
    key: "foreignFaceValue",
    label: "Invoiced — foreign face value",
    match: (n) => n.includes("foreign") && n.includes("face"),
  },
  {
    key: "realizedFx",
    label: "Realized FX gain/(loss)",
    match: (n) => n.includes("realized") || (n.includes("fx") && (n.includes("gain") || n.includes("loss"))),
  },
];

// Maps a workbook's _Reconciliation rows onto the canonical metric keys.
// Returns the matched targets plus anything that could not be placed, so a
// caller can fail loudly instead of silently missing a check.
// `metrics` selects which list to match against: METRICS by default, or
// INVENTORY_METRICS for the conditional inventory set.
export function mapMetrics(rows, metrics = METRICS) {
  const targets = new Map();
  const sourceLabels = new Map();
  const bases = new Map();
  const unrecognised = [];
  const duplicates = [];

  for (const row of rows) {
    const label = row.Metric;
    if (!label) continue;
    const normalized = normalizeMetricLabel(label);
    const metric = metrics.find((candidate) => candidate.match(normalized));
    if (!metric) {
      unrecognised.push(label);
      continue;
    }
    if (targets.has(metric.key)) {
      duplicates.push(`${metric.key}: both "${sourceLabels.get(metric.key)}" and "${label}"`);
      continue;
    }
    targets.set(metric.key, Number(row.Value));
    sourceLabels.set(metric.key, label);
    // Read off the workbook's own wording — see metricBasis.
    bases.set(metric.key, metricBasis(label));
  }

  const missing = metrics.filter((metric) => !targets.has(metric.key));
  return { targets, sourceLabels, bases, missing, unrecognised, duplicates };
}

// The basis a caller should compute a metric in, defaulting to face value for
// a metric this workbook does not state (and therefore will not be compared).
export function basisOf(mapped, key) {
  return mapped.bases?.get(key) || "txn";
}
