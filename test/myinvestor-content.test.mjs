import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'bun:test';

// The whole adapter against an invented API: what it must refuse to deliver, and what it never sends.
const adapter = new vm.Script(
  ['lists.js', 'content.js']
    .map((file) => readFileSync(new URL(`../src/brokers/myinvestor/${file}`, import.meta.url), 'utf8'))
    .join('\n'),
);

const FUND = { reference: 'REF-1', isin: 'LU0000000001', fundName: 'EXAMPLE FUND', operationType: 'INVESTMENT_FUNDS_SUBSCRIPTION', status: 'COMPLETE', shares: 1, market: 'FEX', currency: 'EUR' };
const account = {
  securities: [{ accountId: 'SEC-ID-1' }],
  cash: [{ accountUuid: 'CASH-ID-1', currency: 'EUR' }],
  funds: [FUND],
  fundDetail: { relatedOperations: [{ operationNumber: '1', executionDate: '2026-09-04', executedShares: 1, netAmountFundCurrency: 10, netAmountEUR: 10 }] },
  stocks: [{ id: 'ST-1', status: 'COMPLETE', operation: 'COMPRA RV CONTADO', marketId: 'NYS' }],
  stockDetail: { instrumentIsin: 'US0000000001' },
  flows: { flowList: [{ amount: 1, accountNumber: 'SECRET-ACCOUNT' }] },
};

/** Runs one read; returns the `collected` message and the paths requested. */
async function collect(changes = {}, respond = null) {
  const api = { ...account, ...changes };
  const paths = [];
  const answer = (path) => {
    if (path.includes('self-basic')) return api.securities;
    if (path.includes('cash-accounts/self')) return api.cash;
    if (path.includes('/flows')) return api.flows;
    if (path.includes('/stock-orders/')) return api.stockDetail;
    if (path.includes('/stock-orders?')) return api.stocks;
    return path.includes('/orders/') ? api.fundDetail : api.funds;
  };
  let listener;
  const message = await new Promise((resolve) => {
    adapter.runInNewContext({
      console,
      AbortSignal: { timeout: () => AbortSignal.timeout(respond ? 5 : 10_000) },
      setTimeout,
      localStorage: { getItem: () => 'synthetic' },
      document: { documentElement: { dataset: {} } },
      fetch: async (url, { signal }) => {
        paths.push(new URL(url).pathname);
        if (respond && url.includes('/orders/')) return respond(signal);
        return { status: 200, json: async () => ({ payload: { data: answer(url) } }) };
      },
      chrome: {
        runtime: {
          onMessage: { addListener: (added) => (listener = added) },
          sendMessage: async (sent) => void (sent.type === 'collected' && resolve(sent)),
        },
      },
    });
    listener({ type: 'collect', runId: 'r', from: '2026-09-01', to: '2026-09-30' }, null, () => {});
  });
  return { ...message, paths };
}

test('one account is delivered in version 1 without any account id', async () => {
  const usd = { accountUuid: 'CASH-ID-2', currency: 'USD' };
  const result = await collect({ cash: [...account.cash, usd] });
  assert.equal(result.ok, true, result.error);
  const bundle = JSON.parse(result.bundle);
  assert.equal(bundle.version, 1);
  assert.deepEqual(bundle.cash.map((item) => item.currency), ['EUR', 'USD']);
  assert.equal(bundle.fundOrders.length, 1);
  assert.doesNotMatch(result.bundle, /SEC-ID|CASH-ID|SECRET-ACCOUNT/);
});

test('accounts the format cannot tell apart stop the read before any movement is asked for', async () => {
  for (const changes of [
    { securities: [{ accountId: 'SEC-ID-1' }, { accountId: 'SEC-ID-2' }] },
    { cash: [{ accountUuid: 'CASH-ID-1', currency: 'EUR' }, { accountUuid: 'CASH-ID-2', currency: 'EUR' }] },
    { cash: [{ accountUuid: 'CASH-ID-1', currency: 'EUR' }, { accountUuid: 'CASH-ID-1', currency: 'USD' }] },
  ]) {
    const result = await collect(changes);
    assert.equal(result.ok, false);
    assert.match(result.error, /varias cuentas/);
    assert.doesNotMatch(result.error, /-ID-/);
    assert.equal(result.paths.length, 2);
  }
});

test('a missing piece of the answer fails the read instead of shrinking the bundle', async () => {
  for (const changes of [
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

test('a request that never ends stops the read with a message, before or after its headers', async () => {
  const hang = (signal) =>
    new Promise((_, reject) => {
      if (!signal) return reject(new Error('the request has no time limit'));
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  for (const respond of [hang, async (signal) => ({ status: 200, json: () => hang(signal) })]) {
    const result = await collect({}, respond);
    assert.equal(result.ok, false);
    assert.match(result.error, /^MyInvestor no respondió a tiempo en .*\/\{id\}\/orders\//);
    assert.doesNotMatch(result.error, /SEC-ID/);
  }
});
