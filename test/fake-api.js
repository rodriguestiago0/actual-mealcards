/**
 * Minimal in-memory stand-in for @actual-app/api, recording every call. Return shapes follow the
 * real API; test/actual-api.test.js checks the code against the real one.
 */
export function fakeApi({
  transactions = {},
  deleted = {},
  accounts = [],
  payees = [],
  balances = {},
  preferences = {},
} = {}) {
  const calls = [];
  const record =
    (name, result) =>
    async (...args) => {
      calls.push([name, ...args]);
      return typeof result === "function" ? result(...args) : result;
    };

  return {
    calls,
    init: record("init"),
    downloadBudget: record("downloadBudget"),
    sync: record("sync"),
    shutdown: record("shutdown"),
    getAccounts: record("getAccounts", () => accounts),
    getAccountBalance: record("getAccountBalance", (accountId) => balances[accountId] ?? 0),
    getPreferences: record("getPreferences", () => preferences),
    getPayees: record("getPayees", () => payees),
    // Like the real API, only returns transactions dated within [startDate, endDate].
    getTransactions: record("getTransactions", (accountId, startDate, endDate) =>
      (transactions[accountId] ?? []).filter((t) => t.date >= startDate && t.date <= endDate),
    ),
    // The real API returns the new transactions' ids, not the transactions.
    importTransactions: record("importTransactions", (accountId, txs) => ({
      errors: [],
      added: txs.map((_, i) => `${accountId}-added-${i}`),
      updated: [],
    })),
    // Only the queries matchByClosestDate and skipSplitParents make: transactions of an account
    // by imported_id, with the deleted ones when withDead() is called, or only split parents.
    q: () => {
      const query = {
        dead: false,
        where: {},
        withDead: () => Object.assign(query, { dead: true }),
        filter: (where) => Object.assign(query, { where: { ...query.where, ...where } }),
        select: () => query,
        options: () => query,
      };
      return query;
    },
    aqlQuery: record("aqlQuery", ({ dead, where }) => {
      const ids = new Set(where.imported_id.$oneof);
      const rows = [
        ...(transactions[where.account] ?? []),
        ...(dead ? (deleted[where.account] ?? []) : []),
      ];
      return {
        data: rows.filter(
          (t) => ids.has(t.imported_id) && (where.is_parent === undefined || !!t.is_parent),
        ),
      };
    }),
    updateTransaction: record("updateTransaction"),
    // Removes the transaction, so getTransactions no longer returns it.
    deleteTransaction: record("deleteTransaction", (id) => {
      for (const [accountId, txs] of Object.entries(transactions)) {
        transactions[accountId] = txs.filter((t) => t.id !== id);
      }
    }),
  };
}

export const callsTo = (api, name) => api.calls.filter(([call]) => call === name);
