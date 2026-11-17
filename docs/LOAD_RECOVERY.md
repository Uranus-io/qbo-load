# Load recovery and resumption

This document captures the reusable lessons from prior NimbusStack load runs.
It intentionally excludes company-specific QBO IDs, credentials, logs, and
completed-run maps.

## Persistent state

`id_map.json` is the checkpoint. Each workbook `ExternalId` is saved with the
QBO ID returned after creation. A record already in the map is skipped on later
runs. Successful results are written atomically after every batch rather than
only after an entire entity step.

The adjacent `*.run-state.json` binds that map to its QBO realm, and
`*.counts-baseline.json` holds the record counts taken before the upload
began. Never copy an ID map between companies, delete it to “start over,” or
commit it. Deleting the baseline is equally destructive in a quieter way: the
pre-upload counts cannot be recovered once records have been created, so a
lost baseline means duplicates can no longer be detected by counting.

## Normal resume

After an ordinary item-level QBO fault:

1. Read `full-load/faults.json`.
2. Correct the source, mapping, or payload issue.
3. Rerun the failed step with `--only=<step>`.
4. The runner skips successful mapped records and retries the remainder.

## Ambiguous transport failure

A timeout or connection reset does not prove that QBO rejected the write. The
server may have committed it while the response was lost. Before retrying an
unmapped failed chunk, search QBO using stable business identifiers such as
DisplayName or DocNumber. Add only confirmed matches to the map, then resume.
Otherwise, transaction retries can create duplicates.

Duplicates created this way are invisible to per-record reconciliation: each
duplicate is a valid record, and the original is still mapped correctly. The
count comparison is what surfaces them.

```bash
npm run counts -- --compare
```

An `OVER` row means QBO holds more records of that type than the ID map claims
to have created. A `SHORT` row means records the map claims exist did not land.

Accounts need care before `OVER` is believed. QBO creates accounts by itself
as a side effect of posting transactions — an unapplied customer payment
raises "Unapplied Cash Payment Income", a billable expense raises "Billable
Expense Income" — and they can appear minutes after the load that caused
them. Those are not duplicates.

The comparison separates them by name rather than by type: QBO enforces
unique account names, so a record duplicated by a retried chunk must collide
with the name of an account the load created. An account sharing no name with
the load's work is reported but not counted as drift, whether or not the tool
recognises why QBO made it.

## Throttled writes

A 429 from the Batch API does not prove QBO left the request alone. A live
load had a throttled 30-record BillPayment chunk that QBO had already begun
committing. The loader re-sent it and QBO created all 30 again, and because
their bills were already paid, the copies landed as unapplied cash. Counts
reported `BillPayment ... OVER`, reconcile reported the mapped copies as
"applies to nothing", and QBO raised several "Unapplied Cash Bill Payment
Expense" accounts.

Every create now carries a `requestid`, and each retry re-sends the same one.
QBO answers a repeated requestid with the first attempt's result instead of
processing it again. This was verified live, including a resend that arrived
while the first attempt was still in progress. Each retry is logged as
`[retry] ... (same requestid)`.

Duplicates from a run before this change are not repaired automatically.
`npm run counts -- --explain=BillPayment` lists the unmapped copies. Delete
the mapped unapplied copy or the unmapped applied copy, so that exactly one
applied payment per bill remains in the map.

## Master record in the wrong currency

QBO can create a vendor or customer in the home currency even though the
payload named a foreign one, and return success anyway. It happened to all four
foreign vendors in one company, and the same payloads worked in another. A
party's currency cannot be changed once it has a transaction, and every
transaction takes its currency from its party. So on a multicurrency workbook
the load checks every foreign account, vendor, customer and sub-customer just
before the first transaction step. If any is wrong, it stops, listing them in
`faults.json` under `currency-check`.

At that point the records have no transactions. To continue:

1. In QBO, rename each listed record (e.g. append " - wrong currency") and
   make it inactive, so its name is free.
2. Remove its ExternalId from `id_map.json`.
3. Re-run the load. The record is created again, and the check runs again
   before any transaction.

If the same records come back in the home currency again, the company is not
honouring CurrencyRef on create. Use a different sandbox company, and run
`npm run probe-currency` against it before loading: it creates one foreign
vendor and fails the company if QBO stores it in the home currency or numbers
it from 200000001, as the affected companies did.

For a vendor-only create failure, a manual workaround is also supported.
After renaming/deactivating the wrong records and removing only their stale
ID-map entries, create replacements in QBO with the workbook's exact display
names and currencies. Keep them active and leave opening balances blank. The
next vendor step matches these records and fills company name, email, phone,
billing address, payment terms, 1099 setting and nonblank notes from the
workbook. It never sends a currency or balance change. It reads the vendor
back after the update, and stops the load if a detail or currency is wrong.
Failures appear in `faults.json` under `vendor-details`.

Use the same dataset and ID map when rerunning. `--only=terms,vendors` runs
the dependency and vendor steps without transactions; a full load does this
automatically. Matched vendors remain classified as existing records for
count reconciliation. For a fresh upload, capture counts after manual vendor
creation. Preserve the original baseline when recovering an interrupted load.
Manual additions made after that baseline can appear as extra vendors in the
count comparison; check those against the replacements you created.
Foreign accounts and customers still have to pass their currency checks.

## Fault handling

Item faults and exhausted chunk retries produce a nonzero process exit. Archive
fault output when you need a historical audit trail because a later invocation
replaces the current faults file.

## Silent field loss

Some failures produce no fault at all. QBO accepts a field the company is not
configured to store, returns a well-formed entity, and omits it. Class and
location behave this way when the company's tracking preferences are off, and
a whole load can complete with zero faults and no classes or locations.

A fault file is therefore not evidence that a load was correct. Two files
answer different questions:

- `faults.json` — records QBO rejected.
- `load-warnings.json` — values the builders could not send verbatim, such as
  a multi-address email cell reduced to one address, or a class omitted
  because the company does not track classes.

Neither proves what QBO stored. Two commands read the company back and do:

- `npm run counts -- --compare` — did the right NUMBER of records arrive?
- `npm run reconcile` — do the records that arrived carry the right VALUES?

Run both. They fail on different things: an entity type that never loaded
leaves no records for the field comparison to inspect, and a record with a
silently dropped class still counts as one record.

## Switching companies or datasets

`npm run cleanup` removes every file the tools generate: ID maps and their
temporary files, run-state sidecars, count baselines and comparisons, faults,
load warnings, reconcile reports, and worklists — including the `.dryrun` and
alternate `--id-map`/`--faults` variants. It refuses to touch anything Git
tracks, anything outside the repository, and anything it does not recognise,
and it will not run while a load or count capture is in progress.

It preserves `.env`, the Intuit app credentials, the source code, and both
workbook files.

That is a full cleanup: it also clears the realm ID and refresh token from
`.env`. `npm run cleanup -- --apply --keep-connection` deletes the same files
but keeps the connection, for starting a fresh load in the company already
connected. The Basic path runs it before it loads the starter dataset.

Two guards worth knowing:

- Revocation is refused when `.env` names a different realm than the saved
  state does. The realm is read from run-state sidecars AND count baselines,
  because `npm run counts` records a realm before any load has written a
  run-state.
- `npm run disconnect` revokes the Intuit token and clears `.env`, but
  deliberately preserves every local file. Use `cleanup` to clear state,
  `disconnect` to end the authorization, or `cleanup -- --apply --revoke` for
  both.

An ID map belongs to one dataset as well as one company. The run-state sidecar
records a fingerprint of the workbook's ExternalId set, and a load against a
map built from a different dataset is refused.

Skipping already-mapped records is the resume mechanism and is correct within
one dataset — it is what makes an interrupted load safe to re-run. Across
datasets it is destructive, and not only because rows are skipped: a row that
REFERENCES a skipped ExternalId resolves to the other dataset's QBO record, so
an invoice can be created against the wrong customer with no fault anywhere.

The fingerprint covers identifiers, not file bytes, so re-centering the
dataset's dates does not trip it. When it does trip:

```bash
npm run cleanup -- --apply                                            # start clean
node ... run-load.mjs --id-map=nimbusstack/id_map.second-sandbox.json   # separate map
node ... run-load.mjs --allow-dataset-change                          # override
```

Use the override only when every shared ExternalId means the same record in
both workbooks — a subset of the same generated data, for instance. Those
records are then skipped rather than re-created, which is usually what you
want.

## Completion check

Run the worklist builder. A zero remaining count means every source ExternalId
is mapped; it does not prove the stored QBO values are correct. Then run:

```bash
npm run counts -- --compare
npm run reconcile
```

The second compares the loaded company with the workbook — mapping, existence,
financial totals, and per-field fidelity — and exits nonzero on any
discrepancy. Deliberate gaps seeded in the source are counted separately from
values lost on the way into QBO, so the two are never confused.

To repair transactions whose class or location was dropped, enable the
company's tracking settings and reload only the affected records. Records
already in the ID map are skipped, so delete the affected entries from the map
and rerun their step with `--only=`, or correct them in QBO directly. Finish by
comparing QBO reports and representative records with the workbook.
