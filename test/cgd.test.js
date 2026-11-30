import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { loadCgdCard, loadConfig, saveEnvValues } from "../src/config.js";
import * as cgd from "../src/providers/cgd.js";

const card = { cardNumber: "1234567890123456", cvv: "123" };
const saved = { contract: "777", token: "TOKEN", deviceId: "dev-1", importFrom: "1970-01-01" };

describe("cgd.toCents", () => {
  it("takes integers as cents and decimal strings as euros", () => {
    assert.equal(cgd.toCents(42950), 42950);
    assert.equal(cgd.toCents("350"), 350);
    assert.equal(cgd.toCents("4.35"), 435);
    assert.equal(cgd.toCents("1.234,56 €"), 123456);
    assert.equal(cgd.toCents("7,2"), 720);
    assert.equal(cgd.toCents(null), 0);
    assert.equal(cgd.toCents(""), 0);
    assert.equal(cgd.toCents(3.5), null);
    assert.equal(cgd.toCents("abc"), null);
    assert.equal(cgd.toCents({}), null);
  });
});

describe("cgd.statementPeriods", () => {
  it("keeps the periods from importFrom's month on, and unreadable ones", () => {
    assert.deepEqual(
      cgd.statementPeriods(["12-2026", "11-2026", "10-2026", "weird"], "2026-11-15"),
      ["12-2026", "11-2026", "weird"],
    );
    assert.deepEqual(cgd.statementPeriods(["01-2020"], "1970-01-01"), ["01-2020"]);
  });

  it("fails on an unexpected shape", () => {
    assert.throws(() => cgd.statementPeriods("11-2026", "1970-01-01"), /statementDates/);
  });
});

describe("cgd.toDate", () => {
  it("accepts ISO, compact and day-first dates", () => {
    assert.equal(cgd.toDate("2026-11-02"), "2026-11-02");
    assert.equal(cgd.toDate("2026-11-02T10:00:00"), "2026-11-02");
    assert.equal(cgd.toDate("20261102"), "2026-11-02");
    assert.equal(cgd.toDate("02-11-2026"), "2026-11-02");
    assert.equal(cgd.toDate("02/11/2026"), "2026-11-02");
  });

  it("rejects anything else", () => {
    for (const value of ["2026-02-30", "11/2026", "", null, 20261102]) {
      assert.equal(cgd.toDate(value), null);
    }
  });
});

describe("cgd.mapTransactions", () => {
  const movements = [
    { description: "CAFE", creditAmount: 0, debitAmount: 350, bookDate: "2026-11-01" },
    { description: "CAFE", creditAmount: 0, debitAmount: 350, bookDate: "2026-11-01" },
    { description: "TOP   UP ", creditAmount: 16060, debitAmount: 0, bookDate: "2026-11-02" },
    { description: "OLD", creditAmount: 0, debitAmount: 1, bookDate: "2020-01-01" },
    { description: "BAD", creditAmount: 0, debitAmount: "x", bookDate: "2026-11-03" },
    { description: "NO DATE", creditAmount: 0, debitAmount: 1 },
  ];

  it("signs amounts, filters by date and reports malformed movements", () => {
    const skipped = [];
    const result = cgd.mapTransactions(movements, "2026-01-01", skipped);
    assert.deepEqual(
      result.map(({ date, amount, imported_payee, cleared }) => ({
        date,
        amount,
        imported_payee,
        cleared,
      })),
      [
        { date: "2026-11-01", amount: -350, imported_payee: "CAFE", cleared: true },
        { date: "2026-11-01", amount: -350, imported_payee: "CAFE", cleared: true },
        { date: "2026-11-02", amount: 16060, imported_payee: "TOP UP", cleared: true },
      ],
    );
    assert.deepEqual(skipped, ["movement 5: no numeric amount", "movement 6: no valid bookDate"]);
    // Only the bank text, as the imported payee: the payee is left for the user to set.
    assert.equal(result[0].payee_name, undefined);
  });

  it("gives identical movements distinct, stable ids", () => {
    const ids = cgd.mapTransactions(movements, "2026-01-01").map((t) => t.imported_id);
    assert.equal(new Set(ids).size, 3);
    assert.deepEqual(
      cgd.mapTransactions(movements, "2026-01-01").map((t) => t.imported_id),
      ids,
    );
    assert.match(ids[0], /^cgd-[0-9a-f]{64}$/);
  });
});

describe("cgd.deviceIdFor", () => {
  it("is a stable UUID per card", () => {
    const id = cgd.deviceIdFor(card.cardNumber);
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(cgd.deviceIdFor(card.cardNumber), id);
    assert.notEqual(cgd.deviceIdFor("6543210987654321"), id);
  });
});

/** Answers fetch calls in order, recording each request. */
function mockFetch(t, responses) {
  const queue = [...responses];
  const fetch = mock.method(globalThis, "fetch", async () => queue.shift());
  t.after(() => fetch.mock.restore());
  return fetch;
}

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });

const calls = (fetch) =>
  fetch.mock.calls.map(({ arguments: [url, options] }) => ({ url, options }));

describe("cgd.associate", () => {
  it("adds the card with its number and CVV and returns the token", async (t) => {
    const fetch = mockFetch(t, [
      json({
        authorizationToken: "TOKEN",
        prePaidContractNumber: 777,
        operationStatus: "SUCCESS",
        errorCode: "2",
      }),
    ]);
    const deviceId = cgd.deviceIdFor(card.cardNumber);
    assert.deepEqual(await cgd.associate(card), { contract: "777", token: "TOKEN", deviceId });

    const [request] = calls(fetch);
    assert.match(request.url, /\/business\/cards\/ppp\/prepaid\/adhesion$/);
    assert.deepEqual(JSON.parse(request.options.body), { ...card, deviceToken: deviceId });
    assert.equal(request.options.headers["X-CGD-APP-Name"], "APP_PREPAGOS");
    assert.equal(request.options.headers["User-Agent"], "okhttp/4.12.0");
  });

  it("uses a given device id", async (t) => {
    mockFetch(t, [
      json({ authorizationToken: "T", prePaidContractNumber: "1", operationStatus: "SUCCESS" }),
    ]);
    assert.equal((await cgd.associate({ ...card, deviceId: "fixed" })).deviceId, "fixed");
  });

  it("reports a rejected card without echoing it", async (t) => {
    mockFetch(t, [json({ message: "invalid" }, { status: 400 })]);
    t.mock.method(process.stderr, "write", () => true);
    await assert.rejects(cgd.associate(card), (err) => {
      assert.match(err.message, /rejected the card or CVV \(400\)/);
      assert.doesNotMatch(err.message, /1234567890123456|\b123\b/);
      return true;
    });
  });

  it("takes CGD's 500 business error as a rejected card", async (t) => {
    mockFetch(t, [
      json({ message: "Cartão inválido", type: "be", code: "99999" }, { status: 500 }),
    ]);
    t.mock.method(process.stderr, "write", () => true);
    await assert.rejects(cgd.associate(card), /rejected the card or CVV \(Cartão inválido\)/);
  });

  it("leaves a plain server error as it is", async (t) => {
    mockFetch(t, [new Response("down", { status: 503 })]);
    t.mock.method(process.stderr, "write", () => true);
    await assert.rejects(cgd.associate(card), /failed: 503/);
  });

  it("treats a non-success operationStatus as a rejection", async (t) => {
    mockFetch(t, [
      json({ authorizationToken: "T", prePaidContractNumber: "1", operationStatus: "ERROR" }),
    ]);
    await assert.rejects(cgd.associate(card), /didn't associate the card \(status ERROR\)/);
  });

  it("refuses a malformed card number or CVV without calling CGD", async (t) => {
    const fetch = mockFetch(t, []);
    await assert.rejects(cgd.associate({ ...card, cvv: "12" }), /3 digits/);
    assert.equal(fetch.mock.callCount(), 0);
  });
});

describe("cgd.getTransactions", () => {
  it("opens a session with the token, without the card, and reads its movements", async (t) => {
    const fetch = mockFetch(t, [
      new Response(null, { headers: { "Set-Cookie": "JSESSIONID=abc; Path=/; HttpOnly" } }),
      json({
        cards: [
          {
            contractId: "777",
            cardAccountNumber: "000111",
            availableCredit: 500,
            statementDates: ["11-2026", "10-2026", "09-2026"],
          },
        ],
      }),
      json({
        transactions: [
          { description: "CAFE", creditAmount: 0, debitAmount: 200, bookDate: "2026-11-01" },
        ],
      }),
      json({
        transactions: [
          { description: "TOP UP", creditAmount: 16000, debitAmount: 0, bookDate: "2026-10-01" },
          { description: "OLD", creditAmount: 0, debitAmount: 100, bookDate: "2026-09-30" },
        ],
      }),
    ]);

    const transactions = await cgd.getTransactions({ ...saved, importFrom: "2026-10-01" }, []);
    assert.deepEqual(
      transactions.map(({ date, amount }) => ({ date, amount })),
      [
        { date: "2026-11-01", amount: -200 },
        { date: "2026-10-01", amount: 16000 },
      ],
    );
    // 09-2026 is before importFrom's month, so it isn't requested.
    assert.equal(fetch.mock.callCount(), 4);

    const requests = calls(fetch);
    assert.match(requests[0].url, /\/system\/security\/authentications\/basic\?u=777&/);
    assert.equal(
      requests[0].options.headers.Authorization,
      `Basic ${Buffer.from("777:TOKEN:dev-1").toString("base64")}`,
    );
    assert.doesNotMatch(requests.map((r) => r.url).join(), /adhesion/);
    assert.equal(requests[1].options.headers.Cookie, "JSESSIONID=abc");
    assert.match(
      requests[2].url,
      /\/cards\/000111\/transactions\?contractId=777&statementDate=11-2026$/,
    );
    assert.match(requests[3].url, /&statementDate=10-2026$/);
    for (const { options } of requests.slice(1)) {
      assert.equal(options.headers.Cookie, "JSESSIONID=abc");
      assert.equal(options.headers.Authorization, undefined);
    }
  });

  it("asks for a new token when CGD refuses it", async (t) => {
    mockFetch(t, [new Response("no", { status: 401 })]);
    t.mock.method(process.stderr, "write", () => true);
    await assert.rejects(
      cgd.getTransactions(saved, []),
      /didn't accept the token \(401\); run `node index.js get-cgd-token`/,
    );
  });

  it("fails when the login sets no cookie", async (t) => {
    mockFetch(t, [new Response(null)]);
    await assert.rejects(cgd.getTransactions(saved, []), /no session cookie/);
  });
});

describe("CGD config", () => {
  const env = {
    ACTUAL_SERVER_URL: "https://actual.example",
    ACTUAL_SERVER_PASSWORD: "secret",
    ACTUAL_SYNC_ID: "sync-id",
    ENABLE_CGD: "true",
    CGD_CONTRACT: "777",
    CGD_AUTH_TOKEN: "TOKEN",
    CGD_DEVICE_ID: "dev-1",
    CGD_ACTUAL_ACCOUNT: "actual-cgd",
  };

  it("loads the token, not the card", () => {
    assert.deepEqual(loadConfig({ ...env, CGD_CARD_CVV: "123" }).cgd, {
      contract: "777",
      token: "TOKEN",
      deviceId: "dev-1",
      importFrom: "1970-01-01",
      actualAccount: "actual-cgd",
    });
  });

  it("says to run get-cgd-token when the token is missing", () => {
    assert.throws(
      () => loadConfig({ ...env, CGD_AUTH_TOKEN: "" }),
      /run `node index.js get-cgd-token`/,
    );
  });

  it("reads the card for get-cgd-token", () => {
    assert.deepEqual(
      loadCgdCard({ CGD_CARD_NUMBER: "1234 5678 9012 3456", CGD_CARD_CVV: " 123 " }),
      card,
    );
    assert.deepEqual(loadCgdCard({}), { cardNumber: "", cvv: "" });
  });
});

describe("saveEnvValues", () => {
  const tempEnv = (t, text) => {
    const dir = mkdtempSync(join(tmpdir(), "env-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, ".env");
    if (text !== undefined) writeFileSync(path, text);
    return path;
  };

  it("replaces set values in place, appends new ones and keeps the rest", (t) => {
    const path = tempEnv(t, "# comment\nA=1\nCGD_AUTH_TOKEN=old\nexport CGD_CONTRACT=1\nB=2");
    saveEnvValues({ CGD_AUTH_TOKEN: "new", CGD_CONTRACT: "777", CGD_DEVICE_ID: "dev" }, path);
    assert.equal(
      readFileSync(path, "utf8"),
      '# comment\nA=1\nCGD_AUTH_TOKEN="new"\nCGD_CONTRACT="777"\nB=2\nCGD_DEVICE_ID="dev"\n',
    );
  });

  it("creates a file only its owner can read", (t) => {
    const path = tempEnv(t);
    saveEnvValues({ CGD_AUTH_TOKEN: "x" }, path);
    assert.equal(readFileSync(path, "utf8"), 'CGD_AUTH_TOKEN="x"\n');
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it("refuses values it can't quote", (t) => {
    const path = tempEnv(t, "");
    assert.throws(() => saveEnvValues({ CGD_AUTH_TOKEN: 'a"b' }, path), /unexpected characters/);
  });

  it("is read back by Node's env loader", (t) => {
    const path = tempEnv(t, "");
    saveEnvValues({ CGD_AUTH_TOKEN: "abc+/=#1" }, path);
    const loaded = {};
    process.loadEnvFile.call(null, path);
    loaded.token = process.env.CGD_AUTH_TOKEN;
    delete process.env.CGD_AUTH_TOKEN;
    assert.equal(loaded.token, "abc+/=#1");
  });
});
