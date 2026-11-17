// A minimal workbook that satisfies every validation check, used as the
// baseline each test breaks in exactly one way.
//
// Shared rather than duplicated because there are now two test files that
// need a COMPLETE workbook: validateWorkbook bails out at its first check
// when a sheet is missing, so a fixture carrying only the sheets one test
// cares about never reaches the check that test is about.
import { METRICS } from "../../nimbusstack/full-load/reconciliation-metrics.mjs";

export const sheet = (header, ...rows) => [header, ...rows];

export function goodWorkbook() {
  return {
    "01_Accounts": sheet(["ExternalId", "Name", "AccountType", "ParentRef"], ["ACC-1", "Checking", "Bank", ""]),
    "02_Terms": sheet(["ExternalId", "Name", "Type", "DueDays"], ["TERM-1", "Net 30", "STANDARD", "30"]),
    "03_PaymentMethods": sheet(["ExternalId", "Name", "Type"], ["PM-1", "Cash", "NON_CREDIT_CARD"]),
    "03A_Classes": sheet(["ExternalId", "Name", "ParentRef"], ["CLASS-1", "Core", ""]),
    "03B_Locations": sheet(["ExternalId", "Name"], ["LOC-1", "West"]),
    "04_Items": sheet(["ExternalId", "Name", "Type", "IncomeAccountRef"], ["ITEM-1", "Widget", "Service", "ACC-1"]),
    "05_Vendors": sheet(["ExternalId", "DisplayName"], ["VEND-1", "Acme"]),
    "06_Employees": sheet(["ExternalId", "DisplayName"], ["EMP-1", "Dana"]),
    "07_Customers": sheet(["ExternalId", "DisplayName"], ["CUST-1", "Globex"]),
    "08_SubCustomers": sheet(["ExternalId", "DisplayName", "ParentRef"], ["SUB-1", "Globex:Job", "CUST-1"]),
    "09_Estimates": sheet(["ExternalId", "CustomerRef", "TxnDate"], ["EST-1", "CUST-1", "2026-01-01"]),
    "10_Estimate_Lines": sheet(["EstimateExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"], ["EST-1", "ITEM-1", "1", "5", "5"]),
    "11_Invoices": sheet(["ExternalId", "CustomerRef", "TxnDate"], ["INV-1", "CUST-1", "2026-01-02"]),
    "12_Invoice_Lines": sheet(["InvoiceExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"], ["INV-1", "ITEM-1", "1", "10", "10"]),
    "13_CreditMemos": sheet(["ExternalId", "CustomerRef"], ["CM-1", "CUST-1"]),
    "14_CreditMemo_Lines": sheet(["CreditMemoExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"], ["CM-1", "ITEM-1", "1", "2", "2"]),
    "15_Payments": sheet(["ExternalId", "CustomerRef", "TotalAmt"], ["PAY-1", "CUST-1", "10"]),
    "16_SalesReceipts": sheet(["ExternalId", "CustomerRef", "ItemRef", "Qty", "UnitPrice", "Amount"], ["SR-1", "CUST-1", "ITEM-1", "1", "3", "3"]),
    "17_Bills": sheet(["ExternalId", "VendorRef"], ["BILL-1", "VEND-1"]),
    "18_Bill_Lines": sheet(["BillExternalId", "ExpenseAccountRef", "Amount"], ["BILL-1", "ACC-1", "7"]),
    "19_BillPayments": sheet(["ExternalId", "VendorRef", "TotalAmt", "PayType", "BankAccountRef", "LinkedBillExternalId"], ["BP-1", "VEND-1", "7", "Check", "ACC-1", "BILL-1"]),
    "20_Expenses": sheet(["ExternalId", "PaymentType", "PaymentAccountRef", "ExpenseAccountRef", "Amount"], ["EXP-1", "Cash", "ACC-1", "ACC-1", "4"]),
    "21_JournalEntries": sheet(["ExternalId", "TxnDate"], ["JE-1", "2026-01-03"]),
    "22_JE_Lines": sheet(["JEExternalId", "PostingType", "AccountRef", "Amount"], ["JE-1", "Debit", "ACC-1", "1"]),
    "23_PurchaseOrders": sheet(["ExternalId", "VendorRef", "APAccountRef", "POStatus", "TxnDate"], ["PO-1", "VEND-1", "ACC-1", "Open", "2026-01-04"]),
    "24_PurchaseOrder_Lines": sheet(["POExternalId", "ExpenseAccountRef", "Amount"], ["PO-1", "ACC-1", "9"]),
    "25_VendorCredits": sheet(["ExternalId", "VendorRef", "APAccountRef", "TxnDate"], ["VC-1", "VEND-1", "ACC-1", "2026-01-05"]),
    "26_VendorCredit_Lines": sheet(["VendorCreditExternalId", "ExpenseAccountRef", "Amount"], ["VC-1", "ACC-1", "6"]),
    "27_Deposits": sheet(["ExternalId", "DepositToAccountRef", "TxnDate"], ["DEP-1", "ACC-1", "2026-01-06"]),
    // Both kinds of deposit line: one sweeping an existing payment, one
    // posting straight to an account.
    "28_Deposit_Lines": sheet(
      ["DepositExternalId", "LineNum", "LinkedTxnType", "LinkedTxnExternalId", "AccountRef", "Amount"],
      ["DEP-1", "1", "Payment", "PAY-1", "", "10"],
      ["DEP-1", "2", "", "", "ACC-1", "2"]
    ),
    "29_Transfers": sheet(["ExternalId", "FromAccountRef", "ToAccountRef", "Amount", "TxnDate"], ["TRF-1", "ACC-1", "ACC-1", "100", "2026-01-07"]),
    "30_CreditCardPayments": sheet(["ExternalId", "BankAccountRef", "CreditCardAccountRef", "Amount", "TxnDate"], ["CCP-1", "ACC-1", "ACC-1", "50", "2026-01-08"]),
    "31_RefundReceipts": sheet(["ExternalId", "CustomerRef", "ItemRef", "Qty", "UnitPrice", "Amount", "TxnDate"], ["RR-1", "CUST-1", "ITEM-1", "1", "8", "8", "2026-01-09"]),
    _Reconciliation: sheet(["Metric", "Value"], ...METRICS.map((m) => [m.label, "0"])),
  };
}

// The same workbook with a second currency: a CAD customer paying a CAD
// invoice into a CAD bank account, which is the smallest arrangement QBO
// will accept. Every currency check should pass on this untouched.
export function multiCurrencyWorkbook() {
  const wb = goodWorkbook();
  wb["01A_Currencies"] = sheet(
    ["Code", "Name", "IsHomeCurrency"],
    ["USD", "US Dollar", "1"],
    ["CAD", "Canadian Dollar", "0"]
  );
  wb["01B_ExchangeRates"] = sheet(
    ["Currency", "Month", "AsOfDate", "RateToUSD"],
    ["CAD", "2026-01", "2026-01-01", "0.73"]
  );
  wb["01_Accounts"] = sheet(
    ["ExternalId", "Name", "AccountType", "AccountSubType", "ParentRef", "CurrencyRef"],
    ["ACC-1", "Checking", "Bank", "Checking", "", "USD"],
    ["ACC-CAD", "CAD Operating", "Bank", "Checking", "", "CAD"],
    ["ACC-UF", "Undeposited Funds", "Other Current Asset", "UndepositedFunds", "", "USD"]
  );
  wb["07_Customers"] = sheet(
    ["ExternalId", "DisplayName", "CurrencyRef"],
    ["CUST-1", "Globex", "USD"],
    ["CUST-CAD", "Maple Ltd", "CAD"]
  );
  wb["11_Invoices"] = sheet(
    ["ExternalId", "CustomerRef", "TxnDate", "TotalAmt", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
    ["INV-1", "CUST-1", "2026-01-02", "10", "USD", "1", "10"],
    ["INV-CAD", "CUST-CAD", "2026-01-02", "100", "CAD", "0.73", "73"]
  );
  wb["12_Invoice_Lines"] = sheet(
    ["InvoiceExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"],
    ["INV-1", "ITEM-1", "1", "10", "10"],
    ["INV-CAD", "ITEM-1", "1", "100", "100"]
  );
  wb["15_Payments"] = sheet(
    ["ExternalId", "CustomerRef", "TotalAmt", "DepositToAccountRef", "TxnDate", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
    ["PAY-1", "CUST-1", "10", "ACC-UF", "2026-01-02", "USD", "1", "10"],
    ["PAY-CAD", "CUST-CAD", "100", "ACC-CAD", "2026-01-02", "CAD", "0.73", "73"]
  );
  wb["29_Transfers"] = sheet(
    ["ExternalId", "FromAccountRef", "ToAccountRef", "Amount", "TxnDate", "CurrencyRef", "ExchangeRate", "HomeTotalAmt"],
    ["TRF-1", "ACC-1", "ACC-1", "100", "2026-01-07", "USD", "1", "100"]
  );
  return wb;
}
