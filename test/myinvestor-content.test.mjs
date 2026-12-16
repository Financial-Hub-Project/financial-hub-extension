import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'bun:test';
import { validateBundle } from '../src/validate.js';

// The whole v2 adapter against an invented API: multi-account grouping, resilient optional probes,
// fail-fast device check, bounded retries, cancellation, and strict privacy (no raw account IDs).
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
  positionsStatus: 404,
  positions: null,
  managedPortfoliosStatus: 404,
  managedPortfolios: null,
  pensionPlansStatus: 404,
  pensionPlans: null,
};

/** Runs one read; returns the `collected` message, progress events and requested paths. */
async function collect(changes = {}, { respond = null, from = '2026-09-01', to = '2026-09-30', dataset = {}, onListener = null } = {}) {
  const api = { ...account, ...changes };
  const paths = [];
  const progress = [];
  const answer = (path) => {
    if (path.includes('self-basic')) return { status: 200, data: api.securities };
    if (path.includes('cash-accounts/self')) return { status: 200, data: api.cash };
    if (path.includes('/positions')) return { status: api.positionsStatus, data: api.positions };
    if (path.includes('managed-portfolios/self')) return { status: api.managedPortfoliosStatus, data: api.managedPortfolios };
    if (path.includes('pension-plans/self')) return { status: api.pensionPlansStatus, data: api.pensionPlans };
    if (path.includes('/flows')) return { status: 200, data: api.flows };
    if (path.includes('/stock-orders/')) return { status: 200, data: api.stockDetail };
    if (path.includes('/stock-orders?')) return { status: 200, data: api.stocks };
    return { status: 200, data: path.includes('/orders/') ? api.fundDetail : api.funds };
  };
  let listener;
  const message = await new Promise((resolve) => {
    adapter.runInNewContext({
      console,
      crypto: globalThis.crypto,
      TextEncoder,
      AbortController,
      AbortSignal: { timeout: () => AbortSignal.timeout(respond ? 10 : 10_000) },
      setTimeout,
      clearTimeout,
      localStorage: { getItem: () => 'synthetic' },
      document: { documentElement: { dataset: { ...dataset } } },
      fetch: async (url, { signal }) => {
        paths.push(new URL(url).pathname);
        if (respond) {
          const custom = await respond(url, signal, listener);
          if (custom !== undefined) return custom;
        }
        const res = answer(url);
        return { status: res.status, json: async () => ({ payload: { data: res.data } }) };
      },
      chrome: {
        runtime: {
          onMessage: { addListener: (added) => (listener = added) },
          sendMessage: async (sent) => {
            if (sent.type === 'progress') progress.push(sent);
            if (sent.type === 'collected') resolve(sent);
          },
        },
      },
    });
    if (onListener) onListener(listener);
    listener({ type: 'collect', runId: 'r', from, to }, null, () => {});
  });
  return { ...message, paths, progress };
}

test('single account is delivered in valid v2 with opaque id, balances and zero raw account ids', async () => {
  const usd = { accountUuid: 'CASH-ID-2', currency: 'USD', type: 'STANDARD' };
  const result = await collect({ cash: [...account.cash, usd] });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(validateBundle(result.bundle), []);
  const bundle = JSON.parse(result.bundle);
  assert.equal(bundle.version, 2);
  assert.equal(bundle.accounts.length, 1);
  assert.match(bundle.accounts[0].id, /^acc_[0-9a-f]{12}$/);
  assert.equal(bundle.accounts[0].kind, 'main');
  assert.deepEqual(bundle.accounts[0].cash.map((item) => item.currency), ['EUR', 'USD']);
  assert.equal(bundle.accounts[0].cash[0].startBalance, 50);
  assert.equal(bundle.accounts[0].cash[0].endBalance, 51);
  assert.equal(bundle.accounts[0].fundOrders.length, 1);
  assert.doesNotMatch(result.bundle, /SEC-ID|CASH-ID|SECRET-ACCOUNT/);
  assert.ok(result.progress.some((p) => p.line === 'Leyendo cuentas…'));
  assert.ok(result.progress.some((p) => p.line.includes('Órdenes de fondos (1/1)')));
  assert.ok(result.progress.some((p) => p.line.includes('Movimientos de efectivo (cuenta 1/2)')));
});

test('multi-account setup (main + managed portfolio + savings + joint) groups cleanly without failing', async () => {
  const result = await collect({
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
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(validateBundle(result.bundle), []);
  const bundle = JSON.parse(result.bundle);
  assert.equal(bundle.accounts.length, 4);
  assert.deepEqual(
    bundle.accounts.map((item) => item.kind),
    ['main', 'managed_portfolio', 'savings', 'joint'],
  );
  assert.equal(bundle.probed.managedPortfolios, true);
  assert.doesNotMatch(result.bundle, /SEC-ID|CASH-ID|Cartera Indexada/);
});

test('probeOptional normalizes positions on 200 and gracefully records false on 403/404', async () => {
  const okRes = await collect({
    positionsStatus: 200,
    positions: [{ isin: 'LU0000000001', shares: 12.5, marketValue: 1500.25, currency: 'EUR', valuationDate: '2026-09-30', holderName: 'JOHN DOE' }],
  });
  assert.equal(okRes.ok, true, okRes.error);
  assert.deepEqual(validateBundle(okRes.bundle), []);
  const bundleOk = JSON.parse(okRes.bundle);
  assert.equal(bundleOk.probed.positions, true);
  assert.deepEqual(bundleOk.accounts[0].positions, [
    { isin: 'LU0000000001', shares: 12.5, marketValue: 1500.25, currency: 'EUR', asOf: '2026-09-30' },
  ]);
  assert.doesNotMatch(okRes.bundle, /JOHN DOE/);

  const forbiddenRes = await collect({ positionsStatus: 403, positions: { message: 'Forbidden' } });
  assert.equal(forbiddenRes.ok, true, forbiddenRes.error);
  const bundle403 = JSON.parse(forbiddenRes.bundle);
  assert.equal(bundle403.probed.positions, false);
  assert.equal(bundle403.accounts[0].positions, undefined);
});

test('range longer than 90 days fails fast before downloading orders when fhDevice is missing', async () => {
  const result = await collect({}, { from: '2026-01-01', to: '2026-09-30', dataset: {} });
  assert.equal(result.ok, false);
  assert.match(result.error, /dispositivo/);
  assert.equal(result.paths.length, 0);
});

test('collect-cancel aborts an in-flight read immediately', async () => {
  const result = await collect(
    {},
    {
      respond: (url, signal, listener) => {
        if (!url.includes('/orders/')) return undefined;
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
          setTimeout(() => listener({ type: 'collect-cancel', runId: 'r' }, null, () => {}), 1);
        });
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
});

test('collect-cancel aborts PSD2 signature polling immediately', async () => {
  const result = await collect(
    {},
    {
      from: '2026-01-01',
      to: '2026-09-30',
      dataset: { fhDevice: 'dev-synthetic' },
      respond: (url, _signal, listener) => {
        if (url.includes('/flows')) {
          return { status: 202, json: async () => ({ payload: { data: { signatureRequestId: 'sig-1' } } }) };
        }
        if (url.includes('/signature/sig-1?method=INAPP')) {
          setTimeout(() => listener({ type: 'collect-cancel', runId: 'r' }, null, () => {}), 5);
          return { status: 200, json: async () => ({ payload: { data: {} } }) };
        }
        return undefined;
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.ok(result.progress.some((p) => p.signature === true));
});

test('transient 503 error on GET is retried up to 2 times and succeeds', async () => {
  let detailCalls = 0;
  const result = await collect(
    {},
    {
      respond: (url) => {
        if (!url.includes('/orders/')) return undefined;
        detailCalls += 1;
        if (detailCalls === 1) return { status: 503, json: async () => ({}) };
        return undefined;
      },
    },
  );
  assert.equal(result.ok, true, result.error);
  assert.equal(detailCalls, 2);
});

test('duplicate account ids or missing mandatory pieces still fail the read', async () => {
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

test('a request that never ends stops the read with a message, before or after its headers', async () => {
  const hang = (_url, signal) =>
    new Promise((_, reject) => {
      if (!signal) return reject(new Error('the request has no time limit'));
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  for (const respond of [
    (url, signal) => (url.includes('/orders/') ? hang(url, signal) : undefined),
    (url, signal) => (url.includes('/orders/') ? { status: 200, json: () => hang(url, signal) } : undefined),
  ]) {
    const result = await collect({}, { respond });
    assert.equal(result.ok, false);
    assert.match(result.error, /^MyInvestor no respondió a tiempo en .*\/\{id\}\/orders\//);
    assert.doesNotMatch(result.error, /SEC-ID/);
  }
});
