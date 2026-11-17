import * as builders from "./batch-builders.mjs";

// Execution order matches the xlsx's own `_LoadOrder` sheet. Every sheet goes
// through this batch script against a fresh target org. The -parents/-children
// pairs split a self-referencing sheet (01_Accounts, 03A_Classes: a row's
// ParentRef points at another row in the same sheet) into two
// dependency-ordered rounds — see the comment on classes-parents below.
//
// A step may also carry:
//   queryEntity     the name the QBO QUERY language knows this entity by,
//                   when it differs from the name the payload posts under
//                   (CreditCardPayment vs CreditCardPaymentTxn).
//   singleEndpoint  post one record at a time to this resource instead of
//                   going through the Batch API — see creditcardpayments.
//   singleFormat    "xml" when that single POST has to carry an XML body
//                   rather than JSON — again, only creditcardpayments.
export const STEPS = [
  {
    key: "accounts-parents",
    sheet: "01_Accounts",
    batchType: "Account",
    rowFilter: (row) => !row.ParentRef,
    build: (row, resolve, _lines, ctx) => builders.buildAccount(row, resolve, _lines, ctx),
  },
  {
    key: "accounts-children",
    sheet: "01_Accounts",
    batchType: "Account",
    rowFilter: (row) => !!row.ParentRef,
    build: (row, resolve, _lines, ctx) => builders.buildAccount(row, resolve, _lines, ctx),
  },
  {
    key: "terms",
    sheet: "02_Terms",
    batchType: "Term",
    build: (row, resolve, _lines, ctx) => builders.buildTerm(row, resolve, _lines, ctx),
  },
  {
    key: "paymentmethods",
    sheet: "03_PaymentMethods",
    batchType: "PaymentMethod",
    build: (row, resolve, _lines, ctx) => builders.buildPaymentMethod(row, resolve, _lines, ctx),
  },
  {
    // Split from classes-children: 03A_Classes is self-referencing
    // (SubClass rows point at a ParentRef in the same sheet). All 14 rows
    // fit in a single 30-item batch chunk, so one step can't create a
    // parent and resolve its child's ParentRef in the same call — parents
    // must be persisted to id_map.json before children are built.
    key: "classes-parents",
    sheet: "03A_Classes",
    batchType: "Class",
    rowFilter: (row) => !row.ParentRef,
    build: (row, resolve, _lines, ctx) => builders.buildClass(row, resolve, _lines, ctx),
  },
  {
    key: "classes-children",
    sheet: "03A_Classes",
    batchType: "Class",
    rowFilter: (row) => !!row.ParentRef,
    build: (row, resolve, _lines, ctx) => builders.buildClass(row, resolve, _lines, ctx),
  },
  {
    key: "locations",
    sheet: "03B_Locations",
    batchType: "Department",
    build: (row, resolve, _lines, ctx) => builders.buildLocation(row, resolve, _lines, ctx),
  },
  {
    key: "items",
    sheet: "04_Items",
    batchType: "Item",
    build: (row, resolve, _lines, ctx) => builders.buildItem(row, resolve, _lines, ctx),
  },
  {
    key: "vendors",
    sheet: "05_Vendors",
    batchType: "Vendor",
    build: (row, resolve, _lines, ctx) => builders.buildVendor(row, resolve, _lines, ctx),
  },
  {
    key: "employees",
    sheet: "06_Employees",
    batchType: "Employee",
    build: (row, resolve, _lines, ctx) => builders.buildEmployee(row, resolve, _lines, ctx),
  },
  {
    key: "customers",
    sheet: "07_Customers",
    batchType: "Customer",
    build: (row, resolve, _lines, ctx) => builders.buildCustomer(row, resolve, _lines, ctx),
  },
  {
    key: "subcustomers",
    sheet: "08_SubCustomers",
    batchType: "Customer", // sub-customers are Customer entities in QBO (Job=true)
    build: (row, resolve, _lines, ctx) => builders.buildSubCustomer(row, resolve, _lines, ctx),
  },
  {
    key: "estimates",
    sheet: "09_Estimates",
    linesSheet: "10_Estimate_Lines",
    linesParentKey: "EstimateExternalId",
    batchType: "Estimate",
    build: (row, resolve, lines, ctx) => builders.buildEstimate(row, lines, resolve, ctx),
  },
  {
    key: "invoices",
    sheet: "11_Invoices",
    linesSheet: "12_Invoice_Lines",
    linesParentKey: "InvoiceExternalId",
    batchType: "Invoice",
    build: (row, resolve, lines, ctx) => builders.buildInvoice(row, lines, resolve, ctx),
  },
  {
    key: "creditmemos",
    sheet: "13_CreditMemos",
    linesSheet: "14_CreditMemo_Lines",
    linesParentKey: "CreditMemoExternalId",
    batchType: "CreditMemo",
    build: (row, resolve, lines, ctx) => builders.buildCreditMemo(row, lines, resolve, ctx),
  },
  {
    key: "payments",
    sheet: "15_Payments",
    batchType: "Payment",
    build: (row, resolve, _lines, ctx) => builders.buildPayment(row, resolve, _lines, ctx),
  },
  {
    key: "salesreceipts",
    sheet: "16_SalesReceipts",
    batchType: "SalesReceipt",
    build: (row, resolve, _lines, ctx) => builders.buildSalesReceipt(row, resolve, _lines, ctx),
  },
  {
    key: "bills",
    sheet: "17_Bills",
    linesSheet: "18_Bill_Lines",
    linesParentKey: "BillExternalId",
    batchType: "Bill",
    build: (row, resolve, lines, ctx) => builders.buildBill(row, lines, resolve, ctx),
  },
  {
    key: "billpayments",
    sheet: "19_BillPayments",
    batchType: "BillPayment",
    build: (row, resolve, _lines, ctx) => builders.buildBillPayment(row, resolve, _lines, ctx),
  },
  {
    key: "expenses",
    sheet: "20_Expenses",
    batchType: "Purchase",
    build: (row, resolve, _lines, ctx) => builders.buildPurchase(row, resolve, _lines, ctx),
  },
  {
    key: "journalentries",
    sheet: "21_JournalEntries",
    linesSheet: "22_JE_Lines",
    linesParentKey: "JEExternalId",
    batchType: "JournalEntry",
    build: (row, resolve, lines, ctx) => builders.buildJournalEntry(row, lines, resolve, ctx),
  },
  {
    key: "purchaseorders",
    sheet: "23_PurchaseOrders",
    linesSheet: "24_PurchaseOrder_Lines",
    linesParentKey: "POExternalId",
    batchType: "PurchaseOrder",
    build: (row, resolve, lines, ctx) => builders.buildPurchaseOrder(row, lines, resolve, ctx),
  },
  {
    key: "vendorcredits",
    sheet: "25_VendorCredits",
    linesSheet: "26_VendorCredit_Lines",
    linesParentKey: "VendorCreditExternalId",
    batchType: "VendorCredit",
    build: (row, resolve, lines, ctx) => builders.buildVendorCredit(row, lines, resolve, ctx),
  },
  {
    key: "refundreceipts",
    sheet: "31_RefundReceipts",
    batchType: "RefundReceipt",
    build: (row, resolve, _lines, ctx) => builders.buildRefundReceipt(row, resolve, _lines, ctx),
  },
  {
    // Ordering here is load-bearing, not cosmetic. Every sweep line names a
    // Payment or SalesReceipt by ExternalId and resolve() turns it into the
    // QBO TxnId that LinkedTxn needs — so both of those steps must already
    // have run and been persisted to id_map.json. The workbook's _LoadOrder
    // says the same thing ("MUST load after steps 14-15").
    key: "deposits",
    sheet: "27_Deposits",
    linesSheet: "28_Deposit_Lines",
    linesParentKey: "DepositExternalId",
    batchType: "Deposit",
    build: (row, resolve, lines, ctx) => builders.buildDeposit(row, lines, resolve, ctx),
  },
  {
    key: "transfers",
    sheet: "29_Transfers",
    batchType: "Transfer",
    build: (row, resolve, _lines, ctx) => builders.buildTransfer(row, resolve, _lines, ctx),
  },
  {
    // The one step that does not go through the Batch API.
    //
    // CreditCardPayment is a late addition to the QBO API and is not in the
    // set of entities the batch operation accepts, so batching it would take
    // the whole chunk down. Three records make a per-record POST free, and
    // run-load falls back to qb.post() for any step carrying singleEndpoint.
    //
    // It also answers to two different names: the payload and endpoint say
    // CreditCardPayment, the query language only knows CreditCardPaymentTxn.
    //
    // And it will not take a JSON body at all — every property in one comes
    // back as a 2010 parse failure, so the single POST sends XML, under the
    // query name, which is also the XML element name. See entityToXml in
    // qbo-client.mjs for what was tried before concluding that.
    key: "creditcardpayments",
    sheet: "30_CreditCardPayments",
    batchType: "CreditCardPayment",
    queryEntity: "CreditCardPaymentTxn",
    singleEndpoint: "creditcardpayment",
    singleFormat: "xml",
    build: (row, resolve, _lines, ctx) => builders.buildCreditCardPayment(row, resolve, _lines, ctx),
  },
];
