import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FX_NOTE_CREATED,
  isDeferredFxAccountRow,
  mapSystemFxAccount,
  pickSystemFxAccount,
} from "../nimbusstack/full-load/fx-account.mjs";
import { expectedCreated } from "../nimbusstack/full-load/snapshot-counts.mjs";

const MULTI = { multiCurrency: true, homeCurrency: "USD" };
const SINGLE = { multiCurrency: false, homeCurrency: "USD" };
const FX_ROW = { ExternalId: "ACC-7100", Name: "Exchange Gain or Loss", AccountType: "Other Expense" };

// The loader used to create 7100 first, so QBO named its own account
// "Exchange Gain or Loss-1" and posted every cent of FX there.
test("a multicurrency workbook leaves the FX account for QBO to create", () => {
  assert.equal(isDeferredFxAccountRow(FX_ROW, MULTI), true);
  assert.equal(isDeferredFxAccountRow({ ...FX_ROW, Name: " exchange gain or LOSS " }, MULTI), true);
  assert.equal(isDeferredFxAccountRow({ ...FX_ROW, Name: "Bank Fees" }, MULTI), false);
});

test("a single-currency workbook loads the same row as an ordinary account", () => {
  assert.equal(isDeferredFxAccountRow(FX_ROW, SINGLE), false);
});

test("QBO's account is found by subtype, whatever it is named", () => {
  const accounts = [
    { Id: "1", Name: "Exchange Gain or Loss", AccountSubType: "OtherMiscellaneousExpense" },
    { Id: "94", Name: "Exchange Gain or Loss-1", AccountSubType: "ExchangeGainOrLoss" },
  ];
  assert.equal(pickSystemFxAccount(accounts).Id, "94");
  assert.equal(pickSystemFxAccount([...accounts, { Id: "95", AccountSubType: "ExchangeGainOrLoss" }]), undefined);
  assert.equal(pickSystemFxAccount([{ Id: "95", AccountSubType: "ExchangeGainOrLoss", Active: false }]), undefined);
});

function fakeQbo(accounts) {
  const queries = [];
  return {
    queries,
    query: async (q) => {
      queries.push(q);
      return { QueryResponse: { Account: accounts } };
    },
  };
}

test("the deferred row is mapped once QBO has created its account", async () => {
  const qb = fakeQbo([{ Id: "94", Name: "Exchange Gain or Loss", AccountSubType: "ExchangeGainOrLoss" }]);
  const idMap = {};
  const mapped = await mapSystemFxAccount(qb, [FX_ROW], idMap, MULTI, { note: FX_NOTE_CREATED });
  assert.deepEqual(mapped, ["ACC-7100"]);
  assert.deepEqual(idMap["ACC-7100"], { qbo_id: "94", type: "Account", note: FX_NOTE_CREATED });
  assert.match(qb.queries[0], /AccountType = 'Other Expense'/);
});

test("nothing is mapped, or even queried, when nothing is waiting", async () => {
  const qb = fakeQbo([]);
  const idMap = { "ACC-7100": { qbo_id: "1", type: "Account" } };
  assert.deepEqual(await mapSystemFxAccount(qb, [FX_ROW], idMap, MULTI, { note: FX_NOTE_CREATED }), []);
  assert.equal(qb.queries.length, 0);
});

test("before QBO creates its account, the row stays unmapped", async () => {
  const idMap = {};
  assert.deepEqual(await mapSystemFxAccount(fakeQbo([]), [FX_ROW], idMap, MULTI, { note: FX_NOTE_CREATED }), []);
  assert.equal("ACC-7100" in idMap, false);
});

// QBO's account appeared during the load, so counts must expect it.
test("an FX account QBO created during the load counts as created", () => {
  const wb = { "01_Accounts": [["ExternalId", "Name"], ["ACC-7100", "Exchange Gain or Loss"]] };
  const { created, matched } = expectedCreated(wb, { "ACC-7100": { qbo_id: "94", type: "Account", note: FX_NOTE_CREATED } });
  assert.equal(created.Account, 1);
  assert.equal(matched.Account, 0);
});
