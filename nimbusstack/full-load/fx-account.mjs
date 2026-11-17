// QBO's exchange gain/loss account belongs to QBO.
//
// A multicurrency company posts realized FX to a system account it creates
// itself — AccountSubType ExchangeGainOrLoss, named "Exchange Gain or Loss" —
// the first time a foreign transaction needs one. The multicurrency workbooks
// also list an account by that name (7100), and the loader used to create it
// in the accounts step, long before any foreign invoice existed.
//
// So the name was taken when QBO came to create its own. It did not reuse the
// loader's account: it created "Exchange Gain or Loss-1" and posted every cent
// of realized FX there. On the first live load 7100 ended with no postings at
// all, and the gain sat in an account the workbook has never heard of.
//
// The row is therefore not created. It is left for QBO to create, and mapped
// to QBO's account — by subtype, not name — once that account exists. Anything
// referencing 7100 then resolves to the account QBO actually posts to.
import { queryAll } from "./qbo-query.mjs";

export const QBO_FX_ACCOUNT_NAME = "Exchange Gain or Loss";
export const QBO_FX_SUBTYPE = "ExchangeGainOrLoss";

const normalize = (value) => String(value || "").trim().toLocaleLowerCase("en-US");

// Only a multicurrency workbook has anything to defer: a single-currency
// company never creates the system account, so there the row is an ordinary
// account and loads as one.
export function isDeferredFxAccountRow(row, features) {
  return Boolean(features?.multiCurrency) && normalize(row?.Name) === normalize(QBO_FX_ACCOUNT_NAME);
}

// QBO's own FX account, if it has made one. More than one active candidate is
// not guessed between.
export function pickSystemFxAccount(accounts) {
  const candidates = (accounts || []).filter(
    (account) => account.AccountSubType === QBO_FX_SUBTYPE && account.Active !== false
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

// Maps every deferred row that is not yet mapped onto QBO's FX account.
// Returns the ExternalIds it mapped; an empty list means QBO has not created
// the account yet, or nothing was waiting for it.
//
// `note` says how counts should read the mapping. An account QBO created
// during this load raised the company's count and must be expected to
// ("created ..."); one it already had did not ("matched existing ...").
export async function mapSystemFxAccount(qb, accountRows, idMap, features, { note }) {
  const pending = (accountRows || []).filter((row) => isDeferredFxAccountRow(row, features) && !idMap[row.ExternalId]);
  if (!pending.length) return [];
  const account = pickSystemFxAccount(await queryAll(qb, "Account", { where: "AccountType = 'Other Expense'" }));
  if (!account) return [];
  for (const row of pending) {
    idMap[row.ExternalId] = { qbo_id: String(account.Id), type: "Account", note };
  }
  return pending.map((row) => row.ExternalId);
}

export const FX_NOTE_EXISTING = "matched existing QBO exchange gain/loss account by subtype";
export const FX_NOTE_CREATED = "created by QBO as its exchange gain/loss account during this load; mapped by subtype";
