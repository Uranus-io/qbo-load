# QBO BulkFlow

Load an Excel dataset into a QuickBooks Online sandbox, then check the records
and financial totals. Requires **Node.js 20+**.

## Before you start

1. In the [Intuit Developer portal](https://developer.intuit.com), create a
   QuickBooks app with the `com.intuit.quickbooks.accounting` scope. Keep its
   **Development** Client ID and Client Secret at hand.
2. Register `http://localhost:8000/callback` as the app's development redirect
   URI. If port 8000 is taken on your machine, pick another port and register
   that URI instead.
3. **Use a newly created QBO sandbox for your first load**, with no previous
   BulkFlow uploads or manually entered transactions.

## Run it

```bash
npm run status   # test the QuickBooks connection, and connect if there is none
npm run basic    # Basic path: load the starter dataset into the connected sandbox
npm start        # guided menu: load any workbook, resume, verify, other tools
```

### Test the connection

`npm run status` reads the connection saved in `.env` and names the company it
reaches: realm, home currency, multicurrency, and whether class, location and
inventory tracking are on. It changes nothing in QBO. Without a working
connection it walks you through connecting:

1. **App settings:** enter your Client ID, Client Secret (hidden as you type)
   and redirect port. They are saved to `.env`; later runs offer to reuse them.
2. **Connect:** your browser opens the Intuit sign-in page. Choose the sandbox
   to load into. If the port is busy, the wizard shows what holds it and lets
   you retry or switch ports.

### Basic path: the starter dataset

`npm run basic` loads the starter dataset,
`data/starter/NimbusStack_QBO_Starter.xlsx`, into the connected sandbox in one
command. It is a 206-record slice of the NimbusStack company: the reference
data (accounts, terms, payment methods, classes, locations, service items,
employees), 10 customers and 3 vendors with all of their transactions, and at
least one record for every load step. It is USD only and has no inventory, so
the sandbox needs only class and location tracking.

It reports one line per stage:

```
QBO BulkFlow · Basic path · starter dataset (206 records)
✔ Connection        Sandbox Company_US_1 · realm 9130000000000001 · sandbox
✔ Sandbox check     no NimbusStack data yet
✔ Cleanup           no old local files, connection kept
✔ Dates             timeline now ends 2026-10-09
✔ Workbook checks   schema, totals and dry run
✔ Company settings  class and location tracking on
✔ Load              all 206 records in
✔ Verification      record counts and 71/71 value checks match

Done. The starter dataset is in Sandbox Company_US_1. Full log: logs/basic.log
```

- **Cleanup** removes local files left by earlier runs and keeps the
  connection. **Dates** moves the starter's timeline so it ends today.
  **Workbook checks** are validation, totals and a dry run. **Load** captures
  record counts first, and **Verification** compares counts and stored values.
- Everything the stages print goes to `logs/basic.log`, which each run
  overwrites.
- It does not ask before loading: the Connection line names the sandbox it
  loads into, and it turns on class and location tracking there. It asks only
  when it needs a decision: connecting when nothing is connected, or switching
  sandbox when the connected one already has NimbusStack data.
- If a stage fails, the run stops there and shows the few lines that explain
  why. Fix the cause and run `npm run basic` again: it resumes where it
  stopped, without shifting the dates again. Run it once the load is done and
  it verifies the sandbox again.

### Full guided load (`npm start`)

`npm start` opens a menu: load any of the four workbooks with guided checks,
run the Basic path, resume or verify a load, test the connection, or open other
tools. The guided load:

1. **Workbook:** choose one from `data/`. The menu shows each workbook's
   inventory and currency features.
2. **Checks:** optional date shift, validation, workbook totals, company
   settings (it can turn these on for you), the multicurrency probe for
   multicurrency workbooks, a dry run, and a check that the sandbox does not
   already hold the workbook's transactions.
3. **Load:** after you confirm, it captures record counts, loads the workbook,
   and verifies counts and stored values. It ends with a summary.

If a step fails, choose **Retry** after fixing the issue, **Continue anyway**,
or **Quit**. Run `npm start` again at any time to resume or verify a load;
successful records are checkpointed, so a resumed load continues where it
stopped.

For the other tools (worklist, exchange-rate repair, cleanup, disconnecting,
tests), choose **Other tools** from the `npm start` menu.

Do not commit `.env` or put inline comments after its values.

## Running steps manually

The sections below are the individual commands `npm start` runs, for when you
want to run one step on its own or script the load.

### 1. Connect your sandbox

Keep using the same sandbox and ID map when resuming a load. For first-time
setup, create your local configuration:

```bash
cp .env.example .env
chmod 600 .env
```

Set `QUICKBOOKS_CLIENT_ID` and `QUICKBOOKS_CLIENT_SECRET` in `.env` using
the app's **Development** keys. If you registered a port other than 8000, set
`QUICKBOOKS_REDIRECT_URI` to match. Keep `QUICKBOOKS_ENVIRONMENT=sandbox` and
leave the refresh token and realm ID blank.

```bash
npm run auth
```

Open the printed URL (or add `-- --open` to launch the browser) and select
your intended sandbox. The callback saves the token and realm ID.

### 2. Choose a workbook

The workbooks live in `data/`.

| Workbook | Inventory | Currencies |
|---|---|---|
| `NimbusStack_QBO_Base_Clean_Extended.xlsx` **(default)** | No | USD |
| `NimbusStack_QBO_Base_Inventory.xlsx` | Yes | USD |
| `NimbusStack_QBO_Base_MultiCurrency.xlsx` | No | USD, CAD, EUR |
| `NimbusStack_QBO_Base_MC_Inventory.xlsx` | Yes | USD, CAD, EUR |

Set the workbook for every command in your current terminal:

```bash
export QBO_DATASET=NimbusStack_QBO_Base_MultiCurrency.xlsx
```

`data/starter/NimbusStack_QBO_Starter.xlsx` is the Basic path's starter dataset: a
subset of all four workbooks above, USD only, with no inventory. `npm run
build-starter` rebuilds it from them, and the tests fail if it falls out of date.

Change the filename to your chosen workbook; a bare filename is looked up in
`data/`. **Re-export in each new terminal.**

To override it for one command:

```bash
npm run validate -- --dataset=NimbusStack_QBO_Base_Inventory.xlsx
```

Use the same workbook for validation, loading, counts, and reconciliation.
Check the dataset shown by `validate` or `load` before proceeding.

### 3. Prepare and check

Optional: move the workbook's dates so its latest date is on or before today.
Do this **before loading**; it changes the workbook, not existing QBO records.

```bash
npm run shift-dates -- --anchor=latest --dry-run
npm run shift-dates -- --anchor=latest
```

The shifter keeps an `.original.xlsx` baseline and uses whole months for
multicurrency datasets.

For multicurrency workbooks, first enable multicurrency in a USD-home company
as described in the next section. Then run:

```bash
npm run validate       # schema and references
npm run check          # workbook financial totals
npm run preferences    # required company settings
npm run dry-run        # build payloads without calling QBO
```

Enable class tracking **per transaction line** and location tracking.
Inventory workbooks also need inventory quantity tracking.
`npm run preferences -- --enable` can enable supported settings; if QBO
rejects the change, enable them in its UI and rerun the check.

### 4. Probe multicurrency

Skip this section for USD-only workbooks.

Use a company with **USD home currency** and enable multicurrency in QBO
before loading. Enabling multicurrency is permanent; the loader does not turn
it on for you.

```bash
npm run probe-currency                    # test CAD
npm run probe-currency -- --currency=EUR   # also test EUR
```

Each probe creates a test vendor, checks its stored currency and ID, and makes
it inactive.

- **Pass:** proceed with the load. You do not need to create vendors manually.
- **Fail:** inspect the reported reason. If QBO stores foreign vendors in USD,
  use another sandbox or create the four vendors below manually.

| Exact vendor display name | Currency |
|---|---|
| Jordan PLC | CAD |
| Perry-Soto | CAD |
| Larson, Dodson and Vance | EUR |
| Jarvis, Finley and Jones | EUR |

For manual creation, enter the display name and currency, keep the vendor
active, and leave the opening balance blank. The loader fills in company name,
email, phone, billing address, payment terms, 1099 settings, and nonblank notes
from the workbook. It preserves the currency and verifies the saved details.

QBO may ignore CAD/EUR on API-created vendors; see this [related Intuit developer report](https://help.developer.intuit.com/s/bridea/a3H4R000002SVUIUA4/need-to-allow-api-access-to-select-which-currency-to-pay-vendor-when-creating-a).

Create these vendors **before capturing counts**. The fallback does not make
the probe pass; foreign accounts and customers must still pass the loader's
currency checks. If a previous load already created wrong-currency records,
follow [load recovery](docs/LOAD_RECOVERY.md#master-record-in-the-wrong-currency)
first.

### 5. Load and verify

```bash
npm run counts             # capture the baseline before the first load
npm run load
npm run counts -- --compare # compare record counts
npm run reconcile          # check stored values and financial totals
```

Run both verification commands. A load with no API faults can still contain
missing or incorrect values. Keep the original counts baseline when resuming;
use `counts -- --force` only before a fresh upload.

If only account counts differ, run `npm run counts -- --explain=Account`.
QBO may add or replace its own default accounts.

### Resume or switch datasets

To resume, fix the reported issue and rerun `npm run load` with the **same
company, workbook, and ID map**. Successful records are checkpointed after each
batch. Matched foreign vendors are updated when their workbook details differ.

For a specific step, use `npm run load -- --only=billpayments`; its dependencies
must already be mapped. Use `--only=terms,vendors` to run just those two steps.

Keep `nimbusstack/id_map.json` and its run-state and counts-baseline
files. They are needed to resume and verify the load. Check `faults.json` for
failures and `load-warnings.json` for values the loader could not send verbatim,
both under `nimbusstack/full-load/`.

For a different company, use a separate checkout or separate state paths
(`--id-map` and `--faults`). Use the same ID-map path for load, counts, and
reconcile. See [company isolation](docs/QBO_UPLOAD_GUIDE.md#company-isolation-and-production-protection).

## Other commands

| Command | Purpose |
|---|---|
| `npm start` | Guided run of setup, checks, load, and verification |
| `npm run status` | Test the QuickBooks connection; connect if there is none |
| `npm run basic` | Basic path: load the starter dataset |
| `npm run check-existing` | Before a load, look up the workbook's transactions in QBO; add `-- --ignore-id-map` to ignore local state |
| `npm run build-starter` | Rebuild the starter dataset from the four full workbooks; add `-- --check` to only verify it |
| `npm run worklist` | List records not yet mapped in the default ID map |
| `npm run repair-rates` | Preview exchange-rate corrections; add `-- --apply` to write |
| `npm run cleanup` | Preview a cleanup of local state; add `-- --apply` to perform it (see below for the two modes) |
| `npm run disconnect` | Revoke the connection while retaining local state |
| `npm test` | Run automated tests |

`npm run cleanup` has two modes. `-- --apply` is a full cleanup: it deletes the
local load state and clears the realm ID and refresh token from `.env`, ready to
connect another company. `-- --apply --keep-connection` deletes the same files
and keeps the connection, for a fresh load into the company already connected;
the Basic path runs this one. Neither deletes QBO records. Keep state you still need, then run
`npm run auth` to connect again. Production loads are refused unless
`--allow-production` is explicitly passed.

## More detail

- [Upload guide](docs/QBO_UPLOAD_GUIDE.md) — setup, schema, and QBO behavior
- [Load recovery](docs/LOAD_RECOVERY.md) — failed loads, retries, and state management

Keep credentials, ID maps, and generated reports out of version control.

## License

[MIT](LICENSE)
