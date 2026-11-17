// Schema validation for a candidate workbook.
//
// Swapping in a different dataset is only safe when the new workbook matches
// the schema every builder, step and reconciler is written against. This
// checks that BEFORE anything touches QBO, and reports what would break.
//
// The referential-integrity pass deliberately drives the real builders with a
// probe resolver rather than a hand-maintained list of *Ref columns: the
// builders are the authority on which references exist, so this cannot drift
// out of sync with them the way a duplicated list would.
//
// Usage:
//   npm run validate
//   npm run validate -- --dataset=Acme_2027.xlsx
//   npm run validate -- --verbose
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkbook, sheetToObjects } from "./xlsx-reader.mjs";
import { datasetPath } from "./dataset-path.mjs";
import { STEPS } from "./steps.mjs";
import { INVENTORY_REQUIRED_COLUMNS } from "./batch-builders.mjs";
import { INVENTORY_METRICS, METRICS, mapMetrics } from "./reconciliation-metrics.mjs";
import { detectFeatures, monthRateLookup, partyCurrencyIndex } from "./dataset-features.mjs";

const SAMPLE = 8;

// What QBO demands of the three accounts an Inventory item names. The income
// one is the trap: any Income account looks reasonable and QBO takes it on a
// Service item, but an Inventory item is rejected with error 6430 unless the
// detail type is specifically "Sales of Product Income". A workbook that
// points its hardware at the same revenue account as its services therefore
// loads every Service item and no Inventory item at all.
const INVENTORY_ACCOUNT_SHAPES = {
  IncomeAccountRef: { AccountType: "Income", AccountSubType: "SalesOfProductIncome" },
  AssetAccountRef: { AccountType: "Other Current Asset", AccountSubType: "Inventory" },
  // QBO checks the type here but not the detail type — any COGS subtype goes.
  ExpenseAccountRef: { AccountType: "Cost of Goods Sold" },
};

// Columns a builder reads unconditionally: absent, the entity cannot be
// constructed at all. Optional columns are not listed — a workbook may omit
// them and simply produce sparser records.
// QBO requires these account subtypes to be sub-accounts; creating one at
// top level fails with business validation error 6000.
export const CONTRA_ASSET_SUBTYPES = new Set([
  "AccumulatedDepreciation",
  "AccumulatedAmortization",
  "AccumulatedDepletion",
  "AccumulatedAmortizationOfOtherAssets",
]);

export const REQUIRED_COLUMNS = {
  "01_Accounts": ["ExternalId", "Name", "AccountType"],
  "02_Terms": ["ExternalId", "Name", "Type"],
  "03_PaymentMethods": ["ExternalId", "Name", "Type"],
  "03A_Classes": ["ExternalId", "Name"],
  "03B_Locations": ["ExternalId", "Name"],
  "04_Items": ["ExternalId", "Name", "Type"],
  "05_Vendors": ["ExternalId", "DisplayName"],
  "06_Employees": ["ExternalId", "DisplayName"],
  "07_Customers": ["ExternalId", "DisplayName"],
  "08_SubCustomers": ["ExternalId", "DisplayName", "ParentRef"],
  "09_Estimates": ["ExternalId", "CustomerRef"],
  "10_Estimate_Lines": ["EstimateExternalId", "ItemRef", "Amount"],
  "11_Invoices": ["ExternalId", "CustomerRef"],
  "12_Invoice_Lines": ["InvoiceExternalId", "ItemRef", "Amount"],
  "13_CreditMemos": ["ExternalId", "CustomerRef"],
  "14_CreditMemo_Lines": ["CreditMemoExternalId", "ItemRef", "Amount"],
  "15_Payments": ["ExternalId", "CustomerRef", "TotalAmt"],
  "16_SalesReceipts": ["ExternalId", "CustomerRef", "ItemRef", "Amount"],
  "17_Bills": ["ExternalId", "VendorRef"],
  "18_Bill_Lines": ["BillExternalId", "ExpenseAccountRef", "Amount"],
  "19_BillPayments": ["ExternalId", "VendorRef", "TotalAmt", "PayType", "BankAccountRef", "LinkedBillExternalId"],
  "20_Expenses": ["ExternalId", "PaymentType", "PaymentAccountRef", "ExpenseAccountRef", "Amount"],
  "21_JournalEntries": ["ExternalId"],
  "22_JE_Lines": ["JEExternalId", "PostingType", "AccountRef", "Amount"],
  "23_PurchaseOrders": ["ExternalId", "VendorRef"],
  "24_PurchaseOrder_Lines": ["POExternalId", "ExpenseAccountRef", "Amount"],
  "25_VendorCredits": ["ExternalId", "VendorRef"],
  "26_VendorCredit_Lines": ["VendorCreditExternalId", "ExpenseAccountRef", "Amount"],
  "27_Deposits": ["ExternalId", "DepositToAccountRef"],
  // A deposit line names EITHER a transaction to sweep or an account to post
  // to, never both and never neither, so neither column can be required
  // outright — check 11 enforces the choice instead.
  "28_Deposit_Lines": ["DepositExternalId", "Amount"],
  "29_Transfers": ["ExternalId", "FromAccountRef", "ToAccountRef", "Amount"],
  "30_CreditCardPayments": ["ExternalId", "BankAccountRef", "CreditCardAccountRef", "Amount"],
  "31_RefundReceipts": ["ExternalId", "CustomerRef", "ItemRef", "Amount"],
};

// 01_Accounts and 03A_Classes each back two steps (parents and children), so
// anything that walks rows must use distinct sheets or it counts every row
// twice and reports phantom duplicates.
function entitySheets() {
  return [...new Set(STEPS.map((step) => step.sheet))];
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function headerOf(wb, sheet) {
  const raw = wb?.[sheet];
  return raw && raw.length ? raw[0] : null;
}

function groupLines(rows, key) {
  const map = new Map();
  for (const line of rows) {
    if (!map.has(line[key])) map.set(line[key], []);
    map.get(line[key]).push(line);
  }
  return map;
}

export function validateWorkbook(wb) {
  const results = [];
  const add = (name, pass, detail, samples = []) => results.push({ name, pass, detail, samples });

  // 1. Sheets. Derived from STEPS so the requirement follows the loader.
  const needed = [];
  for (const step of STEPS) {
    if (!needed.includes(step.sheet)) needed.push(step.sheet);
    if (step.linesSheet && !needed.includes(step.linesSheet)) needed.push(step.linesSheet);
  }
  needed.push("_Reconciliation");
  // Sheets a workbook only has when it carries a feature. They are not
  // REQUIRED — a single-currency workbook is complete without them — but they
  // must be named here so check 1 does not list them as strays when present.
  const optionalSheets = ["01A_Currencies", "01B_ExchangeRates", "_FXSummary", "_InventoryLedger"];
  const missingSheets = needed.filter((sheet) => !wb[sheet]);
  add(
    "required sheets present",
    missingSheets.length === 0,
    `${needed.length - missingSheets.length}/${needed.length} present`,
    missingSheets.map((sheet) => `missing sheet: ${sheet}`)
  );
  if (missingSheets.length) {
    const extra = Object.keys(wb).filter((sheet) => !needed.includes(sheet) && !optionalSheets.includes(sheet));
    if (extra.length) add("sheets found instead", true, `workbook contains: ${extra.join(", ")}`);
    return results; // Nothing else can be checked meaningfully.
  }

  // 2. Columns.
  const missingColumns = [];
  for (const [sheet, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const header = headerOf(wb, sheet);
    if (!header) continue;
    for (const column of columns) {
      if (!header.includes(column)) missingColumns.push(`${sheet}: missing column "${column}"`);
    }
  }
  add("required columns present", missingColumns.length === 0, `${missingColumns.length} missing`, missingColumns);

  // 3. ExternalId is the global key of id_map.json. A duplicate anywhere in
  // the workbook silently collapses two records into one mapping.
  const seen = new Map();
  const duplicates = [];
  const blanks = [];
  for (const sheet of entitySheets()) {
    for (const row of sheetToObjects(wb[sheet])) {
      const id = row.ExternalId;
      if (!id) {
        blanks.push(`${sheet}: a row has no ExternalId`);
        continue;
      }
      if (seen.has(id)) {
        const where = seen.get(id) === sheet ? `twice in ${sheet}` : `in both ${seen.get(id)} and ${sheet}`;
        duplicates.push(`"${id}" appears ${where}`);
      }
      seen.set(id, sheet);
    }
  }
  add("every row has an ExternalId", blanks.length === 0, `${blanks.length} blank`, blanks);
  add("ExternalIds are globally unique", duplicates.length === 0, `${duplicates.length} duplicate(s)`, duplicates);

  // 4. Referential integrity, discovered by running the real builders.
  //
  // The builders get the workbook's own feature set, so a multicurrency
  // workbook is probed through the same payload shape it will really send —
  // a CurrencyRef that never reaches resolve(), and an ExchangeRate on the
  // foreign rows only. Capabilities are left unset, which means the richest
  // company (see FULL_CAPABILITIES): validation asks what the workbook can
  // express, not what one particular company happens to be configured for.
  const partyCurrency = partyCurrencyIndex(wb);
  const probeContext = {
    features: detectFeatures(wb),
    currencyOf: (externalId) => partyCurrency.get(externalId),
    rateFor: monthRateLookup(wb),
  };
  const known = new Set(seen.keys());
  const brokenRefs = [];
  const buildErrors = [];
  for (const step of STEPS) {
    const linesByParent = step.linesSheet
      ? groupLines(sheetToObjects(wb[step.linesSheet]), step.linesParentKey)
      : null;
    let rows = sheetToObjects(wb[step.sheet]);
    if (step.rowFilter) rows = rows.filter(step.rowFilter);
    for (const row of rows) {
      const probe = (externalId) => {
        if (externalId === undefined || externalId === null || externalId === "") return undefined;
        if (!known.has(externalId)) {
          brokenRefs.push(`${step.sheet} ${row.ExternalId} -> "${externalId}" does not exist in this workbook`);
        }
        return "PROBE";
      };
      try {
        step.build(row, probe, linesByParent?.get(row.ExternalId) || [], probeContext);
      } catch (error) {
        buildErrors.push(`${step.sheet} ${row.ExternalId}: ${error.message}`);
      }
    }
  }
  add("every reference resolves", brokenRefs.length === 0, `${brokenRefs.length} broken`, brokenRefs);
  add("every row builds a payload", buildErrors.length === 0, `${buildErrors.length} failed`, buildErrors);

  // 5. Line sheets: orphans cannot be loaded, and a parent with no lines
  // produces a transaction QBO will reject for having no Line array.
  const orphans = [];
  const childless = [];
  for (const step of STEPS.filter((s) => s.linesSheet)) {
    const parents = new Set(sheetToObjects(wb[step.sheet]).map((row) => row.ExternalId));
    const byParent = groupLines(sheetToObjects(wb[step.linesSheet]), step.linesParentKey);
    for (const parentId of byParent.keys()) {
      if (!parents.has(parentId)) orphans.push(`${step.linesSheet}: line(s) for unknown parent "${parentId}"`);
    }
    for (const parentId of parents) {
      if (!byParent.has(parentId)) childless.push(`${step.sheet} ${parentId} has no lines in ${step.linesSheet}`);
    }
  }
  add("no orphaned line rows", orphans.length === 0, `${orphans.length} orphan group(s)`, orphans);
  add("every parent has line rows", childless.length === 0, `${childless.length} without lines`, childless);

  // 6. Reconciliation metrics, by exact name.
  // Matched by meaning, not by label: workbooks word these differently
  // ("Total payments" vs "Total customer payments", "Bills" vs "Total billed
  // by vendors") while measuring exactly the same thing.
  const mapped = mapMetrics(sheetToObjects(wb["_Reconciliation"]));
  add(
    "_Reconciliation metrics present",
    mapped.missing.length === 0 && mapped.duplicates.length === 0,
    `${mapped.targets.size}/${METRICS.length} matched`,
    [
      ...mapped.missing.map((metric) => `no row measures "${metric.label}"`),
      ...mapped.duplicates.map((detail) => `two rows map to the same metric — ${detail}`),
    ]
  );
  // The inventory rows are matched against their own list: a workbook that
  // carries stock owes figures no Service-only workbook could state, so they
  // cannot be required of everyone, and reporting them as rows nothing reads
  // would be wrong — the post-load reconciler's inventory section checks
  // them.
  const inventoryMapped = mapMetrics(sheetToObjects(wb["_Reconciliation"]), INVENTORY_METRICS);
  const inventoryLabels = new Set(inventoryMapped.sourceLabels.values());
  const unusedRows = mapped.unrecognised.filter((label) => !inventoryLabels.has(label));
  if (inventoryLabels.size) {
    add(
      "_Reconciliation inventory metrics",
      true,
      `${inventoryLabels.size}/${INVENTORY_METRICS.length} matched`,
      [...inventoryLabels].map((label) => `checked after load: "${label}"`)
    );
  }
  if (unusedRows.length) {
    add(
      "_Reconciliation extra rows",
      true,
      `${unusedRows.length} row(s) not used by any check`,
      unusedRows.map((label) => `ignored: "${label}"`)
    );
  }

  // 7. QBO refuses to create a contra-asset account at top level: "Fixed
  // asset accounts (Accumulated Amortization, Depletion, or Depreciation)
  // cannot be parent accounts." They must name a ParentRef. This was known
  // and documented in batch-builders.mjs but enforced nowhere, so a workbook
  // omitting the ParentRef passed validation and then failed mid-load — and
  // took every journal entry referencing the account down with it.
  const accountRows = sheetToObjects(wb["01_Accounts"]);
  const hasParentColumn = (headerOf(wb, "01_Accounts") || []).includes("ParentRef");
  const needsParent = [];
  for (const row of accountRows) {
    if (!CONTRA_ASSET_SUBTYPES.has(row.AccountSubType)) continue;
    if (row.ParentRef) continue;

    // Name the accounts that could serve as the parent, so the report says
    // what to do rather than only what is wrong. A candidate is an account of
    // the same type that is not itself a contra-asset account.
    const candidates = accountRows
      .filter(
        (candidate) =>
          candidate.ExternalId !== row.ExternalId &&
          candidate.AccountType === row.AccountType &&
          !CONTRA_ASSET_SUBTYPES.has(candidate.AccountSubType)
      )
      .map((candidate) => `${candidate.ExternalId} (${candidate.Name})`);

    const remedy = candidates.length
      ? `set ParentRef to one of: ${candidates.join(", ")}`
      : `add a ${row.AccountType} parent account for it to sit under`;
    needsParent.push(
      `${row.ExternalId} (${row.Name}, ${row.AccountSubType}) has no ParentRef — ` +
      `QBO rejects this account at top level. Fix: ${remedy}` +
      (hasParentColumn ? "" : ' (01_Accounts has no ParentRef column — add one)')
    );
  }
  add(
    "contra-asset accounts have a parent",
    needsParent.length === 0,
    `${needsParent.length} would be rejected by QBO`,
    needsParent
  );

  // 8. An Inventory item needs four more fields than a Service one, and QBO
  // rejects the create with business validation error 6000 if any is
  // missing. 04_Items only requires ExternalId/Name/Type, so a workbook
  // whose Inventory rows leave the stock columns blank passed validation and
  // then failed mid-load — and because an item is a reference, every invoice
  // line pointing at one of the rejected items failed to build after it. In
  // this dataset 8 items cost 300 invoices.
  //
  // The column list comes from the builder, so the two cannot drift apart.
  const itemRows = sheetToObjects(wb["04_Items"]);
  const inventoryRows = itemRows.filter((row) => String(row.Type).trim() === "Inventory");
  if (inventoryRows.length) {
    const itemHeader = headerOf(wb, "04_Items") || [];
    const absentColumns = INVENTORY_REQUIRED_COLUMNS.filter((column) => !itemHeader.includes(column));
    const incomplete = [];
    for (const row of inventoryRows) {
      const blank = INVENTORY_REQUIRED_COLUMNS.filter(
        (column) => row[column] === undefined || String(row[column]).trim() === ""
      );
      if (blank.length) {
        incomplete.push(`${row.ExternalId} (${row.Name}) is missing ${blank.join(", ")}`);
      }
    }
    add(
      "inventory items carry their stock fields",
      absentColumns.length === 0 && incomplete.length === 0,
      absentColumns.length
        ? `04_Items has no ${absentColumns.join(", ")} column — required by ${inventoryRows.length} Inventory row(s)`
        : `${incomplete.length}/${inventoryRows.length} Inventory row(s) would be rejected by QBO`,
      [
        ...absentColumns.map((column) => `04_Items: missing column "${column}" (required for Type=Inventory)`),
        ...incomplete,
      ]
    );
  }

  // 9. The three accounts an Inventory item points at have to be of the
  // types QBO expects, and the income account is the one that bites: QBO
  // accepts any Income account on a Service item, so a workbook can point
  // hardware and services at the same revenue account, pass every other
  // check, and then have QBO reject all eight Inventory items with error
  // 6430 — which cascades into every invoice, credit memo, sales receipt
  // and refund line that names one.
  if (inventoryRows.length) {
    const accountsById = new Map(
      sheetToObjects(wb["01_Accounts"]).map((row) => [row.ExternalId, row])
    );
    const wrongAccounts = [];
    for (const row of inventoryRows) {
      for (const [column, wanted] of Object.entries(INVENTORY_ACCOUNT_SHAPES)) {
        const ref = row[column];
        if (!ref) continue; // absence is check 8's to report
        const account = accountsById.get(ref);
        if (!account) continue; // a broken reference is check 5's to report
        const mismatch = Object.entries(wanted).filter(([field, value]) => account[field] !== value);
        if (!mismatch.length) continue;
        wrongAccounts.push(
          `${row.ExternalId} (${row.Name}) ${column}=${ref} is ` +
          `${account.AccountType}/${account.AccountSubType} — QBO needs ` +
          mismatch.map(([field, value]) => `${field} "${value}"`).join(" and ")
        );
      }
    }
    add(
      "inventory items point at accounts QBO accepts",
      wrongAccounts.length === 0,
      `${wrongAccounts.length} account reference(s) would be rejected by QBO`,
      wrongAccounts
    );
  }

  // 10. An expense line is one of two shapes and LineType says which, so
  // neither ItemRef nor ExpenseAccountRef can be required outright — this
  // check enforces the choice, the way check 13 does for deposit lines.
  //
  // Nothing upstream can catch a row that gets its own shape wrong. Check 2
  // only asks whether a column EXISTS, and 18_Bill_Lines legitimately has an
  // ExpenseAccountRef column that 86 item-purchase rows leave blank. Check 6
  // builds every row, but the probe resolver answers any reference, so an
  // empty ref builds happily and QBO returns 2020 at load time instead —
  // which is exactly how 22 bills and 3 purchase orders were lost.
  const LINE_SHAPES = {
    AccountBased: ["ExpenseAccountRef"],
    ItemBased: ["ItemRef", "Qty", "UnitCost"],
  };
  const malformedLines = [];
  let typedLineSheets = 0;
  for (const sheet of [...new Set(STEPS.map((step) => step.linesSheet).filter(Boolean))]) {
    const header = headerOf(wb, sheet) || [];
    if (!header.includes("LineType")) continue; // account-based by definition
    typedLineSheets++;
    for (const line of sheetToObjects(wb[sheet])) {
      const lineType = String(line.LineType || "AccountBased").trim();
      const required = LINE_SHAPES[lineType];
      if (!required) {
        malformedLines.push(
          `${sheet}: unknown LineType "${line.LineType}" — expected ${Object.keys(LINE_SHAPES).join(" or ")}`
        );
        continue;
      }
      const blank = required.filter(
        (column) => line[column] === undefined || String(line[column]).trim() === ""
      );
      if (blank.length) {
        const parent = Object.entries(line).find(([key]) => key.endsWith("ExternalId"));
        malformedLines.push(
          `${sheet}: ${parent ? parent[1] : "?"} line ${line.LineNum} is ${lineType} ` +
          `but ${blank.join(", ")} ${blank.length === 1 ? "is" : "are"} blank`
        );
      }
    }
  }
  if (typedLineSheets) {
    add(
      "expense lines carry what their LineType needs",
      malformedLines.length === 0,
      `${malformedLines.length} line(s) would be rejected by QBO`,
      malformedLines
    );
  }

  // 11. Dates must be bare ISO strings: QBO wants YYYY-MM-DD, and the date
  // shifter rewrites them as text. A workbook whose dates are Excel serials
  // would load garbage without failing.
  const badDates = [];
  const DATE_COLUMNS = ["TxnDate", "DueDate", "ExpirationDate", "HiredDate"];
  for (const sheet of entitySheets()) {
    for (const row of sheetToObjects(wb[sheet])) {
      for (const column of DATE_COLUMNS) {
        const value = row[column];
        if (value && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
          badDates.push(`${sheet} ${row.ExternalId}: ${column}="${value}" is not YYYY-MM-DD`);
        }
      }
    }
  }
  add("dates are ISO strings", badDates.length === 0, `${badDates.length} malformed`, badDates);

  // 12. QBO enforces one namespace across Customers, Vendors and Employees.
  const names = new Map();
  const collisions = [];
  for (const sheet of ["05_Vendors", "06_Employees", "07_Customers", "08_SubCustomers"]) {
    for (const row of sheetToObjects(wb[sheet])) {
      const name = String(row.DisplayName || "").trim().toLowerCase();
      if (!name) continue;
      if (names.has(name)) collisions.push(`"${row.DisplayName}" in both ${names.get(name)} and ${sheet}`);
      else names.set(name, sheet);
    }
  }
  add(
    "DisplayNames unique across people entities",
    collisions.length === 0,
    `${collisions.length} collision(s) — QBO would reject these as duplicates`,
    collisions
  );

  // 13. A deposit line is one of exactly two things, and the builder branches
  // on which. A line naming neither a transaction to sweep nor an account
  // would still pass every check above — the reference probe only inspects
  // values that are PRESENT — and then post an AccountRef of undefined, which
  // QBO rejects mid-load. A line naming both is ambiguous: the sweep wins
  // silently and the account is discarded without a word.
  const depositLines = wb["28_Deposit_Lines"] ? sheetToObjects(wb["28_Deposit_Lines"]) : [];
  const badDepositLines = [];
  for (const line of depositLines) {
    const linked = String(line.LinkedTxnExternalId || "").trim();
    const account = String(line.AccountRef || "").trim();
    const where = `28_Deposit_Lines ${line.DepositExternalId} line ${line.LineNum || "?"}`;
    if (linked && account) {
      badDepositLines.push(`${where}: names both LinkedTxnExternalId "${linked}" and AccountRef "${account}"`);
    } else if (!linked && !account) {
      badDepositLines.push(`${where}: names neither a transaction to sweep nor an account to post to`);
    } else if (linked && !String(line.LinkedTxnType || "").trim()) {
      badDepositLines.push(`${where}: sweeps "${linked}" but has no LinkedTxnType (Payment or SalesReceipt)`);
    }
  }
  if (depositLines.length) {
    add(
      "deposit lines sweep or post, not both",
      badDepositLines.length === 0,
      `${badDepositLines.length} ambiguous line(s)`,
      badDepositLines
    );

    // A sweep deposits the WHOLE transaction, not the amount on the line.
    //
    // QBO's Deposit LinkedTxn takes TxnLineId "0", which means "all of it",
    // so the line's Amount is not an instruction — it is an assertion about
    // what the swept record is worth, and QBO will happily contradict it.
    // Nothing rejects the mismatch: the deposit simply posts the source's
    // real total and the books are off by the difference.
    //
    // That is exactly how a 3,850 hardware line added to INV-11317 leaked
    // into a deposit. The invoice grew, the payment settling it grew with
    // it, and the deposit line that sweeps that payment kept the old figure.
    // Every other check passed — the payment matched its invoice, the
    // deposit matched its own lines — because each was locally consistent.
    const sweepable = new Map();
    for (const sheet of ["15_Payments", "16_SalesReceipts"]) {
      for (const row of sheetToObjects(wb[sheet] || [])) {
        sweepable.set(row.ExternalId, Number(row.TotalAmt ?? row.Amount));
      }
    }
    const wrongSweepAmounts = [];
    for (const line of depositLines) {
      const linked = String(line.LinkedTxnExternalId || "").trim();
      if (!linked || !sweepable.has(linked)) continue;
      const source = sweepable.get(linked);
      const stated = Number(line.Amount);
      if (!Number.isFinite(source) || !Number.isFinite(stated)) continue;
      if (Math.abs(source - stated) > 0.005) {
        wrongSweepAmounts.push(
          `28_Deposit_Lines ${line.DepositExternalId} line ${line.LineNum || "?"}: sweeps ${linked} for ` +
          `${stated}, but ${linked} is worth ${source} — QBO deposits the whole ${source}`
        );
      }
    }
    add(
      "deposit sweeps match what they sweep",
      wrongSweepAmounts.length === 0,
      `${wrongSweepAmounts.length} line(s) disagree with the record they sweep`,
      wrongSweepAmounts
    );
  }

  // ── 14-19. Currency ──────────────────────────────────────────────────────
  //
  // Only for a workbook that actually carries more than one currency. A
  // single-currency workbook has nothing here to be right or wrong about, and
  // reporting rows of vacuous passes would bury the checks that mean
  // something — the same contract the inventory checks above keep.
  //
  // Every one of these maps to a specific QBO rejection or, worse, a specific
  // way of loading cleanly and being wrong. Several are unfixable after the
  // fact: CurrencyRef on a customer or vendor is immutable once the record
  // has a transaction, so a currency mismatch caught here is a one-line edit
  // and the same mismatch caught after a load is a reload.
  const features = probeContext.features;
  if (features.multiCurrency) {
    const accountsByExternalId = new Map(sheetToObjects(wb["01_Accounts"]).map((row) => [row.ExternalId, row]));
    const currencyOf = (externalId) => accountsByExternalId.get(externalId)?.CurrencyRef || features.homeCurrency;
    const txnCurrency = (row) => String(row.CurrencyRef || "").trim() || features.homeCurrency;

    // 14. Codes have to be ones the company will be told about. QBO rejects a
    // CurrencyRef naming a currency that is not in the company's list, and
    // that list is built from 01A_Currencies.
    const known = new Set(features.currencies);
    const unknownCodes = [];
    for (const sheet of entitySheets()) {
      const header = headerOf(wb, sheet) || [];
      if (!header.includes("CurrencyRef")) continue;
      for (const row of sheetToObjects(wb[sheet])) {
        const code = String(row.CurrencyRef || "").trim();
        if (code && !known.has(code)) {
          unknownCodes.push(`${sheet} ${row.ExternalId}: CurrencyRef "${code}" is not in 01A_Currencies`);
        }
      }
    }
    add(
      "currency codes are declared",
      unknownCodes.length === 0,
      `${unknownCodes.length} undeclared code(s)`,
      unknownCodes
    );

    // 15. A transaction's currency must equal its customer's or vendor's.
    // QBO derives the party's currency at creation and then refuses any
    // transaction disagreeing with it — and will not let the party be
    // converted, so this cannot be repaired after a load.
    const partyCurrency = new Map();
    for (const sheet of ["05_Vendors", "07_Customers"]) {
      for (const row of sheetToObjects(wb[sheet] || [])) {
        partyCurrency.set(row.ExternalId, String(row.CurrencyRef || "").trim() || features.homeCurrency);
      }
    }
    // A sub-customer is a Job and takes its parent's currency.
    for (const row of sheetToObjects(wb["08_SubCustomers"] || [])) {
      if (partyCurrency.has(row.ParentRef)) partyCurrency.set(row.ExternalId, partyCurrency.get(row.ParentRef));
    }
    const PARTY_COLUMNS = [
      ["11_Invoices", "CustomerRef"], ["13_CreditMemos", "CustomerRef"], ["15_Payments", "CustomerRef"],
      ["16_SalesReceipts", "CustomerRef"], ["31_RefundReceipts", "CustomerRef"],
      ["17_Bills", "VendorRef"], ["19_BillPayments", "VendorRef"], ["23_PurchaseOrders", "VendorRef"],
      ["25_VendorCredits", "VendorRef"],
      // 20_Expenses names its vendor EntityRef_Vendor, not VendorRef, and was
      // missed by this check for exactly that reason. QBO derives a
      // Purchase's currency from the vendor it is paid to — NOT from the
      // account it is paid from — so six USD expenses billed to CAD and EUR
      // vendors were silently stored as CAD and EUR on the first live run,
      // with a USD card as the payment account and nothing rejected.
      ["20_Expenses", "EntityRef_Vendor"],
    ];
    const partyMismatches = [];
    for (const [sheet, column] of PARTY_COLUMNS) {
      const header = headerOf(wb, sheet) || [];
      if (!header.includes("CurrencyRef")) continue;
      for (const row of sheetToObjects(wb[sheet])) {
        const theirs = partyCurrency.get(row[column]);
        if (!theirs) continue; // a broken reference is check 4's to report
        const ours = txnCurrency(row);
        if (ours !== theirs) {
          partyMismatches.push(
            `${sheet} ${row.ExternalId} is ${ours} but ${column} ${row[column]} is ${theirs} — ` +
            "QBO will not convert a party that already has transactions"
          );
        }
      }
    }
    add(
      "transactions match their party's currency",
      partyMismatches.length === 0,
      `${partyMismatches.length} mismatch(es)`,
      partyMismatches
    );

    // 16. Money has to land in an account of its own currency. A QBO bank
    // account holds exactly one, and rejects a transaction in another.
    const ACCOUNT_COLUMNS = [
      ["15_Payments", "DepositToAccountRef"], ["16_SalesReceipts", "DepositToAccountRef"],
      ["31_RefundReceipts", "DepositToAccountRef"], ["19_BillPayments", "BankAccountRef"],
      // 20_Expenses is deliberately NOT here. The rule holds for money that
      // settles an AR/AP balance — a payment, a bill payment, a receipt — but
      // a Purchase is not one of those, and QBO converts it: the first live
      // run posted six EUR and CAD expenses from a USD corporate card without
      // a murmur. Listing it would fail correct data.
    ];
    const accountMismatches = [];
    for (const [sheet, column] of ACCOUNT_COLUMNS) {
      const header = headerOf(wb, sheet) || [];
      if (!header.includes("CurrencyRef")) continue;
      for (const row of sheetToObjects(wb[sheet])) {
        const ref = row[column];
        if (!ref || !accountsByExternalId.has(ref)) continue;
        const theirs = currencyOf(ref);
        const ours = txnCurrency(row);
        if (ours !== theirs) {
          accountMismatches.push(
            `${sheet} ${row.ExternalId} is ${ours} but ${column} ${ref} ` +
            `(${accountsByExternalId.get(ref).Name}) is ${theirs}`
          );
        }
      }
    }
    add(
      "transactions match their bank account's currency",
      accountMismatches.length === 0,
      `${accountMismatches.length} mismatch(es)`,
      accountMismatches
    );

    // 17. A deposit sweeping a transaction is the case the account check
    // above cannot see, because the currency constraint runs through the
    // SWEPT record rather than through the deposit's own row — and
    // 27_Deposits carries no CurrencyRef at all.
    //
    // Two ways to get it wrong, and this dataset had both in one line: the
    // swept transaction is in a different currency from the account the
    // deposit pays into, and the swept transaction was never in Undeposited
    // Funds to begin with, so there is nothing there to sweep.
    const undepositedFunds = sheetToObjects(wb["01_Accounts"])
      .filter((a) => a.AccountSubType === "UndepositedFunds")
      .map((a) => a.ExternalId);
    const sweepableSources = new Map();
    for (const sheet of ["15_Payments", "16_SalesReceipts"]) {
      for (const row of sheetToObjects(wb[sheet] || [])) sweepableSources.set(row.ExternalId, row);
    }
    const depositsByExternalId = new Map(sheetToObjects(wb["27_Deposits"] || []).map((d) => [d.ExternalId, d]));
    const badSweeps = [];
    for (const line of depositLines) {
      const linked = String(line.LinkedTxnExternalId || "").trim();
      if (!linked) continue;
      const source = sweepableSources.get(linked);
      const deposit = depositsByExternalId.get(line.DepositExternalId);
      if (!source || !deposit) continue;
      const where = `28_Deposit_Lines ${line.DepositExternalId} line ${line.LineNum || "?"}`;
      const into = currencyOf(deposit.DepositToAccountRef);
      const from = String(source.CurrencyRef || "").trim() || features.homeCurrency;
      if (from !== into) {
        badSweeps.push(
          `${where}: sweeps ${linked} (${from}) into ${deposit.DepositToAccountRef} (${into}) — QBO rejects the mismatch`
        );
      }
      if (undepositedFunds.length && !undepositedFunds.includes(source.DepositToAccountRef)) {
        badSweeps.push(
          `${where}: ${linked} was deposited straight to ${source.DepositToAccountRef}, ` +
          "so it is not in Undeposited Funds and there is nothing to sweep"
        );
      }
    }
    if (depositLines.length) {
      add(
        "deposit sweeps are in the deposit's currency",
        badSweeps.length === 0,
        `${badSweeps.length} unsweepable line(s)`,
        badSweeps
      );
    }

    // 18. QBO requires both ends of a Transfer to be the same currency —
    // it moves money, it does not convert it.
    const badTransfers = [];
    for (const row of sheetToObjects(wb["29_Transfers"] || [])) {
      const from = currencyOf(row.FromAccountRef);
      const to = currencyOf(row.ToAccountRef);
      if (from !== to) {
        badTransfers.push(
          `29_Transfers ${row.ExternalId}: ${row.FromAccountRef} is ${from} but ${row.ToAccountRef} is ${to} — ` +
          "QBO transfers cannot cross currencies"
        );
      }
    }
    add(
      "transfers stay within one currency",
      badTransfers.length === 0,
      `${badTransfers.length} cross-currency transfer(s)`,
      badTransfers
    );

    // 19. The rate itself. A foreign row needs one, a home row must not
    // disagree with the identity, and HomeTotalAmt has to be the product —
    // that column is what every home-basis figure in _Reconciliation is
    // summed from, so a row whose arithmetic is off makes the preflight lie.
    const rateProblems = [];
    for (const sheet of entitySheets()) {
      const header = headerOf(wb, sheet) || [];
      if (!header.includes("ExchangeRate")) continue;
      const amountColumn = ["TotalAmt", "Amount"].find((c) => header.includes(c));
      for (const row of sheetToObjects(wb[sheet])) {
        const code = txnCurrency(row);
        const raw = String(row.ExchangeRate ?? "").trim();
        const rate = Number(raw);
        const home = code === features.homeCurrency;

        if (!home && (raw === "" || !Number.isFinite(rate) || rate <= 0)) {
          rateProblems.push(`${sheet} ${row.ExternalId} is ${code} but ExchangeRate is "${raw}"`);
          continue;
        }
        if (home && raw !== "" && Number.isFinite(rate) && rate !== 1) {
          rateProblems.push(`${sheet} ${row.ExternalId} is home currency ${code} but ExchangeRate is ${raw}, not 1`);
          continue;
        }
        if (!amountColumn || !header.includes("HomeTotalAmt")) continue;
        const stated = String(row.HomeTotalAmt ?? "").trim();
        if (stated === "") continue;
        // Compare against the UNROUNDED product and allow half a cent, which
        // is the most any correct rounding of it can differ by.
        //
        // Rounding the product first and demanding equality looks tighter and
        // is actually wrong: 3375 x 0.735 is 2480.625, a dead-centre tie, and
        // which cent it lands on depends on the rounding mode. The generator
        // is Python, whose round() goes to even and gives 2480.62; JavaScript
        // rounds half away from zero and gives 2480.63. Four rows in this
        // workbook sit on such a tie, and every one of them is correct.
        const product = Number(row[amountColumn] || 0) * (raw === "" ? 1 : rate);
        if (Math.abs(product - Number(stated)) > 0.005 + 1e-9) {
          rateProblems.push(
            `${sheet} ${row.ExternalId}: ${row[amountColumn]} x ${raw || 1} = ${round2(product)}, ` +
            `but HomeTotalAmt says ${stated}`
          );
        }
      }
    }
    add(
      "exchange rates and home totals agree",
      rateProblems.length === 0,
      `${rateProblems.length} row(s) with a bad rate or home total`,
      rateProblems
    );

    // 20. Every foreign transaction's month needs a rate in the table. The
    // foreign estimates carry no rate of their own; the loader sends them the
    // table's rate for their month (QBO would otherwise store rate 1).
    const rateTable = new Map(
      sheetToObjects(wb["01B_ExchangeRates"] || []).map((r) => [
        `${r.Currency}|${String(r.AsOfDate).slice(0, 7)}`,
        Number(r.RateToUSD),
      ])
    );
    const uncoveredMonths = new Set();
    const driftedRates = [];
    if (rateTable.size) {
      for (const sheet of entitySheets()) {
        const header = headerOf(wb, sheet) || [];
        if (!header.includes("CurrencyRef") || !header.includes("TxnDate")) continue;
        for (const row of sheetToObjects(wb[sheet])) {
          const code = txnCurrency(row);
          if (code === features.homeCurrency) continue;
          const month = String(row.TxnDate || "").slice(0, 7);
          if (!month) continue;
          const key = `${code}|${month}`;
          if (!rateTable.has(key)) {
            uncoveredMonths.add(`${code} ${month}`);
            continue;
          }
          // The rate a transaction CARRIES has to be the rate its month is
          // worth. Coverage alone does not catch a dataset whose dates have
          // moved out from under their rates — which is exactly what a
          // day-shift of a monthly rate table does, silently, to hundreds of
          // records that still load and still reconcile on face value.
          const table = rateTable.get(key);
          const carried = Number(row.ExchangeRate);
          if (Number.isFinite(carried) && Math.abs(table - carried) > 0.00005) {
            driftedRates.push(
              `${sheet} ${row.ExternalId} (${row.TxnDate}) carries ${carried}, but ${code} in ${month} is ${table}`
            );
          }
        }
      }
      // Estimates have no CurrencyRef column, so the loop above never sees
      // them; their currency is their customer's, and their rate is looked
      // up here, so a month missing from the table leaves one at rate 1.
      for (const row of sheetToObjects(wb["09_Estimates"] || [])) {
        const code = partyCurrency.get(row.CustomerRef);
        const month = String(row.TxnDate || "").slice(0, 7);
        if (!code || code === features.homeCurrency || !month) continue;
        if (!rateTable.has(`${code}|${month}`)) uncoveredMonths.add(`${code} ${month}`);
      }
      add(
        "01B_ExchangeRates covers every foreign month",
        uncoveredMonths.size === 0,
        `${uncoveredMonths.size} month(s) with no rate`,
        [...uncoveredMonths].sort().map((m) => `no rate for ${m} in 01B_ExchangeRates`)
      );
      add(
        "transactions carry their own month's rate",
        driftedRates.length === 0,
        `${driftedRates.length} transaction(s) disagree with the rate table`,
        driftedRates
      );
    }
  }

  return results;
}

function main() {
  const verbose = process.argv.includes("--verbose");
  let file;
  try {
    file = datasetPath();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  console.log(`Validating ${file}\n`);

  let wb;
  try {
    wb = readWorkbook(file);
  } catch (error) {
    console.error(`FAIL  the workbook could not be parsed: ${error.message}`);
    console.error(
      "\nThis reader supports xlsx from standard generators (openpyxl/Excel):\n" +
      "  shared strings, plain cell values, no formulas, no zip64.\n" +
      "Re-saving the file from Excel or openpyxl usually resolves it."
    );
    process.exit(1);
  }

  const results = validateWorkbook(wb);
  for (const result of results) {
    console.log(`${result.pass ? "PASS" : "FAIL"}  ${result.name.padEnd(42)} ${result.detail}`);
    if (result.samples.length && (verbose || !result.pass)) {
      const shown = verbose ? result.samples : result.samples.slice(0, SAMPLE);
      for (const sample of shown) console.log(`        ${sample}`);
      if (!verbose && result.samples.length > SAMPLE) {
        console.log(`        ...and ${result.samples.length - SAMPLE} more (--verbose for all)`);
      }
    }
  }

  const failed = results.filter((result) => !result.pass);
  if (failed.length) {
    console.log(`\n${failed.length} check(s) FAILED — this workbook is not a drop-in replacement.`);
    console.log("Fix the workbook, or adjust steps.mjs / batch-builders.mjs to match its schema.");
    process.exitCode = 1;
  } else {
    console.log("\nSchema OK. Next: npm run check, then npm run dry-run.");
  }
}

// Only run when invoked directly. Importing this module — the tests exercise
// validateWorkbook() offline — must not resolve a dataset or touch the disk.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
