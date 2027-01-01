# Running with Docker

The image `rodriguestiago0/actual-mealcards` is published for `linux/amd64`, `linux/arm64` and
`linux/arm/v7` (the arm/v7 image runs on Node 22). See [README.md](README.md) for what each
variable does.

## Published image

Example `docker-compose.yaml`. Set the provider you don't use to `false`: an enabled provider with
missing variables stops the container at startup.

```yaml
services:
  actual-mealcards:
    container_name: actual-mealcards
    image: docker.io/rodriguestiago0/actual-mealcards:latest
    environment:
      - TZ=Europe/Lisbon
      - ACTUAL_SERVER_URL=
      - ACTUAL_API_KEY= # needs Actual 26.12+; or set ACTUAL_SERVER_PASSWORD instead
      - ACTUAL_SYNC_ID=
      - ACTUAL_FILE_PASSWORD= # optional, for end-to-end encrypted budgets
      - CRON_EXPRESSION= # default "0 0 */4 * * *" (6 fields, first is seconds)
      - RUN_ON_START=false
      - NOTIFICATION_URL= # optional, e.g. telegram://TOKEN@telegram?chats=CHAT_ID
      - DEBUG= # set to 1 for verbose Actual API logs
      - ENABLE_EDENRED=true
      - EDENRED_USERNAME=
      - EDENRED_PIN=
      - EDENRED_VERSION= # default 4.1.0
      - EDENRED_IMPORT_FROM= # default 1970-01-01
      - EDENRED_ACCOUNT=
      - EDENRED_ACTUAL_ACCOUNT=
      - EDENRED_ACCOUNT_1= # optional extra accounts: _1, _2, ...
      - EDENRED_ACTUAL_ACCOUNT_1=
      - ENABLE_COVERFLEX=true
      - COVERFLEX_USERNAME=
      - COVERFLEX_PASSWORD=
      - COVERFLEX_USER_AGENT_TOKEN= # see "Coverflex token" below
      - COVERFLEX_IMPORT_FROM= # default 1970-01-01
      - COVERFLEX_ACCOUNT=
      - COVERFLEX_ACTUAL_ACCOUNT=
      - COVERFLEX_ACCOUNT_1= # optional extra accounts: _1, _2, ...
      - COVERFLEX_ACTUAL_ACCOUNT_1=
      - ENABLE_BYBIT=false
      - BYBIT_API_KEY=
      - BYBIT_API_SECRET=
      - BYBIT_IMPORT_FROM= # default: since the Bybit account was opened
      - BYBIT_ACTUAL_ACCOUNT=
      - BYBIT_TRANSFER_ACCOUNT= # optional
      - ENABLE_CGD=false
      - CGD_CONTRACT= # these three from get-cgd-token, see below
      - CGD_AUTH_TOKEN=
      - CGD_DEVICE_ID=
      - CGD_IMPORT_FROM= # default 1970-01-01
      - CGD_ACTUAL_ACCOUNT=
    restart: unless-stopped
```

Or with `docker run`:

```bash
docker run -d --name actual-mealcards \
  -e TZ=Europe/Lisbon \
  -e ACTUAL_SERVER_URL= \
  -e ACTUAL_API_KEY= \
  -e ACTUAL_SYNC_ID= \
  -e ACTUAL_FILE_PASSWORD= \
  -e CRON_EXPRESSION="0 0 */4 * * *" \
  -e RUN_ON_START=false \
  -e NOTIFICATION_URL= \
  -e ENABLE_EDENRED=true \
  -e EDENRED_USERNAME= \
  -e EDENRED_PIN= \
  -e EDENRED_ACCOUNT= \
  -e EDENRED_ACTUAL_ACCOUNT= \
  -e ENABLE_COVERFLEX=true \
  -e COVERFLEX_USERNAME= \
  -e COVERFLEX_PASSWORD= \
  -e COVERFLEX_USER_AGENT_TOKEN= \
  -e COVERFLEX_ACCOUNT= \
  -e COVERFLEX_ACTUAL_ACCOUNT= \
  -e ENABLE_BYBIT=false \
  -e BYBIT_API_KEY= \
  -e BYBIT_API_SECRET= \
  -e BYBIT_ACTUAL_ACCOUNT= \
  -e ENABLE_CGD=false \
  -e CGD_CONTRACT= \
  -e CGD_AUTH_TOKEN= \
  -e CGD_DEVICE_ID= \
  -e CGD_ACTUAL_ACCOUNT= \
  --restart unless-stopped \
  rodriguestiago0/actual-mealcards:latest
```

The budget cache (`ACTUAL_DATA_DIR`, `/usr/src/app/temp_data_actual`) lives inside the container
and holds a decrypted copy of the budget, even when it uses end-to-end encryption. It survives
restarts and is downloaded again when the container is recreated. Don't mount it on shared
storage.

## Secrets in files

Instead of putting passwords in `environment`, mount them as files and point `<NAME>_FILE` at them,
e.g. with Compose secrets:

```yaml
services:
  actual-mealcards:
    environment:
      - ACTUAL_API_KEY_FILE=/run/secrets/actual_api_key
    secrets:
      - actual_api_key
secrets:
  actual_api_key:
    file: ./actual_api_key.txt
```

See [README.md](README.md#quick-start) for the variables that support this.

## Coverflex token

Start the container with `COVERFLEX_USER_AGENT_TOKEN` empty, then generate the token inside it:

```bash
docker exec -it actual-mealcards node index.js get-coverflex-token
```

Set the printed token as `COVERFLEX_USER_AGENT_TOKEN` and recreate the container
(`docker compose up -d`).

## CGD token

Generate the Caixa Break token inside the container (with `ENABLE_CGD=false` until it's set); it
asks for the card number and CVV, so `-it` is needed:

```bash
docker exec -it actual-mealcards node index.js get-cgd-token
```

Set the printed `CGD_CONTRACT`, `CGD_AUTH_TOKEN` and `CGD_DEVICE_ID`, set `ENABLE_CGD=true`, and
recreate the container (`docker compose up -d`).

## Building from source

The repo's `docker-compose.yaml` builds the image locally. It does **not** read `.env`: fill in the
values in its `environment` section, then run:

```bash
docker compose up -d --build
```

The local build is tagged `rodriguestiago0/actual-mealcards:latest` and replaces any copy of the
published image with that tag on your machine.
