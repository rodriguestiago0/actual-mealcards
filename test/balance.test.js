import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { euros, notifyBalances, unexplainedDifference } from "../src/balance.js";
import { imports, runEnabledImports } from "../src/engine.js";
import { parseNotificationUrls } from "../src/notify.js";
import { getBalance as bybitBalance } from "../src/providers/bybit.js";
import { getBalance as coverflexBalance } from "../src/providers/coverflex.js";
import { callsTo, fakeApi } from "./fake-api.js";

const notifications = parseNotificationUrls("telegram://1:token@telegram?chats=42");
const actualConfig = { serverURL: "x", password: "p", syncId: "s", dataDir: "./temp_data_test" };

function mockFetch(t, answer = () => ({})) {
  const fetch = mock.method(globalThis, "fetch", async (url) => Response.json(answer(url)));
  const quiet = mock.method(process.stderr, "write", () => true);
  t.after(() => {
    fetch.mock.restore();
    quiet.mock.restore();
  });
  return () =>
    fetch.mock.calls
      .filter((call) => call.arguments[0].includes("telegram"))
      .map((call) => JSON.parse(call.arguments[1].body).text);
}

describe("unexplainedDifference", () => {
  const exact = (amount, pending) => ({ low: amount, high: amount, pending });

  it("compares to the cent", () => {
    assert.equal(unexplainedDifference(1000, exact(1000)), 0);
    assert.equal(unexplainedDifference(1001, exact(1000)), 1);
    assert.equal(unexplainedDifference(-5, exact(0)), -5);
  });

  it("accepts anything between the available and booked balances", () => {
    const balance = { low: 900, high: 1000 };
    for (const actual of [900, 950, 1000]) assert.equal(unexplainedDifference(actual, balance), 0);
    assert.equal(unexplainedDifference(899, balance), -1);
    assert.equal(unexplainedDifference(1010, balance), 10);
  });

  it("accepts a difference made of pending payments, deducted on either side", () => {
    const pending = [-443, -1000, -250];
    assert.equal(unexplainedDifference(5000 + 443, exact(5000, pending)), 0);
    assert.equal(unexplainedDifference(5000 - 443 - 250, exact(5000, pending)), 0);
    assert.equal(unexplainedDifference(5000 + 444, exact(5000, pending)), 444);
  });
});

describe("unexplainedDifference with many pending payments", () => {
  it("considers all of them", () => {
    const pending = Array.from({ length: 60 }, (_, i) => -(501 + i * 50));
    const total = -pending.reduce((sum, amount) => sum + amount, 0);
    const balance = { low: 0, high: 0, pending };
    assert.equal(unexplainedDifference(total, balance), 0);
    assert.equal(unexplainedDifference(total + 1, balance), total + 1);
  });
});

describe("euros", () => {
  it("follows each of Actual's number formats, always with two decimals", () => {
    const formats = {
      "comma-dot": "1,234,567.50 €",
      "dot-comma": "1.234.567,50 €",
      "space-comma": "1\u202f234\u202f567,50 €",
      "apostrophe-dot": "1'234'567.50 €",
      "comma-dot-in": "12,34,567.50 €",
    };
    for (const [format, text] of Object.entries(formats)) {
      // Node versions differ in which apostrophe they write.
      assert.equal(euros(123456750, format).replaceAll("’", "'"), text);
    }
    assert.equal(euros(-40, "space-comma"), "-0,40 €");
    assert.equal(euros(123456, null), "1234.56 €");
  });
});

describe("notifyBalances", () => {
  const result = (accountId, difference) => ({
    provider: "Bank",
    accountId,
    name: "Card",
    actual: 1000 + difference,
    balance: { low: 1000, high: 1000, pending: [-443] },
    difference,
  });

  it("notifies a repeated difference once, and when it matches again", async (t) => {
    const sent = mockFetch(t);
    const check = (difference) => notifyBalances(notifications, [result("once", difference)]);
    await check(500);
    assert.deepEqual(sent(), []);
    await check(500);
    await check(500);
    assert.deepEqual(sent(), [
      "⚠️ actual-mealcards: Card balance doesn't match\nActual: 15.00 €\nBank: 10.00 €\n" +
        "Difference: +5.00 €\nNot settled yet: -4.43 €",
    ]);
    await check(0);
    await check(0);
    assert.deepEqual(sent().slice(1), ["✅ actual-mealcards: Card balance matches again"]);
  });

  it("ignores a passing difference, and notifies a new one only when it repeats", async (t) => {
    const sent = mockFetch(t);
    const check = (difference) => notifyBalances(notifications, [result("moves", difference)]);
    for (const difference of [500, 0, 500, 700]) await check(difference);
    assert.equal(sent().length, 0);
    await check(700);
    await check(200);
    assert.equal(sent().length, 1);
    await check(200);
    assert.equal(sent().length, 2);
  });
});

describe("provider balances", () => {
  it("reads the Coverflex pocket", async (t) => {
    const pockets = [
      { id: "a", balance: { amount: 1 } },
      { id: "b", balance: { amount: 0 } },
    ];
    mockFetch(t, () => ({ pockets }));
    assert.deepEqual(await coverflexBalance("t", "b"), { low: 0, high: 0 });
    await assert.rejects(coverflexBalance("t", "c"), /unexpected pockets response/);
  });

  it("reads Bybit's euros", async (t) => {
    const euro = { coin: "EUR", walletBalance: "30.19", transferBalance: "" };
    mockFetch(t, () => ({ retCode: 0, result: { balance: [euro] } }));
    const credentials = { apiKey: "k", apiSecret: "s" };
    assert.deepEqual(await bybitBalance(credentials), { low: 3019, high: 3019 });
    euro.transferBalance = "20";
    assert.deepEqual(await bybitBalance(credentials), { low: 2000, high: 3019 });
  });
});

describe("balance check after an import", () => {
  const movement = {
    id: "m1",
    executed_at: "2026-01-01T12:00:00Z",
    status: "pending",
    is_debit: true,
    amount: { amount: 443 },
    description: "Shop",
  };
  const config = {
    notifications,
    actual: actualConfig,
    coverflex: { userAgentToken: "ua", importFrom: "1970-01-01", accounts: { p: "A" } },
  };
  const answer = (pockets) => (url) => {
    if (url.endsWith("/sessions")) return { token: "t" };
    if (url.endsWith("/pockets")) return pockets;
    return { movements: { list: [movement] } };
  };
  const api = (balance) =>
    fakeApi({ accounts: [{ id: "A", name: "Food card" }], balances: { A: balance } });
  const registry = { Coverflex: imports.Coverflex };

  it("notifies a mismatch on the second scheduled run", async (t) => {
    const sent = mockFetch(t, answer({ pockets: [{ id: "p", balance: { amount: 1000 } }] }));
    // Explained by the pending movement.
    for (let i = 0; i < 2; i++) await runEnabledImports(config, registry, api(1443));
    assert.deepEqual(sent(), []);
    for (let i = 0; i < 2; i++)
      assert.equal(await runEnabledImports(config, registry, api(900)), true);
    assert.equal(sent().length, 1);
    assert.match(sent()[0], /Food card balance doesn't match\n.*9\.00 €\nCoverflex: 10\.00 €/);
    await runEnabledImports(config, registry, api(1000));
    assert.match(sent()[1], /matches again/);
  });

  it("writes amounts in Actual's number format, or plainly when it can't be read", async (t) => {
    const sent = mockFetch(t, answer({ pockets: [{ id: "p", balance: { amount: 1000 } }] }));
    const withFormat = api(123456);
    withFormat.getPreferences = async () => ({ numberFormat: "dot-comma", hideFraction: "true" });
    const unreadable = api(223456);
    unreadable.getPreferences = async () => Promise.reject(new Error("no"));
    for (const budget of [withFormat, unreadable]) {
      for (let i = 0; i < 2; i++) await runEnabledImports(config, registry, budget);
    }
    assert.match(sent()[0], /Actual: 1\.234,56 €\nCoverflex: 10,00 €\nDifference: \+1\.224,56 €/);
    assert.match(sent()[1], /Actual: 2234\.56 €/);
    await runEnabledImports(config, registry, api(1000));
  });

  it("doesn't fail the import when the balance can't be read", async (t) => {
    const sent = mockFetch(t, answer({}));
    assert.equal(await runEnabledImports(config, registry, api(0)), true);
    assert.deepEqual(sent(), []);
  });

  it("isn't compared in a dry run", async (t) => {
    mockFetch(t, answer({ pockets: [{ id: "p", balance: { amount: 1000 } }] }));
    const dry = api(0);
    await imports.Coverflex.run({ ...config, actual: { ...actualConfig, dryRun: true } }, dry);
    assert.equal(callsTo(dry, "getAccountBalance").length, 0);
  });
});
