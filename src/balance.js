import { log } from "./log.js";
import { notify } from "./notify.js";

/**
 * How far Actual's balance is from the provider's, in cents; 0 when they match or the payments
 * not settled yet explain it.
 *
 * `low` and `high` are the provider's balance with and without the money it holds, equal when it
 * gives only one. Each of the `pending` amounts may or may not be deducted by the provider
 * already, and may or may not be in Actual (e.g. entered by hand when paying), so a difference
 * equal to the sum of any of them, either way, is explained.
 */
export function unexplainedDifference(actual, { low, high, pending = [] }) {
  const difference = actual - Math.min(Math.max(actual, low), high);
  if (difference === 0) return 0;
  // Every sum is kept once, so there are at most as many as cents pending, however many payments.
  const sums = new Set([0]);
  for (const amount of pending) {
    for (const sum of [...sums]) sums.add(sum + amount);
  }
  return sums.has(difference) || sums.has(-difference) ? 0 : difference;
}

/** Runs read(), or logs why it failed and returns null: the check must never fail an import. */
export async function readBalance(name, read) {
  try {
    return await read();
  } catch (err) {
    log.warn(`Couldn't read the ${name} balance, so it isn't checked: ${err.message}`);
    return null;
  }
}

/**
 * Compares an account with its provider's balance, once everything is imported into the open
 * budget. Returns null when there is nothing to compare; in a dry run Actual's balance lacks what
 * would be imported.
 */
export async function compareBalance(api, provider, accountId, balance) {
  if (!balance || api.dryRun) return null;
  return readBalance("Actual", async () => {
    const actual = await api.getAccountBalance(accountId);
    const name = (await api.getAccounts()).find(({ id }) => id === accountId)?.name ?? accountId;
    const difference = unexplainedDifference(actual, balance);
    const result = { provider, accountId, name, actual, balance, difference };
    if (difference === 0) {
      log.info(`${provider} balance matches Actual for ${accountId}`);
      return result;
    }
    result.numberFormat = await readNumberFormat(api);
    log.warn(describeMismatch(result));
    return result;
  });
}

// A locale that writes numbers like each of Actual's number formats.
const LOCALES = {
  "comma-dot": "en-US",
  "dot-comma": "de-DE",
  "space-comma": "fr-FR",
  "apostrophe-dot": "de-CH",
  "comma-dot-in": "en-IN",
};

/**
 * The number format set in Actual (its default when never set), or null when it can't be read.
 * "Hide decimals" is ignored: it would hide a difference of a few cents.
 */
async function readNumberFormat(api) {
  try {
    return (await api.getPreferences()).numberFormat ?? "comma-dot";
  } catch (err) {
    log.warn(`Couldn't read Actual's number format: ${err.message}`);
    return null;
  }
}

/** Cents as euros, always with two decimals, e.g. "1.234,56 €". */
export function euros(cents, numberFormat) {
  const locale = LOCALES[numberFormat];
  const amount = cents / 100;
  const text = locale
    ? amount.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : amount.toFixed(2);
  return `${text} €`;
}

function describeMismatch({ provider, name, actual, balance, difference, numberFormat }) {
  const format = (cents) => euros(cents, numberFormat);
  const { low, high, pending = [] } = balance;
  const lines = [
    `${name} balance doesn't match`,
    `Actual: ${format(actual)}`,
    `${provider}: ${low === high ? format(low) : `${format(low)} to ${format(high)}`}`,
    `Difference: ${difference > 0 ? "+" : ""}${format(difference)}`,
  ];
  if (pending.length > 0) {
    lines.push(`Not settled yet: ${pending.map(format).join(", ")}`);
  }
  return lines.join("\n");
}

// Per Actual account whose last check didn't match: that difference, and the one last notified.
const mismatches = new Map();

/**
 * Notifies a difference once it's the same in two runs in a row, as a purchase made while the
 * import runs can be in the balance but not in the movements yet. It's notified again only if it
 * changes, and once more when the balances match again.
 */
export async function notifyBalances(channels, results) {
  for (const result of results) {
    const { accountId, name, difference } = result;
    const last = mismatches.get(accountId);
    if (difference === 0) {
      mismatches.delete(accountId);
      if (last?.notified !== undefined) {
        await notify(channels, `✅ actual-mealcards: ${name} balance matches again`);
      }
      continue;
    }
    const repeated = last?.difference === difference;
    const send = repeated && last.notified !== difference;
    mismatches.set(accountId, { difference, notified: send ? difference : last?.notified });
    if (send) await notify(channels, `⚠️ actual-mealcards: ${describeMismatch(result)}`);
  }
}
