import assert from 'node:assert/strict';
import { test } from 'bun:test';
import '../src/brokers/myinvestor/lists.js';
import { account, answer, spread } from './cash-api.mjs';

// MyInvestor cuts a long cash list without an error. A bundle that lacks movements must never leave
// as complete: the read brings every one, or it fails and points to the Inversis files.
const { readCash, readWindows } = globalThis.fhLists;
const FILES = /Excel de Inversis/;
const range = { from: '2018-01-01', to: '2026-11-07' };

async function read(movements, { api = {}, change = (data) => data, ...asked } = {}) {
  const calls = [];
  const told = [];
  const result = await readCash({
    ...range,
    ...asked,
    onMore: (said) => told.push(said),
    read: async (from, to) => {
      calls.push([from, to]);
      return { payload: { data: change(answer(movements, from, to, api), calls.length) } };
    },
  });
  return { ...result, calls, told };
}
const newestFirst = (movements) => [...movements].reverse();

test('every movement arrives once around the limit, whether or not the response says it was cut', async () => {
  for (const count of [0, 1, 208, 210, 286, 418, 419, 700])
    for (const flag of [(cut) => cut, () => undefined, () => false]) {
      const movements = spread('2024-01-10', count, 3);
      const { flows, startBalance, endBalance } = await read(movements, { api: { flag } });
      assert.deepEqual(flows, newestFirst(movements), `${count} movements`);
      if (count) assert.deepEqual([startBalance, endBalance], [100, movements.at(-1).totalBalance]);
      else assert.deepEqual([startBalance, endBalance], [0, 0]);
    }
});

test('exactly the limit is complete only when the response says so', async () => {
  const movements = spread('2024-01-10', 209, 3);
  assert.deepEqual((await read(movements)).flows, newestFirst(movements));
  await assert.rejects(read(movements, { api: { flag: () => undefined } }), FILES);
});

test('a short account takes one signed request and a free one; a cut goes on from its last day', async () => {
  const short = await read(spread('2024-01-10', 208, 3));
  assert.deepEqual(short.calls, [['2018-01-01', '2026-08-09'], ['2026-08-10', '2026-11-07']]);
  assert.deepEqual((await read(spread('2026-08-10', 5), { from: '2026-08-10' })).calls, [['2026-08-10', '2026-11-07']]);

  // 209 movements at 3 a day end in the middle of the 70th day.
  const long = await read(spread('2024-01-10', 286, 3));
  assert.deepEqual(long.calls, [['2018-01-01', '2026-08-09'], ['2024-03-19', '2026-08-09'], ['2026-08-10', '2026-11-07']]);
  assert.deepEqual(long.told, [true]);
});

test('identical movements of one day are all kept when the cut falls among them', async () => {
  // In and out by turns: equal in every field, balance included.
  const day = Array.from({ length: 20 }, (_, i) => ({ ...account([['2025-03-01', 1]])[0], flowType: i % 2 ? 'OUT' : 'IN', totalBalance: i % 2 ? 320 : 321.1 }));
  const before = account([['2025-02-01', 200]]);
  assert.equal(before.at(-1).totalBalance, 320);
  const { flows } = await read([...before, ...day], { api: { flag: () => undefined } });
  assert.equal(flows.length, 220);
  assert.deepEqual(flows, newestFirst([...before, ...day]));
});

test('a single day that reaches the limit cannot be divided, so it fails', async () => {
  for (const flag of [(cut) => cut, () => undefined, () => false])
    for (const count of [209, 210]) {
      await assert.rejects(read(account([['2025-03-01', count]]), { api: { flag } }), FILES);
      await assert.rejects(read(account([['2025-01-01', 3], ['2025-03-01', count], ['2025-04-01', 2]]), { api: { flag } }), FILES);
    }
});

test('a limit lower than the known one is followed too when the response says it', async () => {
  const movements = spread('2024-01-10', 130, 2);
  assert.deepEqual((await read(movements, { api: { limit: 50 } })).flows, newestFirst(movements));
});

test('if the cut kept the newest movements, the read fails instead of losing the oldest', async () => {
  for (const flag of [(cut) => cut, () => undefined])
    await assert.rejects(read(spread('2024-01-10', 286, 3), { api: { flag, keep: (list) => list.slice(-209) } }), FILES);
});

test('balances that do not follow one another fail the read, inside an answer or between two', async () => {
  const movements = spread('2024-01-10', 286, 3);
  const without = (index) => movements.filter((_, i) => i !== index);
  await assert.rejects(read(without(100)), /no encadenan/);
  await assert.rejects(read(without(250)), /no encadenan/);
  // The last movement before the free range is missing: each answer is right on its own.
  const recent = [...account([['2026-08-01', 3], ['2026-08-20', 3]])];
  await assert.rejects(read(recent.filter((_, i) => i !== 2)), /dos tramos/);
  // The second answer does not repeat the day it shares with the first.
  await assert.rejects(
    read(movements, { change: (data, call) => (call === 2 ? { ...data, flowList: data.flowList.slice(0, -1), startBalance: null } : data) }),
    /datos distintos/,
  );
  for (const field of ['startBalance', 'endBalance'])
    await assert.rejects(read(spread('2024-01-10', 5), { change: (data) => ({ ...data, [field]: 1 }) }), /no cuadra/);
});

test('a movement that cannot be checked, or from other dates, fails the read', async () => {
  const one = account([['2025-03-01', 1]]);
  for (const bad of [{ totalBalance: null }, { totalBalance: undefined }, { amount: 'x' }, { operationDate: null }, { flowType: 'X' }])
    await assert.rejects(read(one, { change: (data) => ({ ...data, flowList: data.flowList.map((flow) => ({ ...flow, ...bad })) }) }), FILES);
  // The answer of another range, as if a signature only served what it was approved for.
  await assert.rejects(read(one, { change: () => answer(one, range.from, range.to) }), /otras fechas/);
  await assert.rejects(readCash({ ...range, read: async () => ({ payload: { data: { flowList: null } } }) }), /respuesta vacía/);
});

test('texts, amounts with their own sign and a list sorted oldest first are read the same', async () => {
  const movements = [
    { ...account([['2026-09-01', 1]])[0], amount: '0.10', totalBalance: '0.30' },
    { ...account([['2026-09-01', 1]])[0], amount: '-0.20', flowType: 'OUT', totalBalance: '0.10' },
  ];
  for (const flowList of [movements, newestFirst(movements)]) {
    const { flows, startBalance, endBalance } = await readCash({ from: '2026-09-01', to: '2026-09-30', read: async () => ({ payload: { data: { flowList } } }) });
    assert.deepEqual(flows, newestFirst(movements));
    assert.deepEqual([startBalance, endBalance], [0.2, 0.1]);
  }
});

test('a long order list is read again in halves, which bring what a silent limit left out', async () => {
  const day = (i) => new Date(Date.parse('2025-01-01T00:00:00Z') + i * 86_400_000).toISOString().slice(0, 10);
  const orders = Array.from({ length: 360 }, (_, i) => ({ id: `O-${i}`, day: day(i) }));
  const calls = [];
  const kept = await readWindows({
    from: '2025-01-01',
    to: '2025-12-31',
    key: (order) => order.id,
    read: async (from, to) => {
      calls.push(from);
      return orders.filter((order) => order.day >= from && order.day <= to).slice(0, 150);
    },
  });
  assert.equal(kept.length, 360);
  assert.equal(calls.length, 7);
  const sameDay = Array.from({ length: 100 }, (_, i) => ({ id: `O-${i}` }));
  await assert.rejects(readWindows({ from: '2025-01-01', to: '2025-01-01', key: (order) => order.id, read: async () => sameDay }), FILES);
});
