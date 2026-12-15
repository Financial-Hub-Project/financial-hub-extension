import assert from 'node:assert/strict';
import { test } from 'bun:test';
import '../src/brokers/myinvestor/lists.js';

// Data integrity: a long history read in pieces must keep every order exactly once. A gap between
// windows, a duplicate at a boundary or a half-read list would reach the portfolio silently.
const { dateWindows, readWindows, readPages, checkComplete } = globalThis.fhLists;
const shift = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const span = (from, to) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

test('a long range is read in consecutive one-year windows and each order is kept once', async () => {
  const windows = dateWindows('2020-03-15', '2026-11-07');
  assert.equal(windows[0][0], '2020-03-15');
  assert.equal(windows.at(-1)[1], '2026-11-07');
  for (const [index, [start, end]] of windows.entries()) {
    assert.ok(start <= end && span(start, end) <= 364, `window ${start}..${end} is longer than a year`);
    if (index) assert.equal(start, shift(windows[index - 1][1], 1), `gap or overlap before ${start}`);
  }
  assert.deepEqual(dateWindows('2026-08-10', '2026-11-07'), [['2026-08-10', '2026-11-07']]);

  // An invented account: one order every 30 days; the API also returns the month before each
  // window (as if it filtered by another date), so every boundary repeats an order.
  const orders = Array.from({ length: 30 }, (_, month) => ({
    reference: `R-${month}`,
    date: shift('2024-01-10', month * 30),
  }));
  const read = async (start, end) => orders.filter((order) => order.date >= shift(start, -31) && order.date <= end);
  const kept = await readWindows({ from: '2024-01-01', to: '2026-05-01', key: (order) => order.reference, read });
  assert.deepEqual(
    kept.map((order) => order.reference).sort(),
    orders.filter((order) => order.date <= '2026-05-01').map((order) => order.reference).sort(),
  );
});

test('pages are followed only when the response confirms them, otherwise the read fails', async () => {
  const pages = [['a', 'b'], ['c', 'd'], ['e']];
  const paged = (confirms) => async (page) => {
    const index = page && confirms ? page.value : 0;
    return { payload: { data: pages[index], pagination: { page: index, totalPages: pages.length } } };
  };
  assert.deepEqual(await readPages(async () => ({ payload: { data: ['a', 'b'] } })), ['a', 'b']);
  assert.deepEqual(await readPages(async () => ({ payload: { data: [] } })), []);
  assert.deepEqual(await readPages(paged(true)), ['a', 'b', 'c', 'd', 'e']);
  await assert.rejects(readPages(paged(false)), /no devolvió la página 1/);
  await assert.rejects(readPages(async () => ({ payload: { data: ['a'], hasNext: true } })), /hasNext/);
  await assert.rejects(readPages(async () => ({ payload: { data: { content: [] } } })), /content/);
  assert.throws(() => checkComplete({ payload: { data: { flowList: [{}], totalElements: 2 } } }, 1), /totalElements/);
  assert.doesNotThrow(() => checkComplete({ payload: { data: { flowList: [{}] } } }, 1));
});

test('an empty answer is never taken for an empty list', async () => {
  for (const body of [null, {}, { payload: null }, { payload: {} }, { payload: { data: null } }, { payload: { data: [null] } }])
    await assert.rejects(readPages(async () => body), /MyInvestor devolvió/, JSON.stringify(body));
  // Field names reach public reports; a key that could be an id does not.
  await assert.rejects(readPages(async () => ({ payload: { data: { 12345678: [], content: [] } } })), /forma \(content\)/);
});

test('contradictory paging fails the read instead of returning part of a list', async () => {
  const single = (data, pagination) => readPages(async () => ({ payload: { data, pagination } }));
  await assert.rejects(single(['a'], { hasNext: false, totalElements: 2 }), /se contradice/);
  await assert.rejects(single(['a'], { last: true, page: 0, totalPages: 3 }), /se contradice/);
  await assert.rejects(single(['a', 'b'], { totalElements: 1 }), /se contradice/);
  await assert.rejects(single(['a'], { page: 4, totalPages: 1 }), /se contradice/);
  await assert.rejects(single(['a'], { totalPages: 3 }), /más páginas/);
  await assert.rejects(single(['a'], { totalElements: '2' }), /más páginas/);
  await assert.rejects(
    readPages(async () => ({ totalElements: 1, payload: { data: ['a'], totalElements: 2 } })),
    /se contradice/,
  );
  assert.throws(() => checkComplete({ payload: { data: { flowList: [{}], totalPages: 2 } } }, 1), /totalPages/);

  const sequence = (...pages) => {
    let at = 0;
    return readPages(async () => {
      const [data, pagination] = pages[at++];
      return { payload: { data, pagination } };
    });
  };
  // The total moved, an item came twice (so another is missing), a page came empty, the end was never stated.
  await assert.rejects(sequence([['a'], { page: 0, totalElements: 2 }], [['b'], { page: 1, totalElements: 3 }]), /se contradice/);
  await assert.rejects(sequence([['a', 'b'], { page: 0, totalPages: 2 }], [['b', 'c'], { page: 1, totalPages: 2 }]), /repitió/);
  await assert.rejects(sequence([['a'], { page: 0, hasNext: true }], [[], { page: 1, hasNext: true }]), /vacía/);
  await assert.rejects(sequence([['a', 'a'], { totalElements: 2 }]), /repitió/);
  await assert.rejects(sequence([['a'], { page: 0, totalElements: 3 }], [['b', 'b'], { page: 1, totalElements: 3 }]), /repitió/);
  await assert.rejects(sequence([['a'], { page: 0, hasNext: true }], [['b'], { page: 1 }]), /más páginas/);
  assert.deepEqual(
    await sequence([['a'], { page: 1, totalPages: 2, totalElements: 2 }], [['b'], { page: 2, last: true }]),
    ['a', 'b'],
  );
});

test('a paging number that is not a count fails the read', async () => {
  for (const key of ['page', 'totalPages', 'totalElements'])
    for (const value of [true, [2], -1, 1.5, NaN, Infinity, '-1', '1.5', 'x', '', '9007199254740993'])
      await assert.rejects(
        readPages(async () => ({ payload: { data: ['a'], pagination: { [key]: value } } })),
        new RegExp(`número de paginación no válido \\(${key}\\)`),
        `${key}=${value}`,
      );
  await assert.rejects(readPages(async () => ({ payload: { data: ['a'], totalPages: 0 } })), /se contradice/);
  assert.deepEqual(await readPages(async () => ({ payload: { data: ['a'], totalPages: '1', totalElements: null } })), ['a']);
});

test('an order seen in several windows keeps its completed version and never hides a conflict', async () => {
  const merge = (...versions) => {
    let at = 0;
    return readWindows({
      from: '2025-01-01',
      to: `2025-01-0${versions.length}`,
      days: 1,
      key: (order) => order.reference,
      same: ['isin', 'operationType'],
      exact: ['shares'],
      read: async () => [versions[at++]],
    });
  };
  const order = { reference: 'R-1', isin: 'LU0000000001', operationType: 'BUY', status: 'COMPLETE', shares: 10 };
  const pending = { ...order, status: 'PENDING', shares: 9 };
  assert.deepEqual(await merge(pending, order), [order]);
  assert.deepEqual(await merge(order, pending), [order]);
  assert.deepEqual(await merge(order, { ...order }), [order]);
  for (const other of [
    { ...order, shares: 11 },
    { ...order, isin: 'LU0000000002' },
    { ...pending, isin: 'LU0000000002' },
    { ...order, status: 'CANCEL' },
  ]) {
    await assert.rejects(merge(order, other), /misma referencia/);
    await assert.rejects(merge(other, order), /misma referencia/);
  }
  await assert.rejects(merge(order, { ...order, reference: '' }), /sin referencia/);

  // The outcome does not depend on the order in which the versions are read.
  const orderings = ([a, b, c]) => [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]];
  const cancelled = { ...pending, status: 'CANCEL' };
  const blank = { ...pending, isin: undefined };
  for (const versions of orderings([cancelled, pending, order])) await assert.rejects(merge(...versions), /misma referencia/);
  for (const versions of orderings([{ ...pending, isin: 'LU0000000002' }, blank, pending]))
    await assert.rejects(merge(...versions), /misma referencia/);
  for (const versions of orderings([blank, pending, order])) assert.deepEqual(await merge(...versions), [order]);
  for (const versions of orderings([blank, pending, cancelled])) assert.deepEqual(await merge(...versions), [cancelled]);
});
