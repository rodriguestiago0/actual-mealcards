import { createHash, randomUUID } from "node:crypto";
import { requestJson } from "../http.js";
import { log } from "../log.js";

// Caixa Break (CGD's prepaid meal card), through the CaixaDirecta app's pre-login flow: the card
// is associated once with its number and CVV, which gives a token, and each run opens a cookie
// session with that token. Not documented by CGD: recovered from the app, verified live on
// 2026-11-30.
const BASE_URL = "https://app.cgd.pt/pceApi/rest/v1";
const APP_VERSION = "7.1.2";

function appHeaders() {
  return {
    // CGD's edge answers anything that isn't a mobile client with an HTML "Ocorreu um erro!" page
    // (HTTP 200); the app sends OkHttp's User-Agent.
    "User-Agent": "okhttp/4.12.0",
    "X-CGD-APP-Device": "as5",
    "X-CGD-APP-Version": APP_VERSION,
    "X-CGD-APP-LANGUAGE": "pt-PT",
    "X-CGD-APP-Name": "APP_PREPAGOS",
    "X-CGD-APP-Possibly-Rooted": "false",
    "X-CGD-JOURNEY-ID": randomUUID(),
  };
}

/**
 * A device UUID for a card. CGD ties a card's token to the device it was issued to, so the same
 * one must be sent with it: derived from the card number, so asking for a new token keeps it.
 */
export function deviceIdFor(cardNumber) {
  const hex = createHash("sha256").update(`actual-mealcards:cgd:${cardNumber}`).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Adds the card to a device with its number and CVV, as the app does once, returning the
 * long-lived { contract, token, deviceId } that opens sessions from then on. The card number and
 * CVV never appear in errors or logs.
 */
export async function associate({ cardNumber, cvv, deviceId = deviceIdFor(cardNumber) }) {
  if (!/^\d{16}$/.test(cardNumber) || !/^\d{3}$/.test(cvv)) {
    throw new Error("The card number must be 16 digits and the CVV 3 digits");
  }
  let association;
  try {
    association = await requestJson(`${BASE_URL}/business/cards/ppp/prepaid/adhesion`, {
      method: "POST",
      headers: appHeaders(),
      body: { cardNumber, cvv, deviceToken: deviceId },
    });
  } catch (err) {
    // A rejected card answers 500 with a business error, e.g. {"message":"Cartão inválido",
    // "type":"be","code":"99999"}; a 4xx (other than rate limiting) is taken as one too.
    const business = businessError(err.body);
    if (business || (err.status >= 400 && err.status < 500 && err.status !== 429)) {
      throw new Error(`CGD rejected the card or CVV (${business?.message ?? err.status})`, {
        cause: err,
      });
    }
    throw err;
  }
  const token = association?.authorizationToken;
  const contract = association?.prePaidContractNumber;
  // Success is operationStatus "SUCCESS"; errorCode is "2" even then, so it says nothing.
  const status = association?.operationStatus;
  if ((status != null && String(status).toUpperCase() !== "SUCCESS") || !token || !contract) {
    throw new Error(`CGD didn't associate the card (status ${status ?? "none"})`);
  }
  return { contract: String(contract), token: String(token), deviceId };
}

/**
 * Opens a cookie session with a card's token, as the app does each time it starts (no CVV),
 * returning what the reads need.
 */
export async function openSession({ contract, token, deviceId }) {
  const headers = appHeaders();
  const cookies = new Map();
  const basic = Buffer.from(`${contract}:${token}:${deviceId}`).toString("base64");
  try {
    await requestJson(
      `${BASE_URL}/system/security/authentications/basic?u=${encodeURIComponent(contract)}` +
        "&includeAccountsInResponse=false",
      {
        method: "POST",
        headers: { ...headers, Authorization: `Basic ${basic}` },
        cookies,
        body: {},
      },
    );
  } catch (err) {
    if (businessError(err.body) || [400, 401, 403].includes(err.status)) {
      throw new Error(
        `CGD didn't accept the token (${businessError(err.body)?.message ?? err.status}); ` +
          "run `node index.js get-cgd-token` for a new one",
        { cause: err },
      );
    }
    throw err;
  }
  if (cookies.size === 0) throw new Error("CGD login set no session cookie");
  return { contract: String(contract), headers, cookies };
}

/** The {message} of a CGD business error body ("type": "be"), or null. */
function businessError(body) {
  try {
    const json = JSON.parse(body);
    return json?.type === "be" && json.message ? json : null;
  } catch {
    return null;
  }
}

/** The card of the session's contract, from the prepaid cards list. */
async function fetchCard({ contract, headers, cookies }) {
  const json = await requestJson(`${BASE_URL}/business/cards/ppp/prepaid/cards`, {
    headers,
    cookies,
  });
  const cards = json?.cards;
  // An unofficial API: a changed response shape must fail, not import nothing every run.
  if (!Array.isArray(cards) || cards.length === 0)
    throw new Error("CGD: unexpected cards response");
  const card = cards.find((c) => String(c?.contractId) === contract) ?? cards[0];
  if (card?.cardAccountNumber == null) throw new Error("CGD: card has no cardAccountNumber");
  return card;
}

/**
 * The card's statement periods (MM-YYYY, newest first) that can hold movements from importFrom on.
 * Unreadable periods are kept, so nothing is missed.
 */
export function statementPeriods(statementDates, importFrom) {
  if (!Array.isArray(statementDates)) throw new Error("CGD: unexpected statementDates");
  const fromMonth = importFrom.slice(0, 7);
  return statementDates.map(String).filter((period) => {
    const match = /^(\d{2})-(\d{4})$/.exec(period);
    return !match || `${match[2]}-${match[1]}` >= fromMonth;
  });
}

/**
 * The movements of the open period and of every closed statement period from importFrom on; one
 * period, each, per request.
 */
async function fetchMovements(session, card, importFrom) {
  const base =
    `${BASE_URL}/business/cards/ppp/prepaid/cards/${encodeURIComponent(card.cardAccountNumber)}` +
    `/transactions?contractId=${encodeURIComponent(card.contractId ?? session.contract)}`;
  // statementDates lists only closed statements. Without statementDate CGD answers the open
  // period, which holds every movement since the last statement.
  const periods = [null, ...statementPeriods(card.statementDates ?? [], importFrom)];
  const movements = [];
  for (const period of periods) {
    const query = period ? `&statementDate=${encodeURIComponent(period)}` : "";
    const json = await requestJson(`${base}${query}`, {
      headers: session.headers,
      cookies: session.cookies,
    });
    const list = json?.transactions;
    if (!Array.isArray(list)) throw new Error("CGD: unexpected transactions response");
    movements.push(...list);
  }
  return movements;
}

/**
 * An amount in integer cents, or null. CGD sends integer cents (42950 is 429.50 €), as a number or
 * a string of digits; a decimal string ("429.50" or "429,50") is taken as euros.
 */
export function toCents(value) {
  if (value == null || value === "") return 0;
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value !== "string") return null;
  if (/^\s*\d+\s*$/.test(value)) return Number(value);
  let text = value.replace(/[\s\u00a0€]|EUR/g, "");
  if (text.includes(",")) text = text.replace(/\./g, "").replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  return Math.round(Number(text) * 100);
}

/** A bookDate as YYYY-MM-DD, or null. CGD sends ISO dates; a few others are accepted. */
export function toDate(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  let match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/.exec(text) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  let date = match && `${match[1]}-${match[2]}-${match[3]}`;
  if (!date) {
    match = /^(\d{2})[-/.](\d{2})[-/.](\d{4})$/.exec(text);
    date = match && `${match[3]}-${match[2]}-${match[1]}`;
  }
  if (!date) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
}

/**
 * Maps movements to Actual transactions from importFrom on. Malformed movements are left out and
 * described in skipped, so one bad movement doesn't block the rest.
 */
export function mapTransactions(movements, importFrom, skipped = []) {
  const seen = new Map();
  const transactions = [];
  for (const [index, movement] of movements.entries()) {
    const date = toDate(movement?.bookDate);
    const credit = toCents(movement?.creditAmount);
    const debit = toCents(movement?.debitAmount);
    const reason =
      (!date && "no valid bookDate") ||
      ((credit === null || debit === null) && "no numeric amount") ||
      null;
    if (reason) {
      skipped.push(`movement ${index + 1}: ${reason}`);
      continue;
    }
    if (date < importFrom) continue;

    // CGD pads the merchant and its city with runs of spaces.
    const description = String(movement.description ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const amount = Math.abs(credit) - Math.abs(debit);
    // CGD has no movement id, so derive one from its content. Identical movements get an
    // occurrence suffix so they aren't merged into one.
    const key = `${date}|${description}|${amount}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    transactions.push({
      date,
      amount,
      payee_name: description,
      imported_payee: description,
      imported_id: `cgd-${createHash("sha256").update(`${key}#${occurrence}`).digest("hex")}`,
      cleared: true,
    });
  }
  return transactions;
}

/** The card's available and booked balances in cents, as a range, or null without either. */
function cardBalance({ availableCredit, bookBalance }) {
  const amounts = [availableCredit, bookBalance].filter(Number.isInteger);
  if (amounts.length === 0) {
    log.warn("CGD: no balance in the cards response, so it isn't checked");
    return null;
  }
  return { low: Math.min(...amounts), high: Math.max(...amounts) };
}

/**
 * Opens a session with the token and fetches the card's balance and its movements, mapped, from
 * importFrom on.
 */
export async function getTransactions(config, skipped) {
  const session = await openSession(config);
  const card = await fetchCard(session);
  const movements = await fetchMovements(session, card, config.importFrom);
  return {
    transactions: mapTransactions(movements, config.importFrom, skipped),
    balance: cardBalance(card),
  };
}
