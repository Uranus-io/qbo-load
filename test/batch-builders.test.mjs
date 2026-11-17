import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBill,
  buildCreditCardPayment,
  buildCustomer,
  buildDeposit,
  buildInvoice,
  buildItem,
  buildJournalEntry,
  buildPayment,
  buildPurchase,
  buildPurchaseOrder,
  buildRefundReceipt,
  buildTransfer,
  buildVendorCredit,
} from "../nimbusstack/full-load/batch-builders.mjs";

// Identity resolver: the mapped QBO id is just the ExternalId with a prefix,
// so assertions can state exactly which reference was expected.
const resolve = (externalId) => (externalId ? `QBO-${externalId}` : undefined);
const collect = () => {
  const warnings = [];
  return { warnings, ctx: (caps) => ({ caps, warn: (w) => warnings.push(w) }) };
};

const PER_LINE = { classTracking: true, classPerLine: true, classPerTxn: false, trackDepartments: true };
const PER_TXN = { classTracking: true, classPerLine: false, classPerTxn: true, trackDepartments: true };
const NOTHING = { classTracking: false, classPerLine: false, classPerTxn: false, trackDepartments: false };

const invoiceRow = {
  ExternalId: "INV-1",
  CustomerRef: "CUST-1",
  ClassRef: "CLASS-1",
  LocationRef: "LOC-1",
  TxnDate: "2026-01-05",
};
const invoiceLines = [{ ItemRef: "ITEM-1", Qty: "1", UnitPrice: "100", Amount: "100" }];

test("per-line company puts the invoice class on the line, with the location on the header", () => {
  const { warnings, ctx } = collect();
  const body = buildInvoice(invoiceRow, invoiceLines, resolve, ctx(PER_LINE));
  assert.equal(body.Line[0].SalesItemLineDetail.ClassRef.value, "QBO-CLASS-1");
  assert.equal(body.ClassRef, undefined);
  assert.equal(body.DepartmentRef.value, "QBO-LOC-1");
  assert.deepEqual(warnings, []);
});

// Header vs line placement is not cosmetic: QBO reads only the one the
// company's preference selects and ignores the other.
test("per-transaction company puts the invoice class on the header instead", () => {
  const { warnings, ctx } = collect();
  const body = buildInvoice(invoiceRow, invoiceLines, resolve, ctx(PER_TXN));
  assert.equal(body.ClassRef.value, "QBO-CLASS-1");
  assert.equal(body.Line[0].SalesItemLineDetail.ClassRef, undefined);
  assert.deepEqual(warnings, []);
});

test("with tracking off the class and location are omitted AND reported", () => {
  const { warnings, ctx } = collect();
  const body = buildInvoice(invoiceRow, invoiceLines, resolve, ctx(NOTHING));
  assert.equal(body.ClassRef, undefined);
  assert.equal(body.DepartmentRef, undefined);
  assert.equal(body.Line[0].SalesItemLineDetail.ClassRef, undefined);
  assert.deepEqual(warnings.map((w) => w.code).sort(), ["class-not-supported", "location-not-supported"]);
});

test("bill and purchase classes ride the line detail and need per-line tracking", () => {
  const { ctx } = collect();
  const billRow = { ExternalId: "BILL-1", VendorRef: "VEND-1", ClassRef: "CLASS-2", LocationRef: "LOC-2" };
  const bill = buildBill(billRow, [{ ExpenseAccountRef: "ACC-1", Amount: "50" }], resolve, ctx(PER_LINE));
  assert.equal(bill.Line[0].AccountBasedExpenseLineDetail.ClassRef.value, "QBO-CLASS-2");
  assert.equal(bill.DepartmentRef.value, "QBO-LOC-2");

  const purchaseRow = {
    ExternalId: "EXP-1", PaymentType: "Cash", PaymentAccountRef: "ACC-2",
    ExpenseAccountRef: "ACC-3", Amount: "25", ClassRef: "CLASS-3", LocationRef: "LOC-3",
  };
  const purchase = buildPurchase(purchaseRow, resolve, undefined, ctx(PER_LINE));
  assert.equal(purchase.Line[0].AccountBasedExpenseLineDetail.ClassRef.value, "QBO-CLASS-3");
  assert.equal(purchase.DepartmentRef.value, "QBO-LOC-3");
});

// Bill/Purchase/JournalEntry have no header ClassRef in the QBO API, so a
// per-transaction-only company cannot store their class at all.
test("per-transaction-only tracking reports that bill and JE classes cannot land", () => {
  const { warnings, ctx } = collect();
  buildBill(
    { ExternalId: "BILL-2", VendorRef: "VEND-1", ClassRef: "CLASS-2" },
    [{ ExpenseAccountRef: "ACC-1", Amount: "50" }],
    resolve,
    ctx(PER_TXN)
  );
  buildJournalEntry(
    { ExternalId: "JE-1", ClassRef: "CLASS-4" },
    [{ PostingType: "Debit", AccountRef: "ACC-1", Amount: "10" }],
    resolve,
    ctx(PER_TXN)
  );
  assert.equal(warnings.length, 2);
  assert.deepEqual([...new Set(warnings.map((w) => w.code))], ["class-not-supported"]);
});

test("journal entry class goes on every line under per-line tracking", () => {
  const { ctx } = collect();
  const body = buildJournalEntry(
    { ExternalId: "JE-2", ClassRef: "CLASS-5" },
    [
      { PostingType: "Debit", AccountRef: "ACC-1", Amount: "10" },
      { PostingType: "Credit", AccountRef: "ACC-2", Amount: "10" },
    ],
    resolve,
    ctx(PER_LINE)
  );
  for (const line of body.Line) {
    assert.equal(line.JournalEntryLineDetail.ClassRef.value, "QBO-CLASS-5");
  }
});

test("a blank source class is a seeded gap, not a warning", () => {
  const { warnings, ctx } = collect();
  const body = buildInvoice(
    { ExternalId: "INV-2", CustomerRef: "CUST-1", ClassRef: "", LocationRef: "" },
    invoiceLines,
    resolve,
    ctx(PER_LINE)
  );
  assert.equal(body.ClassRef, undefined);
  assert.equal(body.DepartmentRef, undefined);
  assert.deepEqual(warnings, []);
});

test("a multi-address customer now loads with an email and the extras reported", () => {
  const { warnings, ctx } = collect();
  const body = buildCustomer(
    { ExternalId: "CUST-2", DisplayName: "Smith Roth", PrimaryEmailAddr: "kevin@smithroth.com;billing@smithroth.com" },
    resolve,
    undefined,
    ctx(PER_LINE)
  );
  assert.equal(body.PrimaryEmailAddr.Address, "kevin@smithroth.com");
  assert.equal(warnings[0].code, "email-extras-dropped");
  assert.equal(warnings[0].externalId, "CUST-2");
});

test("builders keep working with no context (dry-run and worklist paths)", () => {
  const body = buildInvoice(invoiceRow, invoiceLines, resolve);
  assert.equal(body.Line[0].SalesItemLineDetail.ClassRef.value, "QBO-CLASS-1");
  assert.equal(body.DepartmentRef.value, "QBO-LOC-1");
});

// ── The six transaction types added by the extended workbook ─────────────

// POStatus is the whole point of loading purchase orders: it decides whether
// QBO shows an open commitment or a closed one.
test("a purchase order carries its status and account-based lines", () => {
  const po = buildPurchaseOrder(
    { ExternalId: "PO-1", VendorRef: "VEND-1", APAccountRef: "ACC-AP", POStatus: "Closed", DocNumber: "PO-1", TxnDate: "2026-04-15" },
    [
      { ExpenseAccountRef: "ACC-6700", Description: "Laptops", Amount: "32900" },
      { ExpenseAccountRef: "ACC-6700", Description: "Docks", Amount: "6440" },
    ],
    resolve
  );
  assert.equal(po.POStatus, "Closed");
  assert.deepEqual(po.VendorRef, { value: "QBO-VEND-1" });
  assert.deepEqual(po.APAccountRef, { value: "QBO-ACC-AP" });
  assert.equal(po.Line.length, 2);
  assert.equal(po.Line[0].DetailType, "AccountBasedExpenseLineDetail");
  assert.deepEqual(po.Line[0].AccountBasedExpenseLineDetail.AccountRef, { value: "QBO-ACC-6700" });
  assert.equal(po.Line[0].Amount + po.Line[1].Amount, 39340);
});

// Unapplied on purpose, mirroring the unapplied customer credit memos. A
// LinkedTxn here would apply the credit to a bill and destroy the demo.
test("a vendor credit is left unapplied", () => {
  const vc = buildVendorCredit(
    { ExternalId: "VC-1", VendorRef: "VEND-1", APAccountRef: "ACC-AP", TxnDate: "2026-02-11", Memo: "Unapplied vendor credit" },
    [{ ExpenseAccountRef: "ACC-5000", Description: "AWS true-up", Amount: "4820" }],
    resolve
  );
  assert.equal(vc.LinkedTxn, undefined);
  assert.equal(vc.PrivateNote, "Unapplied vendor credit");
  assert.equal(vc.Line[0].Amount, 4820);
});

// The two kinds of deposit line are structurally different, and getting one
// wrong is silent: a sweep line carrying a DetailType posts new money instead
// of clearing Undeposited Funds, so the same cash lands in the company twice.
test("a deposit sweeps by LinkedTxn and posts by DepositLineDetail", () => {
  const deposit = buildDeposit(
    { ExternalId: "DEP-1", DepositToAccountRef: "ACC-1000", TxnDate: "2026-07-02", Memo: "sweep" },
    [
      { LineNum: "1", LinkedTxnType: "Payment", LinkedTxnExternalId: "PAY-9", AccountRef: "", Description: "x", Amount: "913" },
      { LineNum: "2", LinkedTxnType: "SalesReceipt", LinkedTxnExternalId: "SR-9", AccountRef: "", Description: "y", Amount: "49" },
      { LineNum: "3", LinkedTxnType: "", LinkedTxnExternalId: "", AccountRef: "ACC-4900", Description: "Interest", Amount: "412.36" },
    ],
    resolve
  );
  assert.deepEqual(deposit.DepositToAccountRef, { value: "QBO-ACC-1000" });

  const [payment, receipt, interest] = deposit.Line;
  assert.deepEqual(payment.LinkedTxn, [{ TxnId: "QBO-PAY-9", TxnType: "Payment", TxnLineId: "0" }]);
  assert.equal(payment.DetailType, undefined, "a sweep line must not carry a DetailType");
  assert.equal(payment.DepositLineDetail, undefined);

  assert.deepEqual(receipt.LinkedTxn, [{ TxnId: "QBO-SR-9", TxnType: "SalesReceipt", TxnLineId: "0" }]);

  assert.equal(interest.LinkedTxn, undefined);
  assert.equal(interest.DetailType, "DepositLineDetail");
  assert.deepEqual(interest.DepositLineDetail.AccountRef, { value: "QBO-ACC-4900" });
  assert.equal(interest.Amount, 412.36);
});

// Transfer and CreditCardPayment are the two entities here with no Line array
// at all — their whole value is the header Amount, which is why the
// reconciler needs its "amount" read mode for them.
test("a transfer is a header-only transaction between two banks", () => {
  const transfer = buildTransfer(
    { ExternalId: "TRF-1", FromAccountRef: "ACC-1000", ToAccountRef: "ACC-1010", Amount: "500000", TxnDate: "2025-09-30", Memo: "sweep" },
    resolve
  );
  assert.deepEqual(transfer.FromAccountRef, { value: "QBO-ACC-1000" });
  assert.deepEqual(transfer.ToAccountRef, { value: "QBO-ACC-1010" });
  assert.equal(transfer.Amount, 500000);
  assert.equal(transfer.Line, undefined);
});

test("a credit card payment names the bank it comes from and the card it pays", () => {
  const payment = buildCreditCardPayment(
    { ExternalId: "CCP-1", BankAccountRef: "ACC-1000", CreditCardAccountRef: "ACC-2050", Amount: "16240.55", TxnDate: "2026-04-05", Memo: "Brex" },
    resolve
  );
  assert.deepEqual(payment.BankAccountRef, { value: "QBO-ACC-1000" });
  assert.deepEqual(payment.CreditCardAccountRef, { value: "QBO-ACC-2050" });
  assert.equal(payment.Amount, 16240.55);
  assert.equal(payment.Line, undefined);
});

// A refund receipt is a sales receipt run backwards, and reads its one line
// straight off the header row the same way.
test("a refund receipt builds one item line from the header row", () => {
  const refund = buildRefundReceipt(
    {
      ExternalId: "RR-1", CustomerRef: "CUST-1", PaymentMethodRef: "PM-01", DepositToAccountRef: "ACC-1050",
      DocNumber: "RR-1", TxnDate: "2026-07-04", ItemRef: "ITEM-01", Description: "Refund", Qty: "1",
      UnitPrice: "49", Amount: "49", Memo: "Refund of SR-70001",
    },
    resolve
  );
  assert.deepEqual(refund.CustomerRef, { value: "QBO-CUST-1" });
  assert.deepEqual(refund.DepositToAccountRef, { value: "QBO-ACC-1050" });
  assert.equal(refund.PrivateNote, "Refund of SR-70001");
  assert.equal(refund.Line.length, 1);
  assert.equal(refund.Line[0].DetailType, "SalesItemLineDetail");
  assert.deepEqual(refund.Line[0].SalesItemLineDetail.ItemRef, { value: "QBO-ITEM-01" });
  assert.equal(refund.Line[0].Amount, 49);
});

// Three of these have no ClassRef in the QBO API at all, and the workbook
// leaves the rest unclassed deliberately. Sending a class here would be
// accepted, silently dropped, and counted as a loss that never happened.
test("none of the added types sends a class or a location", () => {
  const withClassColumns = { ClassRef: "CLASS-1", LocationRef: "LOC-1" };
  const built = [
    buildPurchaseOrder({ ExternalId: "PO-1", VendorRef: "VEND-1", ...withClassColumns }, [{ ExpenseAccountRef: "ACC-1", Amount: "1" }], resolve),
    buildVendorCredit({ ExternalId: "VC-1", VendorRef: "VEND-1", ...withClassColumns }, [{ ExpenseAccountRef: "ACC-1", Amount: "1" }], resolve),
    buildDeposit({ ExternalId: "DEP-1", DepositToAccountRef: "ACC-1", ...withClassColumns }, [{ AccountRef: "ACC-2", Amount: "1" }], resolve),
    buildTransfer({ ExternalId: "TRF-1", FromAccountRef: "ACC-1", ToAccountRef: "ACC-2", Amount: "1", ...withClassColumns }, resolve),
    buildCreditCardPayment({ ExternalId: "CCP-1", BankAccountRef: "ACC-1", CreditCardAccountRef: "ACC-2", Amount: "1", ...withClassColumns }, resolve),
    buildRefundReceipt({ ExternalId: "RR-1", CustomerRef: "CUST-1", ItemRef: "ITEM-1", Qty: "1", UnitPrice: "1", Amount: "1", ...withClassColumns }, resolve),
  ];
  for (const payload of built) {
    const json = JSON.stringify(payload);
    assert.ok(!json.includes("ClassRef"), `class leaked into ${json}`);
    assert.ok(!json.includes("DepartmentRef"), `location leaked into ${json}`);
  }
});

// ── Item type branching ───────────────────────────────────────────────────
// QBO treats an Inventory item as a different payload from a Service one and
// rejects the create (business validation error 6000) if the stock fields are
// missing. The 8 Inventory items in the extended workbook failed exactly this
// way, and took 300 invoice lines referencing them down with them.

const SERVICE_ITEM = {
  ExternalId: "ITEM-01",
  Name: "Starter Plan",
  Type: "Service",
  Description: "Monthly subscription",
  UnitPrice: "49",
  IncomeAccountRef: "ACC-4000",
  TrackQtyOnHand: "0",
  QtyOnHand: "",
  InvStartDate: "",
  AssetAccountRef: "",
  ExpenseAccountRef: "",
  PurchaseCost: "",
};

const INVENTORY_ITEM = {
  ExternalId: "ITEM-30",
  Name: "Edge Gateway EG-100",
  Type: "Inventory",
  Description: "4-port, 8GB, fanless",
  UnitPrice: "1450",
  IncomeAccountRef: "ACC-4100",
  TrackQtyOnHand: "1",
  QtyOnHand: "21",
  InvStartDate: "2025-07-01",
  AssetAccountRef: "ACC-1400",
  ExpenseAccountRef: "ACC-5400",
  PurchaseCost: "845",
};

test("a service item sends no stock fields, even when the columns exist", () => {
  const body = buildItem(SERVICE_ITEM, resolve);
  assert.equal(body.Type, "Service");
  assert.equal(body.UnitPrice, 49);
  assert.deepEqual(body.IncomeAccountRef, { value: "QBO-ACC-4000" });
  for (const field of ["TrackQtyOnHand", "QtyOnHand", "InvStartDate", "AssetAccountRef", "ExpenseAccountRef"]) {
    assert.ok(!(field in body), `${field} must not be sent on a Service item`);
  }
});

test("an inventory item carries the five fields QBO requires", () => {
  const body = buildItem(INVENTORY_ITEM, resolve);
  assert.equal(body.Type, "Inventory");
  assert.equal(body.TrackQtyOnHand, true);
  assert.equal(body.QtyOnHand, 21);
  assert.equal(body.InvStartDate, "2025-07-01");
  assert.deepEqual(body.AssetAccountRef, { value: "QBO-ACC-1400" });
  assert.deepEqual(body.ExpenseAccountRef, { value: "QBO-ACC-5400" });
  assert.deepEqual(body.IncomeAccountRef, { value: "QBO-ACC-4100" });
  assert.equal(body.PurchaseCost, 845);
});

// A blank would otherwise reach QBO as { value: undefined } and come back as
// an opaque 6000 fault naming nothing.
test("an inventory item missing a stock field fails at build time, naming the column", () => {
  assert.throws(
    () => buildItem({ ...INVENTORY_ITEM, AssetAccountRef: "" }, resolve),
    /ITEM-30 .* is missing AssetAccountRef/
  );
  assert.throws(
    () => buildItem({ ...INVENTORY_ITEM, QtyOnHand: "", InvStartDate: "" }, resolve),
    /missing QtyOnHand, InvStartDate/
  );
});

// The company setting is not something a payload can work around, so the
// builder still emits the item — the preference gate is what stops the load.
// The warning exists for --ignore-preferences runs, which proceed anyway.
test("an inventory item on a company that does not track quantity warns", () => {
  const { warnings, ctx } = collect();
  const body = buildItem(INVENTORY_ITEM, resolve, null, ctx({ ...PER_LINE, trackInventory: false }));
  assert.equal(body.Type, "Inventory");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].externalId, "ITEM-30");
  assert.match(warnings[0].reason, /Track quantity on hand/);
});

test("an inventory item on a capable company warns about nothing", () => {
  const { warnings, ctx } = collect();
  buildItem(INVENTORY_ITEM, resolve, null, ctx({ ...PER_LINE, trackInventory: true }));
  assert.deepEqual(warnings, []);
});

// ── Item-based expense lines ────────────────────────────────────────────
// A stock purchase is a different line shape, not an expense line with an
// item attached. Sending it as AccountBasedExpenseLineDetail with a blank
// account is what cost 22 bills and 3 purchase orders a QBO 2020 fault —
// and had the account been present instead, the money would have posted
// correctly while stock never moved.
test("an item-based bill line buys a quantity rather than posting to an account", () => {
  const { ctx } = collect();
  const bill = buildBill(
    { ExternalId: "BILL-29001", VendorRef: "VEND-9001", APAccountRef: "ACC-2000", ClassRef: "CLASS-5", TxnDate: "2025-07-03" },
    [{ LineType: "ItemBased", ItemRef: "ITEM-30", Qty: "9", UnitCost: "845", Amount: "7605", Description: "EG-100 stock" }],
    resolve,
    ctx(PER_LINE)
  );
  const line = bill.Line[0];
  assert.equal(line.DetailType, "ItemBasedExpenseLineDetail");
  assert.equal(line.Amount, 7605);
  assert.deepEqual(line.ItemBasedExpenseLineDetail.ItemRef, { value: "QBO-ITEM-30" });
  assert.equal(line.ItemBasedExpenseLineDetail.Qty, 9);
  // QBO calls the per-unit cost UnitPrice on the purchase side too.
  assert.equal(line.ItemBasedExpenseLineDetail.UnitPrice, 845);
  assert.equal(line.AccountBasedExpenseLineDetail, undefined);
});

// Bill has no header ClassRef in the QBO API, so an item line that dropped
// the class would silently unclass every stock bill.
test("an item-based bill line still carries the bill's class", () => {
  const { ctx } = collect();
  const bill = buildBill(
    { ExternalId: "BILL-29001", VendorRef: "VEND-9001", ClassRef: "CLASS-5" },
    [{ LineType: "ItemBased", ItemRef: "ITEM-30", Qty: "1", UnitCost: "845", Amount: "845" }],
    resolve,
    ctx(PER_LINE)
  );
  assert.deepEqual(bill.Line[0].ItemBasedExpenseLineDetail.ClassRef, { value: "QBO-CLASS-5" });
});

test("a bill mixing both line types builds each in its own shape", () => {
  const { ctx } = collect();
  const bill = buildBill(
    { ExternalId: "BILL-1", VendorRef: "VEND-1" },
    [
      { LineType: "AccountBased", ExpenseAccountRef: "ACC-6030", Amount: "500" },
      { LineType: "ItemBased", ItemRef: "ITEM-30", Qty: "2", UnitCost: "845", Amount: "1690" },
    ],
    resolve,
    ctx(PER_LINE)
  );
  assert.equal(bill.Line[0].DetailType, "AccountBasedExpenseLineDetail");
  assert.deepEqual(bill.Line[0].AccountBasedExpenseLineDetail.AccountRef, { value: "QBO-ACC-6030" });
  assert.equal(bill.Line[1].DetailType, "ItemBasedExpenseLineDetail");
});

test("an item-based purchase order line orders stock", () => {
  const po = buildPurchaseOrder(
    { ExternalId: "PO-1011", VendorRef: "VEND-1", POStatus: "Open" },
    [{ LineType: "ItemBased", ItemRef: "ITEM-30", Qty: "14", UnitCost: "845", Amount: "11830" }],
    resolve
  );
  assert.equal(po.Line[0].DetailType, "ItemBasedExpenseLineDetail");
  assert.deepEqual(po.Line[0].ItemBasedExpenseLineDetail.ItemRef, { value: "QBO-ITEM-30" });
  assert.equal(po.Line[0].ItemBasedExpenseLineDetail.Qty, 14);
});

// 26_VendorCredit_Lines has no LineType column at all, and every expense
// line in the pre-inventory workbooks was account-based, so the absence of
// the column has to keep meaning exactly what it always meant.
test("a line sheet with no LineType column stays account-based", () => {
  const vc = buildVendorCredit(
    { ExternalId: "VC-1", VendorRef: "VEND-1" },
    [{ ExpenseAccountRef: "ACC-5000", Amount: "4820" }],
    resolve
  );
  assert.equal(vc.Line[0].DetailType, "AccountBasedExpenseLineDetail");
  assert.deepEqual(vc.Line[0].AccountBasedExpenseLineDetail.AccountRef, { value: "QBO-ACC-5000" });
});

// Lossless, so not a warning: 1,954 of them would bury the ones that matter.
test("a payment's reference number is sent without the float's .0, silently", () => {
  const warnings = [];
  const payment = buildPayment(
    { ExternalId: "PAY-1", CustomerRef: "CUST-1", TotalAmt: "10", PaymentRefNum: "562556.0" },
    (id) => (id ? `QBO-${id}` : undefined),
    undefined,
    { warn: (w) => warnings.push(w) }
  );
  assert.equal(payment.PaymentRefNum, "562556");
  assert.deepEqual(warnings, []);
});
