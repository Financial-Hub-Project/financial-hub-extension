import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { applied, begin, cancelled, previewed, progressed, saved, settle } from '../src/run.js';

// Security and integrity: session storage may only ever hold a validated bundle, and only the
// result of the read in progress, from its own tab, may be delivered or kept.
const valid = JSON.stringify({
  format: 'financial-hub/myinvestor-api',
  version: 1,
  capturedAt: '2026-11-07T10:00:00.000Z',
  range: { from: '2019-05-02', to: '2026-11-07' },
  fundOrders: [],
  stockOrders: [],
  cash: [],
});
const leaking = JSON.stringify({ ...JSON.parse(valid), cash: [{ currency: 'EUR', flows: [], token: 'x' }] });

test('a read result is kept only for its own run and only as a validated bundle', () => {
  const request = { id: 'run-1', broker: 'myinvestor', tabId: 7, purpose: 'download', mode: 'new', range: {} };
  const { run } = begin(null, request, 1);
  assert.equal(begin(run, { ...request, id: 'run-2' }, 2).busy, true);
  assert.equal(settle(run, { runId: 'run-0', ok: true, bundle: valid }, 7, 3), null);
  assert.equal(settle(run, { runId: 'run-1', ok: true, bundle: valid }, 8, 3), null);

  const rejected = settle(run, { runId: 'run-1', ok: true, bundle: leaking }, 7, 3);
  assert.equal(rejected.run.status, 'failed');
  assert.match(rejected.run.error, /token is a forbidden key/);
  assert.equal('bundle' in rejected.run, false);
  assert.equal(rejected.deliver, undefined);

  const ready = settle(run, { runId: 'run-1', ok: true, bundle: valid }, 7, 3).run;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.bundle, valid);
  assert.equal(saved(ready, 'run-0', 4), null);
  assert.equal('bundle' in saved(ready, 'run-1', 4), false);
  assert.equal(begin(ready, { ...request, id: 'run-2' }, 5).run.status, 'running');

  const sync = settle(begin(null, { ...request, purpose: 'sync' }, 1).run, { runId: 'run-1', ok: true, bundle: valid }, 7, 3);
  assert.equal(sync.deliver, valid);
  assert.equal('bundle' in sync.run, false);
});

// The user must open the MyInvestor app to approve a signature, which MyInvestor itself does not
// announce: the read says when it waits for one, and stops saying it on the next step or result.
test('a read waits for a signature from the adapter asking for it until the next line or result', () => {
  const request = { id: 'run-1', broker: 'myinvestor', tabId: 7, purpose: 'sync', mode: 'new', range: {} };
  const { run } = begin(null, request, 1);
  assert.equal(run.awaitingSignature, false);
  const asking = progressed(run, { runId: 'run-1', line: 'Aprueba la firma.', signature: true }, 7, 2);
  assert.equal(asking.awaitingSignature, true);
  assert.equal(progressed(run, { runId: 'run-1', line: 'x', signature: true }, 8, 2), null);
  assert.equal(progressed(asking, { runId: 'run-1', line: '12 movimientos leídos.' }, 7, 3).awaitingSignature, false);
  assert.equal(settle(asking, { runId: 'run-1', ok: true, bundle: valid }, 7, 3).run.awaitingSignature, false);
  assert.equal(settle(asking, { runId: 'run-1', ok: false, error: 'No se aprobó la firma a tiempo.' }, 7, 3).run.awaitingSignature, false);
});

test('v2 transitions support preview -> applied, cancel, and in-place granular progress updates', () => {
  const request = { id: 'run-1', broker: 'myinvestor', tabId: 7, purpose: 'sync', mode: 'update', range: { from: '2026-10-01', to: '2026-11-07' } };
  const { run } = begin(null, request, 1);
  const p1 = progressed(run, { runId: 'run-1', line: 'Órdenes de fondos (1/10)…', phase: 'funds:0', current: 1, total: 10 }, 7, 2);
  const p2 = progressed(p1, { runId: 'run-1', line: 'Órdenes de fondos (5/10)…', phase: 'funds:0', current: 5, total: 10, replace: true }, 7, 3);
  assert.deepEqual(p2.lines, ['Órdenes de fondos (5/10)…']);
  assert.equal(p2.progress.current, 5);
  assert.equal(p2.progress.total, 10);

  const prev = previewed(p2, { sessionId: 's-1', receiptId: 'r-1', compilationHash: 'h-1', counts: { new: 2, existing: 3 } }, 4);
  assert.equal(prev.status, 'preview');
  const done = applied(prev, { portfolioUrl: '/carteras/p-1' }, 5);
  assert.equal(done.status, 'applied');
  assert.equal(done.portfolioUrl, '/carteras/p-1');

  const aborted = cancelled(p2, 6);
  assert.equal(aborted.status, 'cancelled');
  assert.equal(aborted.awaitingSignature, false);
});
