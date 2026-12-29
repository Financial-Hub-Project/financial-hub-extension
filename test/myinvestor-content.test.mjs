import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'bun:test';
import { validateBundle } from '../src/validate.js';
import { answer as cashAnswer, spread } from './cash-api.mjs';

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
    if (path.includes('/flows')) {
      if (!api.flows?.flowList?.every(Boolean)) return { status: 200, data: api.flows };
      const { dateFrom, dateTo } = Object.fromEntries(new URL(path).searchParams);
      const flowList = api.flows.flowList.filter(({ operationDate }) => operationDate.slice(0, 10) >= dateFrom && operationDate.slice(0, 10) <= dateTo);
      return { status: 200, data: flowList.length ? { ...api.flows, flowList } : { flowList, startBalance: 0, endBalance: 0 } };
    }
    if (path.includes('/stock-orders/')) return { status: 200, data: api.stockDetail };
    if (path.includes('/stock-orders?')) return { status: 200, data: api.stocks };
    return { status: 200, data: path.includes('/orders/') ? api.fundDetail : api.funds };
  };
  let listener;
  let tell;
  const cancel = () => tell();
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
      fetch: async (url, { signal, headers }) => {
        paths.push(new URL(url).pathname);
        urls.push(url);
        if (respond) {
          const custom = await respond(url, signal, () => timeoutControllers.at(-1)?.abort(new Error('TimeoutError')), headers, cancel);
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
    tell = () => listener({ type: 'collect-cancel', runId: 'r' }, null, () => {});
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
  assert.deepEqual(askedFrom(full, '/flows'), ['2024-01-01', '2026-07-03']);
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

/** A phone that signs, and a cash API that asks for it before `free`: `accepts(id, path)` says whether
 * a signature serves a request, and `states` what each signature becomes. */
function signedCash(movements, { free = '2026-07-03', accepts = () => true, refusal = null, states = [], onAsk = () => {} } = {}) {
  const json = (status, data) => ({ status, json: async () => ({ payload: { data } }) });
  const seen = { sent: 0, headers: [] };
  let asked = 0;
  const respond = (url, _signal, _timeout, headers, cancel) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.includes('/signature/')) {
      if (searchParams.has('method')) {
        seen.sent += 1;
        return json(200, {});
      }
      const state = states[seen.sent - 1] ?? 'COMPLETE';
      if (state === 'STOP') cancel();
      return json(200, { status: state });
    }
    if (!pathname.endsWith('/flows')) return undefined;
    const from = searchParams.get('dateFrom');
    const signature = headers['x-signature-id'] ?? null;
    seen.headers.push(signature);
    onAsk(seen.headers.length, cancel);
    if (from < free) {
      if (!signature) return json(202, { signatureRequestId: `SIG-${(asked += 1)}` });
      if (!accepts(signature, from)) return refusal ? json(refusal, null) : json(202, { signatureRequestId: `SIG-${(asked += 1)}` });
    }
    return json(200, cashAnswer(movements, from, searchParams.get('dateTo')));
  };
  return { respond, seen };
}
const LONG = { from: '2018-01-01', to: '2026-09-30', dataset: { fhDevice: 'x' } };

test('one approval serves every range of a long account, and the recent one goes without it', async () => {
  const { respond, seen } = signedCash(spread('2024-01-10', 500, 3));
  const result = await collect({}, { ...LONG, respond });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(validateBundle(result.bundle), []);
  const [cash] = JSON.parse(result.bundle).accounts[0].cash;
  assert.equal(cash.flows.length, 500);
  assert.deepEqual([cash.startBalance, cash.endBalance], [100, 650]);
  assert.equal(seen.sent, 1);
  assert.deepEqual(seen.headers, [null, 'SIG-1', 'SIG-1', 'SIG-1', null]);
  assert.ok(result.lines.includes('500 movimientos de efectivo leídos (4 peticiones, 1 firmas).'), result.lines.join('\n'));
});

test('a signature that does not serve the next range stops the read and points to the files', async () => {
  for (const refusal of [null, 400, 401, 403]) {
    const { respond, seen } = signedCash(spread('2024-01-10', 500, 3), { refusal, accepts: (_id, from) => from === LONG.from });
    const result = await collect({}, { ...LONG, respond });
    assert.equal(result.ok, false, String(refusal));
    assert.match(result.error, /otra firma.*Excel de Inversis/);
    assert.ok(result.error.length <= 300);
    assert.equal(result.bundle, undefined);
    assert.equal(seen.sent, 1);
  }
});

test('a rejected signature in the second account, or a cancellation half way, delivers nothing', async () => {
  const movements = spread('2024-01-10', 500, 3);
  const cash = [...account.cash, { accountUuid: 'CASH-ID-2', currency: 'USD', type: 'STANDARD' }];
  const rejected = await collect({ cash }, { ...LONG, ...signedCash(movements, { states: ['COMPLETE', 'REJECTED'] }) });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /se rechazó/);

  for (const options of [{ states: ['STOP'] }, { onAsk: (count, cancel) => count === 3 && cancel() }]) {
    const { respond } = signedCash(movements, options);
    const result = await collect({}, { ...LONG, respond });
    assert.deepEqual([result.ok, result.cancelled, result.bundle], [false, true, undefined]);
  }
});
