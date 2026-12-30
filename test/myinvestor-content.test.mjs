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
async function collect(changes = {}, { respond = null, from = '2026-09-01', to = '2026-09-30', dataset = {}, abortTimeouts = false, history = null } = {}) {
  const api = { ...account, ...changes };
  const paths = [];
  const urls = [];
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
        urls.push(url);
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
    listener({ type: 'collect', runId: 'r', from, to, history }, null, () => {});
  });
  return { ...message, paths, urls };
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

// The error of a failed read goes into a report the user pastes in a public issue. An id is hidden
// for where it is in the path: it can be short, only letters, or one of the API's own words.
test('an error never names an account or an order, whatever its id looks like', async () => {
  const at = '/cperf-server/api';
  for (const id of ['A1', '42', 'JOSEGARCIA', 'api', 'signature', 'orders', 'self-basic', 'v2'])
    for (const [failing, shown] of [
      [`/v3/securities-accounts/${id}/orders?`, `${at}/v3/securities-accounts/{id}/orders`],
      [`/v2/securities-accounts/${id}/orders/${id}`, `${at}/v2/securities-accounts/{id}/orders/{id}`],
      [`/broker/v2/stock-orders/${id}`, '/broker/v2/stock-orders/{id}'],
      ['/broker/v2/stock-orders?', '/broker/v2/stock-orders'],
    ]) {
      // Answered by the exact path: the shared fake looks for words an id may have here.
      const answers = {
        [`${at}/v2/securities-accounts/self-basic`]: [{ accountId: id, type: 'STANDARD' }],
        [`${at}/v2/cash-accounts/self`]: account.cash,
        [`${at}/v3/securities-accounts/${id}/orders`]: [{ ...FUND, reference: id }],
        [`${at}/v2/securities-accounts/${id}/orders/${id}`]: account.fundDetail,
        '/broker/v2/stock-orders': [{ ...account.stocks[0], id }],
      };
      const respond = async (url) => {
        const { pathname } = new URL(url);
        return url.includes(failing)
          ? { status: 403, json: async () => ({}) }
          : { status: 200, json: async () => ({ payload: { data: answers[pathname] } }) };
      };
      const result = await collect({}, { respond });
      assert.equal(result.error, `MyInvestor respondió 403 en ${shown}`);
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

test('a kind of order never imported is looked for in its whole history before trusting the range', async () => {
  const history = { from: '2024-01-01', families: ['stocks'] };
  const range = { from: '2026-09-01', to: '2026-09-30', history };
  /** Answers the stock order list of any window before the range with `old`. */
  const withOld = (old) => (url) => {
    const query = new URL(url).searchParams;
    if (!url.includes('/stock-orders?') || query.get('dateFrom') >= range.from) return undefined;
    return { status: 200, json: async () => ({ payload: { data: query.get('dateFrom') === history.from ? old : [] } }) };
  };
  const askedFrom = (result, path) => result.urls.filter((url) => url.includes(path)).map((url) => new URL(url).searchParams.get('dateFrom')).sort();

  // Nothing completed before the range: it stays as it is, without a signature.
  for (const old of [[], [{ id: 'ST-0', status: 'CANCELLED', operation: 'X', marketId: 'NYS' }]]) {
    const result = await collect({}, { ...range, respond: withOld(old) });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(JSON.parse(result.bundle).range, { from: '2026-09-01', to: '2026-09-30' });
    assert.equal(askedFrom(result, '/stock-orders?')[0], '2024-01-01');
    assert.deepEqual(askedFrom(result, '/flows'), ['2026-09-01']);
    assert.deepEqual(askedFrom(result, 'SEC-ID-1/orders?'), ['2026-09-01']); // imported before: not searched
  }

  // One completed: everything is read from the start, cash included, and the user is told why.
  const old = [{ id: 'ST-0', status: 'COMPLETE', operation: 'COMPRA RV CONTADO', marketId: 'NYS' }];
  const full = await collect({}, { ...range, respond: withOld(old), dataset: { fhDevice: 'x' } });
  assert.equal(full.ok, true, full.error);
  assert.equal(JSON.parse(full.bundle).range.from, '2024-01-01');
  assert.deepEqual(askedFrom(full, '/flows'), ['2024-01-01']);
  assert.ok(full.lines.some((line) => /acciones/.test(line) && /firma/.test(line)));
  assert.ok(JSON.parse(full.bundle).accounts[0].stockOrders.some((order) => order.id === 'ST-0'));

  // It needs the signature, so without the device it fails instead of reading less.
  const blocked = await collect({}, { ...range, respond: withOld(old) });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /dispositivo/);
});

test('looking for older orders stops on an answer it cannot trust, never concluding there are none', async () => {
  const history = { from: '2024-01-01', families: ['stocks'] };
  const options = { from: '2026-09-01', to: '2026-09-30', history, dataset: { fhDevice: 'x' } };
  const order = { id: 'ST-0', status: 'COMPLETE', operation: 'COMPRA RV CONTADO', marketId: 'NYS' };
  const isOldStocks = (url) => url.includes('/stock-orders?') && new URL(url).searchParams.get('dateFrom') === history.from;
  const json = (body) => ({ status: 200, json: async () => body });

  for (const status of [undefined, null, '', 7]) {
    const result = await collect({}, { ...options, respond: (url) => (isOldStocks(url) ? json({ payload: { data: [{ ...order, status }] } }) : undefined) });
    assert.equal(result.ok, false, String(status));
    assert.match(result.error, /orden sin estado/);
  }

  for (const failure of [{ success: false }, { ok: false }, { error: 'x-1' }, { error: { code: 1 } }, { errors: ['x-1'] }, { status: 'ERROR' }, { result: 'KO' }]) {
    for (const body of [{ ...failure, payload: { data: [] } }, { payload: { ...failure, data: [] } }]) {
      const result = await collect({}, { ...options, respond: (url) => (isOldStocks(url) ? json(body) : undefined) });
      assert.equal(result.ok, false, JSON.stringify(body));
      assert.match(result.error, /indicó un fallo/);
      assert.doesNotMatch(result.error, /x-1/); // names only: the message reaches public reports
    }
  }
  // Fields that say nothing went wrong are not a failure.
  const fine = { success: true, error: null, errors: [], status: 'OK', payload: { data: [] } };
  const quiet = await collect({}, { ...options, respond: (url) => (isOldStocks(url) ? json(fine) : undefined) });
  assert.equal(quiet.ok, true, quiet.error);

  // Seen while looking, gone (or no longer completed) in the read itself.
  for (const later of [[], [{ ...order, status: 'PENDING' }]]) {
    let asked = 0;
    const result = await collect({}, {
      ...options,
      respond: (url) => (isOldStocks(url) ? json({ payload: { data: (asked += 1) === 1 ? [order] : later } }) : undefined),
    });
    assert.equal(asked, 2);
    assert.equal(result.ok, false, JSON.stringify(later));
    assert.match(result.error, /dejó de devolver una orden/);
  }
});
