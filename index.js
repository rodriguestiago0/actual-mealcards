#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  loadCgdCard,
  loadConfig,
  loadCoverflexCredentials,
  loadEnvFile,
  saveEnvValues,
} from "./src/config.js";
import { imports } from "./src/engine.js";
import { silenceLibraryLogs } from "./src/log.js";
import { associate, openSession } from "./src/providers/cgd.js";
import { getUserAgentToken } from "./src/providers/coverflex.js";

const USAGE = `
  Usage
    $ node index.js <command>

  Commands
    import-myedenred     Sync My Edenred accounts to Actual Budget
    import-coverflex     Sync Coverflex accounts to Actual Budget
    import-bybit         Sync Bybit EU card and deposits to Actual Budget
    import-cgd           Sync the CGD Caixa Break card to Actual Budget
    get-coverflex-token  Log in to Coverflex with an OTP and print the user agent token
    get-cgd-token        Add the CGD card with its number and CVV, and save its token to .env

  Options
    -n, --dry-run        Import without saving any change to the budget
    -h, --help           Show this help
`;

/** Asks a question on the terminal; with hidden, what is typed isn't echoed. */
async function ask(question, { hidden = false } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    rl._writeToOutput = (text) => {
      if (text.startsWith(question)) process.stdout.write(question);
      else if (text.includes("\n")) process.stdout.write("\n");
    };
  }
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/**
 * Adds the CGD card once, with its number and CVV (from CGD_CARD_NUMBER / CGD_CARD_CVV, or asked
 * for), checks that its token opens a session, and saves the token to .env. Imports then use only
 * the token, so the CVV needn't be kept anywhere.
 */
async function getCgdToken() {
  let { cardNumber, cvv } = loadCgdCard();
  if (!cardNumber) cardNumber = (await ask("Caixa Break card number: ")).replace(/\s/g, "");
  if (!cvv) cvv = await ask("CVV (3 digits on the back): ", { hidden: true });
  const card = await associate({
    cardNumber,
    cvv,
    deviceId: process.env.CGD_DEVICE_ID || undefined,
  });
  await openSession(card);
  saveEnvValues({
    CGD_CONTRACT: card.contract,
    CGD_AUTH_TOKEN: card.token,
    CGD_DEVICE_ID: card.deviceId,
  });
  process.stdout.write(
    "Saved CGD_CONTRACT, CGD_AUTH_TOKEN and CGD_DEVICE_ID to .env.\n" +
      "Imports no longer need CGD_CARD_NUMBER or CGD_CARD_CVV: you can remove them.\n",
  );
}

async function askOtp() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question("Enter your OTP code: ")).trim();
  } finally {
    rl.close();
  }
}

/**
 * Points the import at a private copy of the budget, removed when the process exits. The scheduler
 * may be using ACTUAL_DATA_DIR at the same time, and two Actual API instances must not share it.
 * Removed on exit, not after the import: the API still writes there after shutdown() resolves.
 */
function usePrivateBudgetCopy(config) {
  const dir = mkdtempSync(join(tmpdir(), "actual-mealcards-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  config.actual.dataDir = dir;
}

async function runImport(name, provider, { dryRun }) {
  const config = loadConfig();
  if (!config[name]) throw new Error(`${name} import is not enabled`);
  config.actual.dryRun = dryRun;
  usePrivateBudgetCopy(config);
  await provider.run(config);
}

const commands = {
  "import-myedenred": (options) => runImport("edenred", imports.Edenred, options),
  "import-coverflex": (options) => runImport("coverflex", imports.Coverflex, options),
  "import-bybit": (options) => runImport("bybit", imports.Bybit, options),
  "import-cgd": (options) => runImport("cgd", imports.CGD, options),
  // Needs only the Coverflex credentials, not the Actual or import settings.
  // Needs only the card, not the Actual or import settings.
  "get-cgd-token": getCgdToken,
  "get-coverflex-token": async () => {
    const token = await getUserAgentToken(loadCoverflexCredentials(), askOtp);
    process.stdout.write(`Your COVERFLEX_USER_AGENT_TOKEN is: ${token}\n`);
  },
};

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    "dry-run": { type: "boolean", short: "n" },
  },
});
const [command] = positionals;

if (values.help || !command) {
  console.log(USAGE);
  process.exit(command || values.help ? 0 : 1);
}
if (!commands[command]) {
  console.error(`Unknown command: ${command}\n${USAGE}`);
  process.exit(1);
}

try {
  loadEnvFile();
  silenceLibraryLogs();
  await commands[command]({ dryRun: values["dry-run"] ?? false });
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
