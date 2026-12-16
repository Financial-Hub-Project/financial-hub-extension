import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'bun:test';
import { validateBundle } from '../src/validate.js';

// Critical adapter invariants against an invented API: opaque account IDs (zero raw IDs/aliases),
// fail-fast >90d device check, bounded GET retries with instant fake clock, mandatory-piece checks
// and timeout abort with redacted endpoint paths.
const adapter = new vm.Script(
  ['lists.js', 'content.js']
    .map((file) => readFileSync(new URL(`../src/brokers/myinvestor/${file}`, import.meta.url), 'utf8'))
    .join('\n'),
);

const FUND = {
  reference: 'REF-1',
  isin: 'LU0000000001',
  fundName: 'EXAMPLE FUND',
  operationType: 'INVESTMENT_FUNDS_SUBSCRIPTION',
  status: 'COMPLETE',
  shares: 1,
  market: 'FEX',
  currency: 'EUR',
};
const account = {
  securities: [{ accountId: 'SEC-ID-1', type: 'STANDARD' }],
  cash: [{ accountUuid: 'CASH-ID-1', currency: 'EUR', type: 'STANDARD' }],
  funds: [FUND],
  fundDetail: {
    relatedOperations: [{ operationNumber: '1', executionDate: '2026-09-04', executedShares: 1, netAmountFundCurrency: 10, netAmountEUR: 10 }],
  },
  stocks: [{ id: 'ST-1', status: 'COMPLETE', operation: 'COMPRA RV CONTADO', marketId: 'NYS' }],
  stockDetail: {
    instrumentIsin: 'US0000000001',
    instrumentName: 'EXAMPLE CORP',
    instrumentCurrency: 'USD',
    executionDate: '2026-09-05',
    finishDate: '2026-09-07',
    executedShares: 1,
    netAmountCurrency: 100,
    netAmountEUR: 92,
  },
  flows: {
    startBalance: 50,
    endBalance: 51,
    flowList: [
      {
        operationDate: '2026-09-10T00:00:00.000Z',
        valueDate: '2026-09-10T00:00:00.000Z',
        operationType: 'ABONO',
        concept: 'EXAMPLE',
        amount: 1,
        flowType: 'IN',
        currency: 'EUR',
        totalBalance: 51,
        operationRef: 'OP-1',
        accountNumber: 'SECRET-ACCOUNT',
      },
    ],
  },
};

/** Runs one read with an instant deterministic clock (zero real sleeps). */
async function collect(changes = {}, { respond = null, from = '2026-09-01', to = '2026-09-30', dataset = {}, abortTimeouts = false } = {}) {
  const api = { ...account, ...changes };
  const paths = [];
  const answer = (path) => {
    if (path.includes('self-basic')) return { status: 200, data: api.securities };
    if (path.includes('cash-accounts/self')) return { status: 200, data: api.cash };
    if (path.includes('/positions') || path.includes('managed-portfolios/self') || path.includes('pension-plans/self'))
      return { status: 404, data: null };
    if (path.includes('/flows')) return { status: 200, data: api.flows };
    if (path.includes('/stock-orders/')) return { status: 200, data: api.stockDetail };
    if (path.includes('/stock-orders?')) return { status: 200, data: api.stocks };
    return { status: 200, data: path.includes('/orders/') ? api.fundDetail : api.funds };
  };
  let listener;
  const timers = new Set();
  const fakeSetTimeout = (fn) => {
    const id = {};
    timers.add(id);
    queueMicrotask(() => {
      if (timers.delete(id)) fn();
    });
    return id;
  };
  const fakeClearTimeout = (id) => timers.delete(id);
  const timeoutControllers = [];
  const message = await new Promise((resolve) => {
    adapter.runInNewContext({
      console,
      crypto: globalThis.crypto,
      TextEncoder,
      AbortController,
      AbortSignal: {
        timeout: () => {
          const controller = new AbortController();
          if (abortTimeouts) timeoutControllers.push(controller);
          return controller.signal;
        },
      },
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      localStorage: { getItem: () => 'synthetic' },
      document: { documentElement: { dataset: { ...dataset } } },
      fetch: async (url, { signal }) => {
        paths.push(new URL(url).pathname);
        if (respond) {
          const custom = await respond(url, signal, () => timeoutControllers.at(-1)?.abort(new Error('TimeoutError')));
          if (custom !== undefined) return custom;
        }
        const res = answer(url);
        return { status: res.status, json: async () => ({ payload: { data: res.data } }) };
      },
      chrome: {
        runtime: {
          onMessage: { addListener: (added) => (listener = added) },
          sendMessage: async (sent) => {
            if (sent.type === 'collected') resolve(sent);
          },
        },
      },
    });
    listener({ type: 'collect', runId: 'r', from, to }, null, () => {});
  });
  return { ...message, paths };
}

test('single and multi-account reads deliver valid v2 with opaque ids, balances and zero raw account ids', async () => {
  const single = await collect({ cash: [...account.cash, { accountUuid: 'CASH-ID-2', currency: 'USD', type: 'STANDARD' }] });
  assert.equal(single.ok, true, single.error);
  assert.deepEqual(validateBundle(single.bundle), []);
  const b1 = JSON.parse(single.bundle);
  assert.equal(b1.version, 2);
  assert.match(b1.accounts[0].id, /^acc_[0-9a-f]{12}$/);
  assert.deepEqual(b1.accounts[0].cash.map((item) => item.currency), ['EUR', 'USD']);
  assert.equal(b1.accounts[0].cash[0].startBalance, 50);
  assert.equal(b1.accounts[0].cash[0].endBalance, 51);
  assert.doesNotMatch(single.bundle, /SEC-ID|CASH-ID|SECRET-ACCOUNT/);

  const multi = await collect({
    securities: [
      { accountId: 'SEC-ID-1', type: 'STANDARD' },
      { accountId: 'SEC-ID-2', isManaged: true, alias: 'Cartera Indexada' },
    ],
    cash: [
      { accountUuid: 'CASH-ID-1', currency: 'EUR', securitiesAccountId: 'SEC-ID-1' },
      { accountUuid: 'CASH-ID-2', currency: 'EUR', securitiesAccountId: 'SEC-ID-2', type: 'MANAGED' },
      { accountUuid: 'CASH-ID-3', currency: 'EUR', type: 'SAVINGS' },
      { accountUuid: 'CASH-ID-4', currency: 'EUR', numberOfHolders: 2 },
    ],
  });
  assert.equal(multi.ok, true, multi.error);
  assert.deepEqual(validateBundle(multi.bundle), []);
  assert.deepEqual(JSON.parse(multi.bundle).accounts.map((item) => item.kind), ['main', 'managed_portfolio', 'savings', 'joint']);
  assert.doesNotMatch(multi.bundle, /SEC-ID|CASH-ID|Cartera Indexada/);
});

test('range longer than 90 days fails fast before downloading orders when fhDevice is missing', async () => {
  const result = await collect({}, { from: '2026-01-01', to: '2026-09-30', dataset: {} });
  assert.equal(result.ok, false);
  assert.match(result.error, /dispositivo/);
  assert.equal(result.paths.length, 0);
});

test('transient 503 error on GET is retried up to 2 times and succeeds', async () => {
  let detailCalls = 0;
  const result = await collect(
    {},
    {
      respond: (url) => {
        if (!url.includes('/orders/')) return undefined;
        detailCalls += 1;
        return detailCalls === 1 ? { status: 503, json: async () => ({}) } : undefined;
      },
    },
  );
  assert.equal(result.ok, true, result.error);
  assert.equal(detailCalls, 2);
});

test('duplicate account ids or missing mandatory pieces fail the read', async () => {
  for (const changes of [
    { securities: [{ accountId: 'SEC-ID-1' }, { accountId: 'SEC-ID-1' }] },
    { cash: [{ accountUuid: 'CASH-ID-1', currency: 'EUR' }, { accountUuid: 'CASH-ID-1', currency: 'USD' }] },
    { securities: null },
    { securities: [], cash: [] },
    { securities: [{}] },
    { cash: null },
    { cash: [{ accountUuid: 'CASH-ID-1' }] },
    { funds: null },
    { stocks: null },
    { fundDetail: null },
    { fundDetail: { relatedOperations: null } },
    { fundDetail: { relatedOperations: [null] } },
    { fundDetail: [] },
    { stockDetail: null },
    { stockDetail: [] },
    { flows: null },
    { flows: {} },
    { flows: { flowList: [null] } },
  ]) {
    const result = await collect(changes);
    assert.equal(result.ok, false, JSON.stringify(changes));
    assert.match(result.error, /^MyInvestor /, JSON.stringify(changes));
  }
});

test('a request that never ends aborts with a redacted timeout message, before or after headers', async () => {
  const hang = (_url, signal, triggerTimeout) =>
    new Promise((_, reject) => {
      if (!signal) return reject(new Error('the request has no time limit'));
      signal.addEventListener('abort', () => reject(signal.reason));
      queueMicrotask(triggerTimeout);
    });
  for (const respond of [
    (url, signal, triggerTimeout) => (url.includes('/orders/') ? hang(url, signal, triggerTimeout) : undefined),
    (url, signal, triggerTimeout) => (url.includes('/orders/') ? { status: 200, json: () => hang(url, signal, triggerTimeout) } : undefined),
  ]) {
    const result = await collect({}, { respond, abortTimeouts: true });
    assert.equal(result.ok, false);
    assert.match(result.error, /^MyInvestor no respondió a tiempo en .*\/\{id\}\/orders\//);
    assert.doesNotMatch(result.error, /SEC-ID/);
  }
});
