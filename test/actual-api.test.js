// Runs the import against the real @actual-app/api on a local budget: no server, no network.
// Catches the fake API (test/fake-api.js) drifting from what an API update actually does.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import * as realApi from "@actual-app/api";
import {
  deleteByImportedIds,
  dryRunApi,
  importTransactions,
  matchByClosestDate,
} from "../src/actual.js";
import { importEdenred } from "../src/engine.js";

const syncId = "local-budget";

describe("import against the real Actual API", () => {
  let dataDir;
  let budgetId;
  let accountId;
  // withBudget would download the budget from a server; load the local one instead. Everything
  // else (init without a server, getAccounts, importTransactions, sync, shutdown) is the real API.
  // sync() needs a server too, so it's a no-op here.
  const localApi = () => ({
    ...realApi,
    downloadBudget: () => realApi.loadBudget(budgetId),
    sync: async () => {},
  });

  async function openBudget() {
    await realApi.init({ dataDir: join(dataDir, syncId) });
    await realApi.loadBudget(budgetId);
  }

  before(async () => {
    // The API logs through console; keep the test output readable.
    for (const method of ["log", "info", "debug"]) mock.method(console, method, () => {});
    dataDir = await mkdtemp(join(tmpdir(), "actual-mealcards-test-"));
    // The API writes metadata.json without awaiting it (savePrefs from the sync listener), so it
    // can still be writing after shutdown(). Remove the budget only once the process is done.
    process.on("exit", () => rmSync(dataDir, { recursive: true, force: true }));
    await mkdir(join(dataDir, syncId));
    const internal = await realApi.init({ dataDir: join(dataDir, syncId) });
    await internal.send("create-budget", { budgetName: "Test", avoidUpload: true });
    [{ id: budgetId }] = await realApi.getBudgets();
    accountId = await realApi.createAccount({ name: "Edenred" }, 0);
    await realApi.shutdown();
  });

  after(async () => {
    await realApi.shutdown().catch(() => {});
    mock.restoreAll();
  });

  it("imports Edenred movements once and skips them on the next run", async (t) => {
    const fetch = mock.method(globalThis, "fetch", async (url) =>
      Response.json(
        url.includes("/authenticate/pin")
          ? { data: { token: "tok" } }
          : {
              data: {
                movementList: [
                  {
                    transactionName: "cafe",
                    transactionDate: "2024-12-02T09:30:00",
                    amount: -4.35,
                  },
                  {
                    transactionName: "cafe",
                    transactionDate: "2024-12-02T09:30:00",
                    amount: -4.35,
                  },
                  {
                    transactionName: "Top-up",
                    transactionDate: "2024-12-01T00:00:00",
                    amount: 160.6,
                  },
                ],
              },
            },
      ),
    );
    t.after(() => fetch.mock.restore());
    const config = {
      actual: { syncId, dataDir, reimportDeleted: false },
      edenred: {
        username: "u",
        pin: "1",
        version: "4.1.0",
        importFrom: "1970-01-01",
        accounts: { card: accountId },
      },
    };

    await importEdenred(config, localApi());
    await importEdenred(config, localApi());

    await openBudget();
    const saved = await realApi.getTransactions(accountId, "2024-01-01", "2024-12-31");
    const payees = await realApi.getPayees();
    await realApi.shutdown();
    assert.deepEqual(
      saved
        .map((tx) => ({
          amount: tx.amount,
          date: tx.date,
          cleared: tx.cleared,
          payee: payees.find((payee) => payee.id === tx.payee)?.name,
        }))
        .sort((a, b) => a.amount - b.amount),
      [
        { amount: -435, date: "2024-12-02", cleared: true, payee: "Cafe" },
        { amount: -435, date: "2024-12-02", cleared: true, payee: "Cafe" },
        { amount: 16060, date: "2024-12-01", cleared: true, payee: "Top-Up" },
      ],
    );
  });

  it("returns the shapes the code relies on", async () => {
    await openBudget();
    try {
      const transactions = [
        { date: "2024-06-01", amount: -100, imported_id: "shape-1", payee_name: "Shop" },
      ];
      const first = await realApi.importTransactions(accountId, transactions, {
        reimportDeleted: false,
        payeeNameNormalization: "title-case",
      });
      assert.deepEqual(first.errors, []);
      assert.equal(first.added.length, 1);
      assert.equal(typeof first.added[0], "string");
      assert.deepEqual(await importTransactions(realApi, accountId, transactions), []);

      // getTransactions honours the date range, so deleteByImportedIds only sees its window.
      assert.deepEqual(await realApi.getTransactions(accountId, "2024-06-02", "2024-06-30"), []);
      const api = { ...realApi, deleteTransaction: mock.fn(realApi.deleteTransaction) };
      await deleteByImportedIds(api, accountId, ["shape-1"], "2024-06-02");
      assert.equal(api.deleteTransaction.mock.callCount(), 0);
      await deleteByImportedIds(api, accountId, ["shape-1"], "2024-06-01");
      assert.equal(api.deleteTransaction.mock.callCount(), 1);
      // deleteTransaction resolves before the delete is applied; deleteByImportedIds waits for it.
      assert.deepEqual(await realApi.getTransactions(accountId, "2024-06-01", "2024-06-01"), []);

      // A deleted transaction stays deleted unless reimportDeleted is set (the API's default is to
      // reimport it, hence the explicit option in importTransactions).
      assert.deepEqual(await importTransactions(realApi, accountId, transactions), []);
      assert.deepEqual(await realApi.getTransactions(accountId, "2024-06-01", "2024-06-01"), []);
      const reimported = await realApi.importTransactions(accountId, transactions, {
        reimportDeleted: true,
      });
      assert.equal(reimported.added.length, 1);
    } finally {
      await realApi.shutdown();
    }
  });

  it("has applied every delete when deleteByImportedIds returns, and they persist", async () => {
    const date = "2024-07-01";
    await openBudget();
    try {
      const transactions = [1, 2, 3].map((i) => ({
        date,
        amount: -100 * i,
        imported_id: `cancel-${i}`,
        payee_name: "Shop",
      }));
      assert.deepEqual(await importTransactions(realApi, accountId, transactions), []);
      await deleteByImportedIds(
        realApi,
        accountId,
        transactions.map((t) => t.imported_id),
        date,
      );
      assert.deepEqual(await realApi.getTransactions(accountId, date, date), []);
    } finally {
      await realApi.shutdown();
    }
    await openBudget();
    try {
      assert.deepEqual(await realApi.getTransactions(accountId, date, date), []);
    } finally {
      await realApi.shutdown();
    }
  });

  it("imports a late purchase without taking the entry of a payment still pending", async () => {
    await openBudget();
    try {
      // Imported once and then deleted: it stays deleted and takes no entry.
      await importTransactions(realApi, accountId, [
        { date: "2024-09-01", amount: -350, imported_id: "gone", payee_name: "CAFE" },
      ]);
      await deleteByImportedIds(realApi, accountId, ["gone"], "2024-09-01");

      // Entered by hand on the day of a payment that hasn't settled yet.
      await realApi.addTransactions(accountId, [
        { date: "2024-09-08", amount: -800, payee_name: "McDonald's" },
        { date: "2024-09-02", amount: -350, payee_name: "Coffee" },
      ]);
      // A purchase settled 7 days before the payment, and the coffee, settled a day late.
      const incoming = [
        { date: "2024-09-01", amount: -800, imported_id: "ola", payee_name: "OLA" },
        { date: "2024-09-03", amount: -350, imported_id: "coffee", payee_name: "CAFE" },
        { date: "2024-09-01", amount: -350, imported_id: "gone", payee_name: "CAFE" },
      ];
      const transactions = await matchByClosestDate(realApi, accountId, incoming, [
        { date: "2024-09-08", amount: -800 },
      ]);
      assert.deepEqual(await importTransactions(realApi, accountId, transactions), []);

      const rows = await realApi.getTransactions(accountId, "2024-09-01", "2024-09-08");
      const summary = rows
        .map((t) => [t.date, t.amount, t.imported_id ?? null])
        .sort((a, b) => (a[0] < b[0] ? -1 : 1));
      assert.deepEqual(summary, [
        ["2024-09-01", -800, "ola"],
        ["2024-09-02", -350, "coffee"],
        ["2024-09-08", -800, null],
      ]);
    } finally {
      await realApi.shutdown();
    }
  });

  it("leaves an imported transaction alone once it is split", async () => {
    await openBudget();
    try {
      const [food, drinks] = (await realApi.getCategories()).filter((c) => !c.is_income);
      const payee = await realApi.createPayee({ name: "Bakery" });
      // A rule giving the payee a category: Actual applies it to the incoming transaction and
      // then sees a change against the split parent, whose category is always null.
      await realApi.createRule({
        stage: null,
        conditionsOp: "and",
        conditions: [{ op: "is", field: "payee", value: payee }],
        actions: [{ op: "set", field: "category", value: food.id }],
      });
      const bought = {
        date: "2024-10-01",
        amount: -1000,
        imported_id: "split-1",
        payee_name: "Bakery",
        cleared: true,
      };
      const pending = { ...bought, amount: -500, imported_id: "split-2", cleared: false };
      // As imported, then split by hand.
      await realApi.addTransactions(
        accountId,
        [bought, pending].map(({ payee_name, ...t }) => ({
          ...t,
          payee,
          imported_payee: payee_name,
          subtransactions: [
            { amount: t.amount / 2, category: food.id },
            { amount: t.amount / 2, category: drinks.id },
          ],
        })),
      );

      const api = { ...realApi, importTransactions: mock.fn(realApi.importTransactions) };
      const importedNow = async (transactions) => {
        assert.deepEqual(await importTransactions(api, accountId, transactions), []);
        return api.importTransactions.mock.calls.at(-1).result;
      };
      // Already imported and unchanged: no write.
      assert.deepEqual((await importedNow([bought, pending])).updated, []);
      // The pending one confirmed: still marked cleared, with its two parts, once.
      const confirmed = { ...pending, cleared: true };
      assert.equal((await importedNow([bought, confirmed])).updated.length, 3);
      assert.deepEqual((await importedNow([bought, confirmed])).updated, []);

      const rows = await realApi.getTransactions(accountId, "2024-10-01", "2024-10-01");
      assert.ok(rows.every((t) => t.cleared && t.is_parent && t.subtransactions.length === 2));
    } finally {
      await realApi.shutdown();
    }
  });

  it("lists what a dry run would add and update", async (t) => {
    await openBudget();
    const lines = [];
    t.mock.method(process.stdout, "write", (text) => lines.push(text) && true);
    try {
      // Entered by hand: no imported_id, so the import matches it by date and amount.
      await realApi.addTransactions(accountId, [
        { date: "2024-08-01", amount: -350, payee_name: "Lunch" },
      ]);
      const api = dryRunApi(realApi, new Map());
      const errors = await importTransactions(api, accountId, [
        { date: "2024-08-01", amount: -350, imported_id: "dry-1", payee_name: "CAFE" },
        { date: "2024-08-02", amount: 1250, imported_id: "dry-2", payee_name: "TOP UP" },
      ]);
      assert.deepEqual(errors, []);
    } finally {
      t.mock.restoreAll();
      await realApi.shutdown();
    }
    const output = lines.join("");
    assert.match(output, /Would import into \S+: 1 added, 1 updated/);
    assert.match(output, /\+ add 2024-08-02 12\.50 TOP UP\n/);
    assert.match(output, /~ update 2024-08-01 -3\.50 Lunch \(matched 2024-08-01 -3\.50 Cafe\)\n/);
  });
});
