import assert from "node:assert/strict";
import test from "node:test";
import {
  ENTITIES,
  buildComparison,
  captureCounts,
  expectedCreated,
  sourceRowCounts,
} from "../nimbusstack/full-load/snapshot-counts.mjs";

const sheet = (header, ...rows) => [header, ...rows];

const wb = {
  "01_Accounts": sheet(["ExternalId", "Name"], ["ACC-1", "Checking"], ["ACC-2", "A/R"]),
  "07_Customers": sheet(["ExternalId", "DisplayName"], ["CUST-1", "One"], ["CUST-2", "Two"]),
  "08_SubCustomers": sheet(["ExternalId", "DisplayName"], ["SUB-1", "One:Job"]),
  "11_Invoices": sheet(["ExternalId", "DocNumber"], ["INV-1", "1"], ["INV-2", "2"]),
};

const row = (rows, key) => rows.find((r) => r.key === key);

test("the entity list covers every type the dataset loads, splitting sub-customers", () => {
  const keys = ENTITIES.map((definition) => definition.key);
  for (const expected of [
    "Account", "Term", "PaymentMethod", "Class", "Department", "Item", "Vendor",
    "Employee", "Customer", "CustomerSub", "Estimate", "Invoice", "CreditMemo",
    "Payment", "SalesReceipt", "Bill", "BillPayment", "Purchase", "JournalEntry",
  ]) {
    assert.ok(keys.includes(expected), `missing ${expected}`);
  }
  // Sub-customers are Customers in QBO; both rows must query that type.
  assert.equal(ENTITIES.find((d) => d.key === "CustomerSub").entity, "Customer");
  assert.match(ENTITIES.find((d) => d.key === "Department").label, /Location/);
});

test("source row counts come from each sheet", () => {
  const totals = sourceRowCounts(wb);
  assert.equal(totals.Account, 2);
  assert.equal(totals.Customer, 2);
  assert.equal(totals.CustomerSub, 1);
  assert.equal(totals.Invoice, 2);
  assert.equal(totals.Term, 0);
});

// A sandbox already owns system accounts and default terms, and the loader
// reuses them. Those rows must not be expected to raise a count.
test("records matched to existing QBO records are not expected to raise counts", () => {
  const idMap = {
    "ACC-1": { qbo_id: "1", type: "Account", note: "created via full-load batch" },
    "ACC-2": { qbo_id: "2", type: "Account", note: "matched existing account by name/type or system subtype" },
    "CUST-1": { qbo_id: "3", type: "Customer", note: "created via full-load batch" },
    "CUST-2": { qbo_id: "4", type: "Customer", note: "created via full-load batch" },
    "SUB-1": { qbo_id: "5", type: "Customer", note: "created via full-load batch" },
  };
  const { created, matched } = expectedCreated(wb, idMap);
  assert.equal(created.Account, 1);
  assert.equal(matched.Account, 1);
  assert.equal(created.Customer, 2);
  assert.equal(created.CustomerSub, 1);
  // Unmapped rows count as neither.
  assert.equal(created.Invoice, 0);
  assert.equal(matched.Invoice, 0);
});

test("a load that moved every count by exactly the expected amount is ok", () => {
  const tracked = ["Account", "Customer", "CustomerSub", "Invoice"];
  const rows = buildComparison({
    before: { Account: 90, Customer: 0, CustomerSub: 0, Invoice: 0 },
    after: { Account: 91, Customer: 2, CustomerSub: 1, Invoice: 2 },
    expected: { Account: 1, Customer: 2, CustomerSub: 1, Invoice: 2 },
  });
  const checked = rows.filter((r) => tracked.includes(r.key));
  assert.deepEqual([...new Set(checked.map((r) => r.status))], ["ok"]);
  assert.equal(row(rows, "Account").delta, 1);
  assert.equal(row(rows, "Account").before, 90);
});

// The failure the field-level reconciler cannot see: records that never
// arrived at all leave nothing to inspect.
test("records that never landed are reported as short", () => {
  const rows = buildComparison({
    before: { Invoice: 0 },
    after: { Invoice: 4600 },
    expected: { Invoice: 4643 },
  });
  const invoice = row(rows, "Invoice");
  assert.equal(invoice.status, "short");
  assert.equal(invoice.drift, -43);
});

// The other direction: a retried chunk after an ambiguous transport failure
// creates records QBO already had, and the ID map never learns about them.
test("duplicates from a retried chunk are reported as over", () => {
  const rows = buildComparison({
    before: { Bill: 0 },
    after: { Bill: 590 },
    expected: { Bill: 578 },
  });
  const bill = row(rows, "Bill");
  assert.equal(bill.status, "over");
  assert.equal(bill.drift, 12);
});

test("a non-empty starting company is not mistaken for load output", () => {
  // 90 pre-existing accounts, 50 created: the delta is what matters, not the total.
  const rows = buildComparison({
    before: { Account: 90 },
    after: { Account: 140 },
    expected: { Account: 50 },
  });
  assert.equal(row(rows, "Account").status, "ok");
  assert.equal(row(rows, "Account").delta, 50);
});

test("counts are captured for every entity, with customers split by Job", () => {
  const asked = [];
  const qb = {
    async query(text) {
      asked.push(text);
      if (/count\(\*\) from Customer where Job = true/.test(text)) {
        return { QueryResponse: { totalCount: 3 } };
      }
      if (/count\(\*\) from Customer$/.test(text)) return { QueryResponse: { totalCount: 10 } };
      return { QueryResponse: { totalCount: 7 } };
    },
  };
  return captureCounts(qb).then(({ counts, customerMethod }) => {
    assert.equal(customerMethod, "count-query");
    assert.equal(counts.Customer, 7, "top-level customers exclude Job=true");
    assert.equal(counts.CustomerSub, 3);
    assert.equal(counts.Invoice, 7);
    // One query per distinct QBO type, plus the extra Job filter.
    assert.equal(asked.filter((q) => /from Customer/.test(q)).length, 2);
  });
});

// If the Job filter is not accepted, a wrong split must not be reported.
test("an unsupported Job filter falls back to a paged scan", async () => {
  const customers = [
    { Id: "1", Job: false }, { Id: "2", Job: true }, { Id: "3", Job: true },
  ];
  const qb = {
    async query(text) {
      if (/where Job = true/.test(text)) throw new Error("QBO HTTP 400: invalid filter");
      if (/count\(\*\)/.test(text)) return { QueryResponse: { totalCount: 5 } };
      const start = Number(/startposition (\d+)/.exec(text)[1]);
      const max = Number(/maxresults (\d+)/.exec(text)[1]);
      return { QueryResponse: { Customer: customers.slice(start - 1, start - 1 + max) } };
    },
  };
  const { counts, customerMethod } = await captureCounts(qb);
  assert.equal(customerMethod, "paged-scan");
  assert.equal(counts.Customer, 1);
  assert.equal(counts.CustomerSub, 2);
});

// Diagnostic: separates records this load created from records the company
// already had, which is what explains "QBO says 44 but the tool says 35".
test("explain splits a company's records into loaded and pre-existing", async () => {
  const purchases = [
    { Id: "1", PaymentType: "Cash", TotalAmt: 10, MetaData: { CreateTime: "2024-01-02T00:00:00Z" } },
    { Id: "2", PaymentType: "Check", TotalAmt: 20, MetaData: { CreateTime: "2024-01-02T00:00:00Z" } },
    { Id: "77", PaymentType: "CreditCard", TotalAmt: 30, MetaData: { CreateTime: "2026-09-15T00:00:00Z" } },
  ];
  const qb = {
    async query(text) {
      if (/count\(\*\)/.test(text)) return { QueryResponse: { totalCount: purchases.length } };
      const start = Number(/startposition (\d+)/.exec(text)[1]);
      const max = Number(/maxresults (\d+)/.exec(text)[1]);
      return { QueryResponse: { Purchase: purchases.slice(start - 1, start - 1 + max) } };
    },
  };
  const idMap = { "EXP-1": { qbo_id: "77", type: "Purchase", note: "created via full-load batch" } };

  const { explainEntity } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  const result = await explainEntity(qb, idMap, "Purchase");

  assert.equal(result.scalarCount, 3);
  assert.equal(result.createdByThisLoad, 1);
  assert.equal(result.preExisting, 2, "records the company already had");
  assert.deepEqual(result.preExistingByDay, [["2024-01-02", 2]]);
  assert.match(result.samples[0], /id=1.*Cash/);
});

test("explain scopes customers to the half of the split being asked about", async () => {
  const customers = [
    { Id: "1", DisplayName: "Top", Job: false },
    { Id: "2", DisplayName: "Sub", Job: true },
    { Id: "3", DisplayName: "Sub2", Job: true },
  ];
  const qb = {
    async query(text) {
      if (/count\(\*\)/.test(text)) return { QueryResponse: { totalCount: 3 } };
      const start = Number(/startposition (\d+)/.exec(text)[1]);
      const max = Number(/maxresults (\d+)/.exec(text)[1]);
      return { QueryResponse: { Customer: customers.slice(start - 1, start - 1 + max) } };
    },
  };
  const { explainEntity } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  const subs = await explainEntity(qb, {}, "CustomerSub");
  assert.equal(subs.scopedCount, 2);
  const tops = await explainEntity(qb, {}, "Customer");
  assert.equal(tops.scopedCount, 1);
});

// Deposit, VendorCredit, Transfer and RefundReceipt were counted for context
// only, on the understanding that the dataset never created them. The
// extended workbook does create all four, and leaving them in
// CONTEXT_ENTITIES would have inverted the check: every record the load
// correctly created would have been reported as an intruder.
test("the six added types are counted as loaded, not as context", async () => {
  const { ENTITIES, ALL_ENTITIES, CONTEXT_ENTITIES, buildComparison } = await import(
    "../nimbusstack/full-load/snapshot-counts.mjs"
  );
  assert.deepEqual(CONTEXT_ENTITIES, []);

  const byKey = new Map(ENTITIES.map((d) => [d.key, d]));
  for (const [key, sheet] of [
    ["PurchaseOrder", "23_PurchaseOrders"],
    ["VendorCredit", "25_VendorCredits"],
    ["Deposit", "27_Deposits"],
    ["Transfer", "29_Transfers"],
    ["CreditCardPayment", "30_CreditCardPayments"],
    ["RefundReceipt", "31_RefundReceipts"],
  ]) {
    assert.equal(byKey.get(key)?.sheet, sheet, `${key} must count against ${sheet}`);
    assert.notEqual(byKey.get(key)?.context, true, `${key} is loaded, so it is not a context row`);
  }
  assert.equal(ALL_ENTITIES.length, ENTITIES.length);

  // A delta matching what the ID map claims was created is now correct,
  // where the same delta used to be reported as drift.
  const loaded = buildComparison({ before: { Deposit: 0 }, after: { Deposit: 3 }, expected: { Deposit: 3 } });
  assert.equal(loaded.find((r) => r.key === "Deposit").status, "ok");

  const short = buildComparison({ before: { Deposit: 0 }, after: { Deposit: 1 }, expected: { Deposit: 3 } });
  assert.equal(short.find((r) => r.key === "Deposit").status, "short");
});

// CreditCardPayment answers to one name when posted and another when queried.
// Getting this backwards means counts and reconcile both ask QBO for an
// entity it has never heard of.
test("CreditCardPayment is queried under its CreditCardPaymentTxn name", async () => {
  const { ENTITIES } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  const { STEPS } = await import("../nimbusstack/full-load/steps.mjs");

  const counted = ENTITIES.find((d) => d.key === "CreditCardPayment");
  assert.equal(counted.entity, "CreditCardPaymentTxn");

  const step = STEPS.find((s) => s.key === "creditcardpayments");
  assert.equal(step.batchType, "CreditCardPayment", "the payload posts under the short name");
  assert.equal(step.queryEntity, "CreditCardPaymentTxn");
  assert.equal(step.singleEndpoint, "creditcardpayment", "not batchable — posted one at a time");
});

// The two lists drifted apart once already: four entities kept being counted
// as "not loaded" after the loader had started creating them. Every sheet the
// loader writes must be counted, and every sheet counted must be one the
// loader writes — otherwise a whole entity type can go missing with nothing
// to notice it.
test("what the loader writes and what counts tracks are the same sheets", async () => {
  const { ENTITIES, CONTEXT_ENTITIES } = await import(
    "../nimbusstack/full-load/snapshot-counts.mjs"
  );
  const { STEPS } = await import("../nimbusstack/full-load/steps.mjs");

  const loaded = new Set(STEPS.map((step) => step.sheet));
  const counted = new Set(ENTITIES.map((definition) => definition.sheet));

  assert.deepEqual(
    [...loaded].filter((sheet) => !counted.has(sheet)),
    [],
    "these sheets are loaded but never counted"
  );
  assert.deepEqual(
    [...counted].filter((sheet) => !loaded.has(sheet)),
    [],
    "these sheets are counted but never loaded — they belong in CONTEXT_ENTITIES"
  );
  // A context row has no sheet: it is counted precisely because nothing
  // loads it.
  for (const definition of CONTEXT_ENTITIES) {
    assert.equal(definition.sheet, undefined);
    assert.equal(definition.context, true);
  }
});

test("a sandbox full of sample data reports zero created and no drift", async () => {
  const { buildComparison } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  // The state a fresh sandbox is actually in: records present, none ours.
  const rows = buildComparison({
    before: { Purchase: 35, Payment: 16, Deposit: 5 },
    after: { Purchase: 35, Payment: 16, Deposit: 5 },
    expected: {},
  });
  const checked = rows.filter((r) => ["Purchase", "Payment", "Deposit"].includes(r.key));
  assert.deepEqual([...new Set(checked.map((r) => r.status))], ["ok"]);
  assert.equal(rows.find((r) => r.key === "Purchase").before, 35);
});

// A baseline captured before an entity was tracked has no "before" value for
// it. Treating that as zero would invent a delta equal to the company's whole
// holding and report it as duplicates.
test("an entity missing from an older baseline is reported as unknown, not drift", async () => {
  const { buildComparison } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  const rows = buildComparison({
    before: { Invoice: 0 },            // a 19-entity baseline: no Deposit key
    after: { Invoice: 10, Deposit: 5 },
    expected: { Invoice: 10 },
  });

  const deposit = rows.find((r) => r.key === "Deposit");
  assert.equal(deposit.status, "no-baseline");
  assert.equal(deposit.before, null);
  assert.equal(deposit.drift, null, "no drift can be computed without a starting point");

  // A recorded entity is still checked normally.
  assert.equal(rows.find((r) => r.key === "Invoice").status, "ok");

  // And an unknown starting point is not counted as a load failure.
  const failures = rows.filter((r) => r.status === "short" || r.status === "over");
  assert.deepEqual(failures, []);
});

test("a zero in the baseline is a real count, not a missing one", async () => {
  const { buildComparison } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  const rows = buildComparison({
    before: { Deposit: 0 },
    after: { Deposit: 3 },
    expected: {},
  });
  const deposit = rows.find((r) => r.key === "Deposit");
  assert.equal(deposit.status, "over", "0 recorded then 3 present is real movement");
  assert.equal(deposit.drift, 3);
});

// QBO creates accounts by itself as a side effect of posting transactions,
// on its own schedule. Recognising them by AccountSubType was guesswork about
// QBO's internal enum — "Billable Expense Income" turns out to be subtype
// ServiceFeeIncome — so a clean load kept being reported as having
// duplicates. The reliable test is name collision: QBO enforces unique
// account names, so a retry-duplicate must share a name with our work.
test("accounts QBO raised itself are not counted as drift", async () => {
  const { classifyUnexpectedAccounts, buildComparison } = await import(
    "../nimbusstack/full-load/snapshot-counts.mjs"
  );
  const baselineAt = "2026-09-15T12:41:43.474Z";
  const accounts = [
    { Id: "50", Name: "Checking", MetaData: { CreateTime: "2026-09-15T12:00:00Z" } },
    { Id: "60", Name: "Deferred Revenue", MetaData: { CreateTime: "2026-09-15T12:43:00Z" } },
    { Id: "126", Name: "Unapplied Cash Payment Income", AccountSubType: "UnappliedCashPaymentIncome", MetaData: { CreateTime: "2026-09-15T12:43:02Z" } },
    { Id: "127", Name: "Unapplied Cash Bill Payment Expense", AccountSubType: "UnappliedCashBillPaymentExpense", MetaData: { CreateTime: "2026-09-15T12:43:06Z" } },
    // Appeared minutes after the load, and its subtype does not resemble its name.
    { Id: "128", Name: "Billable Expense Income", AccountSubType: "ServiceFeeIncome", MetaData: { CreateTime: "2026-09-15T12:47:46Z" } },
  ];
  const idMap = { "ACC-2100": { qbo_id: "60", type: "Account", note: "created via full-load batch" } };

  const result = classifyUnexpectedAccounts(accounts, idMap, baselineAt);
  assert.equal(result.foreign.length, 3);
  assert.deepEqual(result.duplicates, [], "none shares a name with our work");
  assert.equal(result.recognised.length, 3, "all three are familiar QBO system accounts");
  assert.deepEqual(result.unrecognised, []);

  const rows = buildComparison({
    before: { Account: 35 },
    after: { Account: 62 },
    expected: { Account: 24 },
    autoCreated: { Account: result.foreign.length },
  });
  const account = rows.find((r) => r.key === "Account");
  assert.equal(account.delta, 27);
  assert.equal(account.drift, 0);
  assert.equal(account.status, "ok");
});

// The case the whole mechanism exists for: a genuine duplicate must still be
// caught, and it is recognisable by colliding with a name we created.
test("an account duplicating one this load created is reported as drift", async () => {
  const { classifyUnexpectedAccounts, buildComparison } = await import(
    "../nimbusstack/full-load/snapshot-counts.mjs"
  );
  const accounts = [
    { Id: "60", Name: "Deferred Revenue", MetaData: { CreateTime: "2026-09-15T12:43:00Z" } },
    { Id: "61", Name: "deferred revenue", MetaData: { CreateTime: "2026-09-15T12:44:00Z" } },
  ];
  const idMap = { "ACC-2100": { qbo_id: "60", type: "Account", note: "created via full-load batch" } };
  const result = classifyUnexpectedAccounts(accounts, idMap, "2026-09-15T12:41:43.474Z");

  assert.equal(result.duplicates.length, 1, "name match is case-insensitive");
  assert.deepEqual(result.foreign, []);

  const rows = buildComparison({
    before: { Account: 0 },
    after: { Account: 2 },
    expected: { Account: 1 },
    autoCreated: { Account: result.foreign.length },
  });
  assert.equal(rows.find((r) => r.key === "Account").status, "over");
});

test("an unfamiliar account is reported separately but still not blamed on the load", async () => {
  const { classifyUnexpectedAccounts } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  const accounts = [
    { Id: "200", Name: "Marketing Retainer", AccountSubType: "Expense", MetaData: { CreateTime: "2026-09-15T13:00:00Z" } },
  ];
  const result = classifyUnexpectedAccounts(accounts, {}, "2026-09-15T12:41:43.474Z");
  assert.equal(result.unrecognised.length, 1);
  assert.equal(result.recognised.length, 0);
  assert.deepEqual(result.duplicates, [], "someone else's account is not our duplicate");
});

test("accounts predating the baseline are not treated as new", async () => {
  const { classifyUnexpectedAccounts } = await import("../nimbusstack/full-load/snapshot-counts.mjs");
  const accounts = [
    { Id: "1", Name: "Advertising", MetaData: { CreateTime: "2026-09-15T12:00:00Z" } },
  ];
  const result = classifyUnexpectedAccounts(accounts, {}, "2026-09-15T12:41:43.474Z");
  assert.deepEqual([...result.foreign, ...result.duplicates], []);
});
