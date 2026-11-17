// Builds raw QBO entity JSON bodies for QBO Batch API items. Mirrors the
// shapes the existing MCP handlers (src/handlers/create-quickbooks-*.handler.ts)
// send via node-quickbooks' single-entity methods — batch mode bypasses those
// SDK methods, so the same entity JSON has to be constructed directly here.
//
// Every *Ref field in a row is an xlsx ExternalId and must be passed through
// `resolve` (see resolve-refs.mjs) to become the real QBO id before it goes
// into a payload.
//
// Setup records and transactions use the same standalone batch path, allowing
// a fresh QBO sandbox to be populated without a separate MCP server.

import { normalizeEmail, normalizePhone, normalizeRefNumber } from "./field-normalizers.mjs";
import { DEFAULT_HOME_CURRENCY, isHomeCurrency } from "./dataset-features.mjs";

// What the target QBO company can actually store. A live run fills this in
// from the company's Preferences (see preferences.mjs); offline callers
// (dry-run, smoke selection, worklist) assume a fully-capable company so the
// richest payload is exercised.
const FULL_CAPABILITIES = {
  classTracking: true,
  classPerLine: true,
  classPerTxn: false,
  trackDepartments: true,
  trackInventory: true,
  multiCurrency: true,
};

// What the SOURCE WORKBOOK carries, as opposed to what the company can store
// (see dataset-features.mjs for why those are two different questions). The
// builders need only one fact from it — which currency is the home one, and
// therefore which rows need an exchange rate — so a caller that does not
// supply it gets the single-currency answer, under which no row is foreign
// and nothing changes.
const SINGLE_CURRENCY_FEATURES = {
  inventory: false,
  multiCurrency: false,
  homeCurrency: DEFAULT_HOME_CURRENCY,
  currencies: [DEFAULT_HOME_CURRENCY],
};

// Builders receive an optional context as their last argument. `warn` is how
// a builder reports that a source value could not be sent verbatim — an
// extra email address QBO's single-value field cannot hold, a truncated
// phone, or a class/location the company is not configured to store. These
// surface in the load's data-quality report instead of disappearing.
function context(ctx) {
  return {
    caps: ctx?.caps || FULL_CAPABILITIES,
    warn: ctx?.warn || (() => {}),
    features: ctx?.features || SINGLE_CURRENCY_FEATURES,
    // ExternalId -> currency, for payloads that must state a currency their
    // own sheet has no column for. See buildSubCustomer.
    currencyOf: ctx?.currencyOf || (() => undefined),
    // (currency, date) -> that month's rate, for payloads that must state a
    // rate their own sheet has no column for. See buildEstimate.
    rateFor: ctx?.rateFor || (() => undefined),
  };
}

// ── Currency ──────────────────────────────────────────────────────────────
//
// CurrencyRef is NOT a reference to another row in the workbook. It holds a
// literal ISO 4217 code — "CAD" — and goes into the payload verbatim.
//
// That makes it the one exception to this file's governing rule, stated at
// the top: "every *Ref field in a row is an xlsx ExternalId and must be
// passed through `resolve`". Putting this one through resolve() throws
// `No QBO id mapped for ExternalId "CAD"` on the first foreign record, and
// the shape of the name is exactly what invites the mistake.
//
// A field is emitted only when the ROW carries a value, which is what keeps
// the single-currency workbooks byte-identical: their sheets have no
// CurrencyRef column, every row reads undefined, and JSON.stringify drops the
// key. Same contract as expenseLine's LineType default — a workbook that
// predates a feature keeps the payload it always had.
//
// The exchange rate rides only on foreign rows. A home-currency row is worth
// its face value by definition, and QBO rejects an ExchangeRate that
// disagrees with a home-currency transaction.
function currencyFields(row, entity, features, caps, warn) {
  const code = String(row?.CurrencyRef || "").trim();
  if (!code) return undefined;

  // A company without multicurrency does not quietly drop this field the way
  // it drops a class — it refuses the property, and the Batch API fails the
  // whole 30-item chunk rather than the one record. Worth saying before the
  // load rather than reading it out of a fault afterwards.
  if (caps.multiCurrency === false) {
    warn({
      code: "currency-not-supported",
      entity,
      externalId: row.ExternalId,
      detail:
        "company does not have multicurrency enabled; QBO would reject this record " +
        "and fail its whole batch chunk",
      source: code,
    });
  }

  if (isHomeCurrency(features, code)) return { CurrencyRef: { value: code } };

  const rate = row?.ExchangeRate;
  return {
    CurrencyRef: { value: code },
    ExchangeRate: rate !== undefined && String(rate).trim() !== "" ? Number(rate) : undefined,
  };
}

// Applies the email/phone normalizers and reports whatever they had to drop.
function contactFields(row, entity, warn) {
  const externalId = row.ExternalId;
  const mail = normalizeEmail(row.PrimaryEmailAddr);
  if (mail.extras.length) {
    warn({
      code: "email-extras-dropped",
      entity,
      externalId,
      detail: `QBO stores one address; sent ${mail.address}, dropped ${mail.extras.join(", ")}`,
      source: row.PrimaryEmailAddr,
    });
  }
  if (mail.invalid.length) {
    warn({
      code: mail.address ? "email-part-invalid" : "email-unusable",
      entity,
      externalId,
      detail: mail.address
        ? `ignored unparseable fragment(s): ${mail.invalid.join(", ")}`
        : `no valid address in ${JSON.stringify(row.PrimaryEmailAddr)}; record loads without an email`,
      source: row.PrimaryEmailAddr,
    });
  }

  const tel = normalizePhone(row.PrimaryPhone);
  if (tel.truncated) {
    warn({
      code: "phone-truncated",
      entity,
      externalId,
      detail: `phone exceeded QBO's 30-character limit; sent ${tel.number}`,
      source: tel.original,
    });
  }

  return {
    PrimaryEmailAddr: mail.address ? { Address: mail.address } : undefined,
    PrimaryPhone: tel.number ? { FreeFormNumber: tel.number } : undefined,
  };
}

// Class and location are the two fields QBO accepts and then silently drops
// when the company preference is off, so both go through these gates. When a
// value cannot land, the builder omits it AND says so — the loader never
// pretends a class was loaded.
function classRefFor(row, resolve, caps, warn, { entity, placement }) {
  if (!row.ClassRef) return undefined;
  const reachable = placement === "line" ? caps.classPerLine : caps.classTracking;
  if (!reachable) {
    warn({
      code: "class-not-supported",
      entity,
      externalId: row.ExternalId,
      detail:
        placement === "line"
          ? "company does not track classes per line; QBO would discard this class"
          : "company does not track classes; QBO would discard this class",
      source: row.ClassRef,
    });
    return undefined;
  }
  return { value: resolve(row.ClassRef) };
}

function departmentRefFor(row, resolve, caps, warn, entity) {
  if (!row.LocationRef) return undefined;
  if (!caps.trackDepartments) {
    warn({
      code: "location-not-supported",
      entity,
      externalId: row.ExternalId,
      detail: "company does not track locations; QBO would discard this location",
      source: row.LocationRef,
    });
    return undefined;
  }
  return { value: resolve(row.LocationRef) };
}

function addr(row, prefix) {
  const Line1 = row[`${prefix}_Line1`];
  const City = row[`${prefix}_City`];
  const CountrySubDivisionCode = row[`${prefix}_State`];
  const PostalCode = row[`${prefix}_PostalCode`];
  const Country = row[`${prefix}_Country`];
  if (!Line1 && !City && !CountrySubDivisionCode && !PostalCode && !Country) return undefined;
  return { Line1, City, CountrySubDivisionCode, PostalCode, Country };
}

// A bank account holds one currency and cannot be converted afterwards, so
// the CurrencyRef has to be right at creation. QBO then refuses any
// transaction whose currency disagrees with the account's — which is why the
// foreign payments in these workbooks deposit to 1020 CAD / 1030 EUR rather
// than to the USD operating account.
export function buildAccount(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    Name: row.Name,
    AcctNum: row.AcctNum || undefined,
    AccountType: row.AccountType,
    AccountSubType: row.AccountSubType || undefined,
    Description: row.Description || undefined,
    // QBO rejects an AccumulatedDepreciation/Amortization/Depletion account
    // at top level ("cannot be parent accounts"), so those rows carry a
    // ParentRef. SubAccount is read-only on Account — QBO derives it.
    ParentRef: row.ParentRef ? { value: resolve(row.ParentRef) } : undefined,
    // An Account has a currency but never an exchange rate — it holds a
    // balance, it is not a transaction converted on a date.
    CurrencyRef: currencyFields(row, "Account", features, caps, warn)?.CurrencyRef,
  };
}

const DATE_DRIVEN_RE = /^DATE_DRIVEN\s*\(DayOfMonthDue=(\d+)\)$/;

export function buildTerm(row) {
  const dateDriven = DATE_DRIVEN_RE.exec(row.Type || "");
  return {
    Name: row.Name,
    Type: dateDriven ? "DATE_DRIVEN" : "STANDARD",
    DueDays: dateDriven ? undefined : Number(row.DueDays),
    DayOfMonthDue: dateDriven ? Number(dateDriven[1]) : undefined,
    DiscountPercent: row.DiscountPercent !== "" ? Number(row.DiscountPercent) : undefined,
    DiscountDays: row.DiscountDays !== "" ? Number(row.DiscountDays) : undefined,
  };
}

export function buildPaymentMethod(row) {
  return {
    Name: row.Name,
    Type: row.Type,
  };
}

export function buildClass(row, resolve) {
  return {
    Name: row.Name,
    ParentRef: row.ParentRef ? { value: resolve(row.ParentRef) } : undefined,
    SubClass: row.SubClass === "1",
    Active: row.Active !== "0",
  };
}

export function buildLocation(row) {
  return {
    Name: row.Name,
    Active: row.Active !== "0",
  };
}

// The fields QBO demands on an Inventory item, and nowhere else. Named here
// so the builder and validate-dataset.mjs enforce one list rather than two
// that drift apart.
export const INVENTORY_REQUIRED_COLUMNS = ["QtyOnHand", "InvStartDate", "AssetAccountRef", "ExpenseAccountRef"];

// An Inventory item is a different payload shape from a Service one, not a
// Service with extra fields. QBO requires TrackQtyOnHand, QtyOnHand,
// InvStartDate, AssetAccountRef and ExpenseAccountRef together — the asset
// account it counts stock into, the expense account it relieves to on sale —
// and rejects the create with business validation error 6000 if any is
// missing.
//
// It rejects the item for a second, independent reason when the company has
// ProductAndServicesPrefs.QuantityOnHand switched off: "When you create an
// item, if Track quantity on hand is turned off, the item cannot be of type
// Inventory." That is a company setting, not a payload problem, so no
// payload can work around it — preferences.mjs gates a load on it instead.
//
// Non-inventory rows keep the payload they have always sent. The workbook
// carries Taxable and purchase columns for those too, but sending them
// depends on sales-tax and purchasing preferences this loader does not check,
// so they stay out until something needs them.
export function buildItem(row, resolve, _lines, ctx) {
  const { caps, warn } = context(ctx);
  const item = {
    Name: row.Name,
    Type: row.Type,
    Description: row.Description || undefined,
    UnitPrice: row.UnitPrice !== "" ? Number(row.UnitPrice) : undefined,
    IncomeAccountRef: row.IncomeAccountRef ? { value: resolve(row.IncomeAccountRef) } : undefined,
  };

  if (String(row.Type).trim() !== "Inventory") return item;

  // A blank here would reach QBO as `{ value: undefined }` and come back as
  // an opaque 6000 fault, so name the column instead.
  const blank = INVENTORY_REQUIRED_COLUMNS.filter(
    (column) => row[column] === undefined || String(row[column]).trim() === ""
  );
  if (blank.length) {
    throw new Error(
      `Inventory item ${row.ExternalId} (${row.Name}) is missing ${blank.join(", ")} — ` +
      "QBO rejects an Inventory item without these"
    );
  }

  if (caps.trackInventory === false) {
    warn({
      entity: "Item",
      externalId: row.ExternalId,
      field: "Type",
      reason:
        "the company has Track quantity on hand off, so QBO will reject this Inventory item",
    });
  }

  return {
    ...item,
    TrackQtyOnHand: true,
    QtyOnHand: Number(row.QtyOnHand),
    InvStartDate: String(row.InvStartDate),
    AssetAccountRef: { value: resolve(row.AssetAccountRef) },
    ExpenseAccountRef: { value: resolve(row.ExpenseAccountRef) },
    PurchaseCost: row.PurchaseCost !== "" && row.PurchaseCost !== undefined ? Number(row.PurchaseCost) : undefined,
  };
}

export function buildEmployee(row, _resolve, _lines, ctx) {
  const { warn } = context(ctx);
  return {
    DisplayName: row.DisplayName,
    GivenName: row.GivenName || undefined,
    FamilyName: row.FamilyName || undefined,
    ...contactFields(row, "Employee", warn),
    HiredDate: row.HiredDate || undefined,
    Active: row.Active !== "0",
  };
}

export function buildJournalEntry(row, lines, resolve, ctx) {
  const { caps, warn, features } = context(ctx);
  // JournalEntry has no header-level ClassRef in the QBO API, so its class
  // can only ride on the line detail and needs per-line tracking.
  const classRef = classRefFor(row, resolve, caps, warn, { entity: "JournalEntry", placement: "line" });
  return {
    ...currencyFields(row, "JournalEntry", features, caps, warn),
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    Adjustment: row.Adjustment === "1",
    Line: lines.map((l, idx) => ({
      Id: `${idx + 1}`,
      LineNum: idx + 1,
      Description: l.Description || undefined,
      Amount: Number(l.Amount),
      DetailType: "JournalEntryLineDetail",
      JournalEntryLineDetail: {
        PostingType: l.PostingType,
        AccountRef: { value: resolve(l.AccountRef) },
        ClassRef: classRef,
      },
    })),
  };
}

// CurrencyRef on a Vendor or Customer is immutable the moment the record has
// a transaction — QBO will not convert it afterwards, at all. So it has to be
// right at creation, and match-existing.mjs must refuse to reuse a
// same-named record whose currency differs, or the mismatch becomes permanent.
export function buildVendor(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    DisplayName: row.DisplayName,
    CompanyName: row.CompanyName || undefined,
    ...contactFields(row, "Vendor", warn),
    BillAddr: addr(row, "BillAddr"),
    TermRef: row.TermRef ? { value: resolve(row.TermRef) } : undefined,
    Vendor1099: row.Vendor1099 === "1",
    Active: row.Active !== "0",
    Notes: row.Notes || undefined,
    CurrencyRef: currencyFields(row, "Vendor", features, caps, warn)?.CurrencyRef,
  };
}

export function buildCustomer(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    DisplayName: row.DisplayName,
    CompanyName: row.CompanyName || undefined,
    GivenName: row.GivenName || undefined,
    FamilyName: row.FamilyName || undefined,
    ...contactFields(row, "Customer", warn),
    WebAddr: row.WebAddr ? { URI: row.WebAddr } : undefined,
    BillAddr: addr(row, "BillAddr"),
    SalesTermRef: row.SalesTermRef ? { value: resolve(row.SalesTermRef) } : undefined,
    PaymentMethodRef: row.PaymentMethodRef ? { value: resolve(row.PaymentMethodRef) } : undefined,
    // NOTE: QBO's Customer entity does not support DepartmentRef (Location) —
    // confirmed live: every customer batch chunk was rejected wholesale with
    // "Request has invalid or unsupported property" when this field was sent.
    // Location/Department is only assignable on transactions in QBO, not on
    // Customer master records, despite 07_Customers' LocationRef column.
    Taxable: row.Taxable === "1",
    Active: row.Active !== "0",
    Notes: row.Notes || undefined,
    CurrencyRef: currencyFields(row, "Customer", features, caps, warn)?.CurrencyRef,
  };
}

// A sub-customer has to STATE its parent's currency, not inherit it.
//
// 08_SubCustomers carries no CurrencyRef column, and the reasonable reading
// of that is that a Job takes whatever its parent has. QBO does not work
// that way: it validates the field rather than defaulting it, and rejects
// the create outright —
//
//   "Business Validation Error: For sub-customers, you must select the same
//    currency as their parent."
//
// — which cost 13 of 149 sub-customers on the first live multicurrency load,
// every one of them under a CAD or EUR parent. The 136 under USD parents
// were unaffected, because omitting the field happens to be right when the
// answer is the home currency.
//
// So the currency is looked up from the parent rather than read off the row.
export function buildSubCustomer(row, resolve, _lines, ctx) {
  const { currencyOf } = context(ctx);
  const parentCurrency = currencyOf(row.ParentRef);
  return {
    DisplayName: row.DisplayName,
    ParentRef: { value: resolve(row.ParentRef) },
    Job: true,
    BillWithParent: row.BillWithParent === "1",
    Active: row.Active !== "0",
    CurrencyRef: parentCurrency ? { value: parentCurrency } : undefined,
  };
}

// The expense-side counterpart of salesLine, shared by Bill, PurchaseOrder
// and VendorCredit. `classRef` is undefined for the ones that carry no class
// in this dataset, and an undefined key is dropped by JSON.stringify rather
// than sent as null.
//
// An expense line is one of two shapes, and the LineType column says which.
// An AccountBased line posts its amount straight to an expense account. An
// ItemBased line buys a QUANTITY of a product, and that is the only shape
// that moves inventory: QBO increases quantity on hand and values the item's
// asset account from it. Sending a stock purchase as an account-based line
// would post the money to the right place and leave stock untouched — a
// wrong load that reconciles clean on every amount check.
//
// A sheet with no LineType column at all (26_VendorCredit_Lines) is
// account-based, which is what every expense line was before inventory
// arrived, so the default here is what keeps those working.
function expenseLine(l, resolve, classRef) {
  return String(l.LineType || "AccountBased").trim() === "ItemBased"
    ? itemExpenseLine(l, resolve, classRef)
    : accountExpenseLine(l, resolve, classRef);
}

function accountExpenseLine(l, resolve, classRef) {
  return {
    Amount: Number(l.Amount),
    DetailType: "AccountBasedExpenseLineDetail",
    Description: l.Description || undefined,
    AccountBasedExpenseLineDetail: {
      AccountRef: { value: resolve(l.ExpenseAccountRef) },
      ClassRef: classRef,
    },
  };
}

// The per-unit cost goes in UnitPrice: QBO uses the same field name on the
// purchase side as on the sales side, and there is no UnitCost in the API.
// The workbook column is UnitCost because that is what the number is.
function itemExpenseLine(l, resolve, classRef) {
  return {
    Amount: Number(l.Amount),
    DetailType: "ItemBasedExpenseLineDetail",
    Description: l.Description || undefined,
    ItemBasedExpenseLineDetail: {
      ItemRef: { value: resolve(l.ItemRef) },
      Qty: Number(l.Qty),
      UnitPrice: Number(l.UnitCost),
      ClassRef: classRef,
    },
  };
}

function salesLine(l, idx, resolve, classRef) {
  return {
    Id: `${idx + 1}`,
    LineNum: idx + 1,
    Description: l.Description || undefined,
    Amount: Number(l.Amount),
    DetailType: "SalesItemLineDetail",
    SalesItemLineDetail: {
      ItemRef: { value: resolve(l.ItemRef) },
      Qty: Number(l.Qty),
      UnitPrice: Number(l.UnitPrice),
      ClassRef: classRef,
    },
  };
}

// An estimate has to state its currency and rate, the way a sub-customer has
// to state its currency: 09_Estimates carries neither column, and QBO does
// not fill the rate in. It takes the currency from the customer and then
// stores ExchangeRate 1 — every foreign estimate on the first live load was
// valued at face in USD, although the company's rate table was already in
// place. So both come from the workbook: the currency from the customer, the
// rate from 01B_ExchangeRates for the estimate's month.
//
// A sheet that does carry the columns wins, and a single-currency workbook
// has no party currencies, so neither field appears and the payload is the
// one it always was.
export function buildEstimate(row, lines, resolve, ctx) {
  const { caps, warn, features, currencyOf, rateFor } = context(ctx);
  const currency = String(row.CurrencyRef || currencyOf(row.CustomerRef) || "").trim();
  let rate = row.ExchangeRate;
  if (currency && !isHomeCurrency(features, currency) && (rate === undefined || String(rate).trim() === "")) {
    rate = rateFor(currency, row.TxnDate);
    if (rate === undefined) {
      warn({
        code: "estimate-rate-missing",
        entity: "Estimate",
        externalId: row.ExternalId,
        detail:
          `01B_ExchangeRates has no ${currency} rate for ${String(row.TxnDate || "").slice(0, 7) || "this date"}; ` +
          "QBO will store the estimate at rate 1",
        source: currency,
      });
    }
  }
  return {
    ...currencyFields({ ...row, CurrencyRef: currency, ExchangeRate: rate }, "Estimate", features, caps, warn),
    CustomerRef: { value: resolve(row.CustomerRef) },
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    ExpirationDate: row.ExpirationDate || undefined,
    TxnStatus: row.TxnStatus || undefined,
    PrivateNote: row.Memo || undefined,
    Line: lines.map((l, idx) => salesLine(l, idx, resolve)),
  };
}

export function buildInvoice(row, lines, resolve, ctx) {
  const { caps, warn, features } = context(ctx);
  // Invoice is one of the few entities with BOTH a header ClassRef and
  // per-line class. Put the class where the company's preference actually
  // reads it: on the lines under per-line tracking, on the header when the
  // company assigns one class to the whole transaction.
  const lineClassRef = caps.classPerLine
    ? classRefFor(row, resolve, caps, warn, { entity: "Invoice", placement: "line" })
    : undefined;
  const headerClassRef = caps.classPerLine
    ? undefined
    : classRefFor(row, resolve, caps, warn, { entity: "Invoice", placement: "header" });
  return {
    ...currencyFields(row, "Invoice", features, caps, warn),
    CustomerRef: { value: resolve(row.CustomerRef) },
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    SalesTermRef: row.SalesTermRef ? { value: resolve(row.SalesTermRef) } : undefined,
    ClassRef: headerClassRef,
    DepartmentRef: departmentRefFor(row, resolve, caps, warn, "Invoice"),
    PrivateNote: row.Memo || undefined,
    Line: lines.map((l, idx) => salesLine(l, idx, resolve, lineClassRef)),
  };
}

export function buildCreditMemo(row, lines, resolve, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "CreditMemo", features, caps, warn),
    CustomerRef: { value: resolve(row.CustomerRef) },
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    Line: lines.map((l, idx) => salesLine(l, idx, resolve)),
  };
}

export function buildSalesReceipt(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "SalesReceipt", features, caps, warn),
    CustomerRef: { value: resolve(row.CustomerRef) },
    PaymentMethodRef: row.PaymentMethodRef ? { value: resolve(row.PaymentMethodRef) } : undefined,
    DepositToAccountRef: row.DepositToAccountRef ? { value: resolve(row.DepositToAccountRef) } : undefined,
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    Line: [
      {
        Id: "1",
        LineNum: 1,
        Description: row.Description || undefined,
        Amount: Number(row.Amount),
        DetailType: "SalesItemLineDetail",
        SalesItemLineDetail: {
          ItemRef: { value: resolve(row.ItemRef) },
          Qty: Number(row.Qty),
          UnitPrice: Number(row.UnitPrice),
        },
      },
    ],
  };
}

export function buildBill(row, lines, resolve, ctx) {
  const { caps, warn, features } = context(ctx);
  // Bill has no header ClassRef in the QBO API — line detail only.
  const classRef = classRefFor(row, resolve, caps, warn, { entity: "Bill", placement: "line" });
  return {
    ...currencyFields(row, "Bill", features, caps, warn),
    VendorRef: { value: resolve(row.VendorRef) },
    APAccountRef: row.APAccountRef ? { value: resolve(row.APAccountRef) } : undefined,
    TxnDate: row.TxnDate || undefined,
    DueDate: row.DueDate || undefined,
    DocNumber: row.DocNumber || undefined,
    DepartmentRef: departmentRefFor(row, resolve, caps, warn, "Bill"),
    PrivateNote: row.Memo || undefined,
    Line: lines.map((l) => expenseLine(l, resolve, classRef)),
  };
}

export function buildPayment(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  // Not reported as a warning: removing the float's ".0" loses nothing, and
  // 1,954 identical entries would bury the warnings that do mean something.
  // reconcile checks the reference QBO stored.
  const refNum = normalizeRefNumber(row.PaymentRefNum);
  return {
    ...currencyFields(row, "Payment", features, caps, warn),
    CustomerRef: { value: resolve(row.CustomerRef) },
    TotalAmt: Number(row.TotalAmt),
    PaymentMethodRef: row.PaymentMethodRef ? { value: resolve(row.PaymentMethodRef) } : undefined,
    DepositToAccountRef: row.DepositToAccountRef ? { value: resolve(row.DepositToAccountRef) } : undefined,
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    PaymentRefNum: refNum.value,
    Line: row.LinkedInvoiceExternalId
      ? [
          {
            Amount: Number(row.TotalAmt),
            LinkedTxn: [{ TxnId: resolve(row.LinkedInvoiceExternalId), TxnType: "Invoice" }],
          },
        ]
      : undefined,
  };
}

export function buildBillPayment(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  const bankRef = { value: resolve(row.BankAccountRef) };
  return {
    ...currencyFields(row, "BillPayment", features, caps, warn),
    VendorRef: { value: resolve(row.VendorRef) },
    TotalAmt: Number(row.TotalAmt),
    TxnDate: row.TxnDate || undefined,
    PayType: row.PayType,
    ...(row.PayType === "Check"
      ? { CheckPayment: { BankAccountRef: bankRef } }
      : { CreditCardPayment: { CCAccountRef: bankRef } }),
    Line: [
      {
        Amount: Number(row.TotalAmt),
        LinkedTxn: [{ TxnId: resolve(row.LinkedBillExternalId), TxnType: "Bill" }],
      },
    ],
  };
}

export function buildPurchase(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  // Purchase carries its class on the expense line detail, not the header.
  const classRef = classRefFor(row, resolve, caps, warn, { entity: "Purchase", placement: "line" });
  return {
    ...currencyFields(row, "Purchase", features, caps, warn),
    PaymentType: row.PaymentType,
    AccountRef: { value: resolve(row.PaymentAccountRef) },
    EntityRef: row.EntityRef_Vendor ? { value: resolve(row.EntityRef_Vendor), type: "Vendor" } : undefined,
    TxnDate: row.TxnDate || undefined,
    DepartmentRef: departmentRefFor(row, resolve, caps, warn, "Purchase"),
    PrivateNote: row.Memo || undefined,
    Line: [
      {
        Amount: Number(row.Amount),
        DetailType: "AccountBasedExpenseLineDetail",
        Description: row.Description || undefined,
        AccountBasedExpenseLineDetail: {
          AccountRef: { value: resolve(row.ExpenseAccountRef) },
          ClassRef: classRef,
        },
      },
    ],
  };
}

// ── The six transaction types added by the extended workbook ─────────────
//
// None of them takes a class or a location. That is not an omission in the
// source: Transfer and CreditCardPayment have no ClassRef in the QBO API at
// all, and the workbook leaves the other four unclassed deliberately, so
// these builders never call classRefFor/departmentRefFor and the
// reconciler counts their blank source cells as seeded gaps.

// Non-posting. POStatus drives whether QBO shows the PO as an open
// commitment or a closed one, and it is the whole point of loading these.
export function buildPurchaseOrder(row, lines, resolve, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "PurchaseOrder", features, caps, warn),
    VendorRef: { value: resolve(row.VendorRef) },
    APAccountRef: row.APAccountRef ? { value: resolve(row.APAccountRef) } : undefined,
    POStatus: row.POStatus || undefined,
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    Line: lines.map((l) => expenseLine(l, resolve)),
  };
}

// Left unapplied on purpose — no LinkedTxn — mirroring the unapplied
// customer credit memos. QBO will show them as available vendor credit.
export function buildVendorCredit(row, lines, resolve, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "VendorCredit", features, caps, warn),
    VendorRef: { value: resolve(row.VendorRef) },
    APAccountRef: row.APAccountRef ? { value: resolve(row.APAccountRef) } : undefined,
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    Line: lines.map((l) => expenseLine(l, resolve)),
  };
}

// A deposit line is one of two quite different things.
//
// A SWEEP line names an existing Payment or SalesReceipt sitting in
// Undeposited Funds and carries only an Amount and a LinkedTxn — no
// DetailType, the same shape buildPayment and buildBillPayment already use
// for their applications. QBO links the WHOLE transaction, so the amount has
// to equal that record's total; the workbook's do. Unlike Payment/BillPayment
// LinkedTxn (which apply to a specific invoice/bill), Deposit's LinkedTxn
// requires TxnLineId — "0" is QBO's documented value for sweeping the entire
// source transaction rather than one of its lines.
//
// A STANDALONE line (the interest-income row) posts new money and needs a
// DepositLineDetail naming the income account instead.
//
// resolve() turns the PAY-/SR- ExternalId into the QBO TxnId, which is why
// this step has to run after payments and salesreceipts.
export function buildDeposit(row, lines, resolve, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "Deposit", features, caps, warn),
    DepositToAccountRef: { value: resolve(row.DepositToAccountRef) },
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    Line: lines.map((l) =>
      l.LinkedTxnExternalId
        ? {
            Amount: Number(l.Amount),
            LinkedTxn: [{ TxnId: resolve(l.LinkedTxnExternalId), TxnType: l.LinkedTxnType, TxnLineId: "0" }],
          }
        : {
            Amount: Number(l.Amount),
            DetailType: "DepositLineDetail",
            Description: l.Description || undefined,
            DepositLineDetail: {
              AccountRef: { value: resolve(l.AccountRef) },
            },
          }
    ),
  };
}

// Bank to bank. No P&L impact, no line array — Transfer is one of the few
// QBO transactions whose amount lives on the header.
export function buildTransfer(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "Transfer", features, caps, warn),
    FromAccountRef: { value: resolve(row.FromAccountRef) },
    ToAccountRef: { value: resolve(row.ToAccountRef) },
    Amount: Number(row.Amount),
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
  };
}

// Pays down a credit-card liability from a bank account.
//
// Two names, and they are not interchangeable: the payload key and endpoint
// are CreditCardPayment, but the query language only knows this entity as
// CreditCardPaymentTxn — so snapshot-counts and reconcile-postload must ask
// for a different name than this builder posts under. See steps.mjs, which
// also sends this one entity outside the Batch API, and as XML rather than
// JSON.
//
// PrivateNote is sent and QBO silently drops it: the record comes back
// without one however the create is ordered or encoded. It stays here
// because the memo belongs in the payload if QBO ever accepts it, and
// nothing reconciles on it.
export function buildCreditCardPayment(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "CreditCardPayment", features, caps, warn),
    BankAccountRef: { value: resolve(row.BankAccountRef) },
    CreditCardAccountRef: { value: resolve(row.CreditCardAccountRef) },
    Amount: Number(row.Amount),
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
  };
}

// The mirror image of a SalesReceipt: money out rather than in, one inline
// item line, and DepositToAccountRef naming where the refund came FROM.
export function buildRefundReceipt(row, resolve, _lines, ctx) {
  const { caps, warn, features } = context(ctx);
  return {
    ...currencyFields(row, "RefundReceipt", features, caps, warn),
    CustomerRef: { value: resolve(row.CustomerRef) },
    PaymentMethodRef: row.PaymentMethodRef ? { value: resolve(row.PaymentMethodRef) } : undefined,
    DepositToAccountRef: row.DepositToAccountRef ? { value: resolve(row.DepositToAccountRef) } : undefined,
    DocNumber: row.DocNumber || undefined,
    TxnDate: row.TxnDate || undefined,
    PrivateNote: row.Memo || undefined,
    Line: [salesLine(row, 0, resolve)],
  };
}
