# Actual Meal Cards

Imports transactions from prepaid meal cards into [Actual Budget](https://actualbudget.org).
Supported providers: **My Edenred** (Portugal), **Coverflex**, **Caixa Break** (CGD) and the **Bybit EU** card. Run an import once from the
command line or on a schedule, either with Node.js or with Docker (see
[README.Docker.md](README.Docker.md)).

## Quick start

1. Requires Node.js 22+. Clone this repo and run `npm ci`.
2. In Actual, create one account per card. The first import has no starting balance, so add it
   to the account yourself.
3. Copy `.env.sample` to `.env` and set:
   - `ACTUAL_SERVER_URL`
   - `ACTUAL_API_KEY`, created in Actual under **Settings → General → Security → API keys** with
     access to this budget (needs Actual 26.12 or later), or `ACTUAL_SERVER_PASSWORD` instead.
     When both are set, the API key is used
   - `ACTUAL_SYNC_ID`, found in Actual under **Settings → Show advanced settings → Sync ID**
   - `ACTUAL_FILE_PASSWORD`, only if the budget uses end-to-end encryption

   Secrets can also be read from a file (e.g. a Docker secret): set `<NAME>_FILE` to its path
   instead of `<NAME>`. This works for `ACTUAL_API_KEY`, `ACTUAL_SERVER_PASSWORD`,
   `ACTUAL_FILE_PASSWORD`,
   `EDENRED_PIN`, `COVERFLEX_PASSWORD`, `COVERFLEX_USER_AGENT_TOKEN`, `BYBIT_API_SECRET`,
   `CGD_AUTH_TOKEN` and `NOTIFICATION_URL`.

4. Set up at least one provider: [My Edenred](#my-edenred), [Coverflex](#coverflex),
   [Caixa Break](#caixa-break-cgd) or [Bybit EU](#bybit-eu).
5. Run one import: `node index.js import-myedenred`, `import-coverflex`, `import-cgd` or
   `import-bybit`. Import
   on a schedule: `npm start`.

`node index.js -h` lists the commands. The scheduler caches the budget in `ACTUAL_DATA_DIR`
(default `./temp_data_actual`). An import run from the command line downloads its own copy into a
temporary directory, removed when it exits, so it can run while the scheduler is running.

Add `--dry-run` (`-n`) to an import command to see what it would do without saving anything, e.g.
`node index.js import-coverflex --dry-run`. Imports are previewed with Actual's own dry run, other
changes (updated and deleted transactions) are logged and skipped, and nothing is synced. The
budget is still opened the way the app opens it, so Actual's schedule service can post due
"automatically add" schedules, as opening the app would.

## Account mapping

Each provider account maps to an Actual account through a pair of variables. The Actual account ID
is in the app's URL when you open the account (`/accounts/<ID>`).

| Provider account    | Actual account             |
| ------------------- | -------------------------- |
| `EDENRED_ACCOUNT`   | `EDENRED_ACTUAL_ACCOUNT`   |
| `COVERFLEX_ACCOUNT` | `COVERFLEX_ACTUAL_ACCOUNT` |

For more cards, add pairs with a `_1`, `_2`, ... suffix (e.g. `EDENRED_ACCOUNT_1` /
`EDENRED_ACTUAL_ACCOUNT_1`). Numbering stops at the first incomplete pair; the importer logs a
warning naming any later variables it ignores.

To skip older history, set `EDENRED_IMPORT_FROM` / `COVERFLEX_IMPORT_FROM` / `CGD_IMPORT_FROM` / `BYBIT_IMPORT_FROM` (`YYYY-MM-DD`; any
other format stops the importer at startup). The default, `1970-01-01`, imports everything.

A transaction you delete in Actual stays deleted: later imports don't add it again. Set
`REIMPORT_DELETED=true` to have imports add deleted transactions back instead.

## My Edenred

Set `ENABLE_EDENRED=true` and fill in:

| Variable           | Value                                                                  |
| ------------------ | ---------------------------------------------------------------------- |
| `EDENRED_USERNAME` | Your Edenred user ID: a GUID, **not** your email address               |
| `EDENRED_PIN`      | The PIN you use in the app                                             |
| `EDENRED_ACCOUNT`  | Your card ID                                                           |
| `EDENRED_VERSION`  | App version sent to Edenred (default `4.1.0`); raise it if login fails |

### Get the user ID and card ID

The app doesn't show these, so capture them from the mobile app's traffic with an HTTPS proxy
(e.g. [Proxyman](https://proxyman.io) on iOS):

- **User ID:** the `userId` in the body of the `POST .../authenticate/pin` request
- **Card ID:** the `<ID>` in the path of `GET .../protected/card/<ID>/accountmovement`

### Caveats

- Every movement is imported as cleared, including pending ones. If Edenred later drops a pending
  movement, delete it in Actual yourself.
- Edenred movements have no ID, so the importer derives one from the name, time and amount. If one
  of those changes when a movement settles, the settled movement is imported as a new transaction.
- Identical movements (same name, time and amount) are imported as separate transactions.

## Coverflex

Set `ENABLE_COVERFLEX=true` and fill in `COVERFLEX_USERNAME` (your email), `COVERFLEX_PASSWORD`,
`COVERFLEX_ACCOUNT` and `COVERFLEX_ACTUAL_ACCOUNT`. Imports also need `COVERFLEX_USER_AGENT_TOKEN`,
which you generate with a command:

### Get the user agent token

The token lets imports log in without an OTP. Set `COVERFLEX_USERNAME` and `COVERFLEX_PASSWORD`
(nothing else is needed for this command), then run:

```bash
node index.js get-coverflex-token
# or, in Docker:
docker exec -it actual-mealcards node index.js get-coverflex-token
```

Enter the OTP code Coverflex sends you, then set the printed token as `COVERFLEX_USER_AGENT_TOKEN`.
In the 30 days before it expires, every Coverflex import logs a warning and, if
[notifications](#notifications) are set up, sends a reminder (at most once a day).

### Get the account ID

Log in to Coverflex in a browser and open the developer tools' Network tab. Find the request to
`https://menhir-api.coverflex.com/api/employee/movements` and copy the value of its `pocket_id`
query parameter.

### Caveats

- Only confirmed movements are imported as cleared; pending ones are imported as uncleared.
- Movements are dated by the day in the local time zone (`TZ`, e.g. `Europe/Lisbon`), not in UTC.
  Movements imported by earlier versions near midnight move to the local day on the next import.
- Cancelled movements are deleted from Actual automatically, unless you reconciled them: those are
  kept, with a warning in the log.

## Caixa Break (CGD)

Imports the Caixa Geral de Depósitos Caixa Break meal card into one Actual account. Like the
CaixaDirecta app, it adds the card once with its number and the 3-digit CVV on its back (no
CaixaDirecta user or PIN), which gives a long-lived token; imports use only the token.

1. Run `node index.js get-cgd-token`. It asks for the card number and CVV in the terminal
   (the CVV isn't shown, and neither is read from the environment), checks the token works, and prints `CGD_CONTRACT`,
   `CGD_AUTH_TOKEN` and `CGD_DEVICE_ID`: set them in `.env` or the container's environment
   (`CGD_AUTH_TOKEN` can also be read from a file with `CGD_AUTH_TOKEN_FILE`).
2. Set `ENABLE_CGD=true` and `CGD_ACTUAL_ACCOUNT` (the Actual account ID).

### Caveats

- The API was recovered from the app and isn't documented, so CGD may change it without notice.
  Try `node index.js import-cgd --dry-run` first.
- How long the token lasts is unknown. When CGD stops accepting it, imports fail with a message
  (and a notification) to run `get-cgd-token` again; they never use the CVV on their own.
- CGD ties the token to `CGD_DEVICE_ID`, derived from the card number so a new token keeps it.
- Movements are read one statement period (month) at a time, from `CGD_IMPORT_FROM`'s month on.
- Movements have no ID, so each is identified by its date, description and amount. The
  description is kept as the imported payee; the payee is left for you to set.

## Bybit EU

Imports the Bybit Card's purchases and refunds, and the account's euro deposits (SEPA, Apple Pay,
MB Way, ...), campaign bonuses and crypto sold for euros, into one Actual account: every card on the Bybit account goes
there.

1. On bybit.eu, create a read-only API key with the **Exchange History** permission (system
   generated, HMAC). Keys expire, so note the date and renew it.
2. Set `ENABLE_BYBIT=true`, `BYBIT_API_KEY`, `BYBIT_API_SECRET` and `BYBIT_ACTUAL_ACCOUNT` (the
   Actual account ID).
3. Optionally, set `BYBIT_TRANSFER_ACCOUNT` to the Actual account that tracks Bybit's other
   accounts (e.g. crypto in the Unified account): euro transfers between them and the Funding
   account are imported as transfers to it. Without it, they're imported with a "Bybit Unified"
   payee.

Bybit EU's API keys can't read card transactions directly, so the importer uses its tax export:
it requests a report, waits for Bybit to prepare it (usually 2–5 minutes, at most 30) and downloads it.
Reports cover at most 12 months each, so a longer history takes several, requested at once. The
first scheduled import fetches everything since `BYBIT_IMPORT_FROM` (or since the account was
opened); later ones in the same process only fetch the last 30 days.

### Caveats

- Card purchases are imported once they settle, usually a day after the payment: authorizations
  have no link to the purchase they become, so importing them would count each payment twice.
- Amounts are in euros, as charged. Foreign purchases note the original amount and the fee.
- Pending refunds, deposits and sales are imported once they complete.
- Card purchases are dated by the day of the payment; deposits and transfers by the day in the
  local time zone (`TZ`).

## Scheduling

`npm start` runs every enabled import on `CRON_EXPRESSION`. The default, `0 0 */4 * * *`, runs
every 4 hours; the expression takes 6 fields, the first being seconds. Scheduled imports never
overlap. Set
`RUN_ON_START=true` to also import once at startup.

## Notifications

You get a message when a scheduled import fails, and again on each failed run until it works,
when you get a "recovered" message. Imports run from the command line send no failure messages;
the Coverflex token reminder is sent by both.

After a scheduled import, each Coverflex, Caixa Break and Bybit account's balance is compared with
Actual's, and you get a message when they don't match:

- Payments not settled yet are taken into account: a difference they explain isn't reported.
- A difference is only reported once it's the same in two runs in a row, as a purchase made during
  an import can be in the balance before it's in the movements. It's reported again if it changes,
  and you get another message when the balances match again.
- Amounts use the number format set in Actual, always with decimals.
- The Actual account needs the right starting balance, unless the whole history is imported.
- Accounts whose import failed aren't compared. A balance that can't be read is only logged.

Imports run from the command line only log the comparison, and dry runs skip it. Edenred balances
aren't checked.

Set `NOTIFICATION_URL` to one or more space-separated URLs. They use the same format as
[Watchtower](https://containrrr.dev/watchtower/notifications/) (Shoutrrr), so you can reuse existing
Watchtower URLs:

| Service  | URL                                                                           |
| -------- | ----------------------------------------------------------------------------- |
| Telegram | `telegram://BOT_TOKEN@telegram?chats=CHAT_ID[,CHAT_ID]`                       |
| Discord  | `discord://TOKEN@WEBHOOK_ID`                                                  |
| Slack    | `slack://hook:T-B-X@webhook` (from `https://hooks.slack.com/services/T/B/X`)  |
| Email    | `smtp://USER:PASSWORD@HOST:PORT/?from=ADDRESS&to=ADDRESS[,ADDRESS]`           |
| ntfy     | `ntfy://[USER:PASSWORD@]HOST/TOPIC`                                           |
| Gotify   | `gotify://HOST/APP_TOKEN`                                                     |
| Webhook  | `generic+https://HOST/PATH` (POSTs JSON `{"title": "...", "message": "..."}`) |

Telegram also accepts `channels=` instead of `chats=`, as older Watchtower URLs use it.

URL-encode special characters in credentials (e.g. `@` → `%40`). Email follows Shoutrrr's
`encryption=` values: `Auto` (default) uses implicit TLS on port 465 and STARTTLS on other ports,
`ImplicitTLS` and `ExplicitTLS` (STARTTLS) force one or the other, and `None` sends in clear text.
STARTTLS is required: if the server doesn't offer it, the email fails instead of being sent
unencrypted. For a relay without TLS, set `encryption=None` (or Shoutrrr's `usestarttls=No`). For
plain-HTTP servers, add `?scheme=http` (ntfy) or `?disabletls=yes` (Gotify).

## Logs

Output is timestamped. The Actual API's own verbose logging is hidden unless `DEBUG=1`.

## Development

`npm run lint`, `npm run format`, `npm test`. Release process: [RELEASING.md](RELEASING.md).
