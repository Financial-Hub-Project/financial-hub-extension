import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { DEFAULT_NEW_FROM, OVERLAP_DAYS, rangeFor, shiftDay, todayOf } from '../src/modes.js';

const today = '2026-12-14';
const recentDays = 90;
const recentStart = shiftDay(today, -(recentDays - 1)); // 2026-09-16

/** Coverage as Financial Hub reports it: `days` maps each imported family to its last day. */
const covers = (days, marginDays = 7) => ({
  marginDays,
  families: Object.entries(days).map(([family, importedThrough]) => ({ family, importedThrough })),
});
const all = (day) => covers({ cash: day, funds: day, stocks: day });

test('an update starts where Financial Hub says the portfolio was last imported, or at a picked day', () => {
  assert.equal(OVERLAP_DAYS, 14);
  assert.equal(DEFAULT_NEW_FROM, '2018-01-01');
  const cases = [
    [{ mode: 'update', coverage: covers({ cash: '2026-12-05', funds: '2026-11-08', stocks: '2026-12-01' }) }, '2026-11-01', false, { edge: '2026-11-08', source: 'coverage' }],
    [{ mode: 'update', since: true, from: '2026-12-10', coverage: all('2026-10-01') }, '2026-11-26', false, { edge: '2026-12-10', source: 'picked' }],
    // No cash imported (or nothing at all): the whole history is missing, not the last 90 days.
    [{ mode: 'update', coverage: covers({}) }, '2018-01-01', true, { edge: null, source: 'missing' }],
    [{ mode: 'update', coverage: covers({ funds: '2026-12-01', stocks: '2026-12-01' }) }, '2018-01-01', true, { edge: null, source: 'missing' }],
    [{ mode: 'new' }, '2018-01-01', true, null],
  ];
  for (const [input, from, needsSignature, overlap] of cases) {
    const range = rangeFor({ ...input, today, recentDays });
    assert.equal(range.from, from);
    assert.equal(range.to, today);
    assert.equal(range.needsSignature, needsSignature);
    assert.deepEqual(range.overlap, overlap);
    assert.equal(range.unknown, false);
  }
});

test('kinds of order never imported are named, with the day their history starts', () => {
  const range = (days, extra = {}) => rangeFor({ mode: 'update', today, recentDays, coverage: covers(days), ...extra });
  const partial = range({ cash: '2026-12-10' });
  assert.equal(partial.from, '2026-12-03');
  assert.deepEqual(partial.missing, ['funds', 'stocks']);
  assert.deepEqual(partial.history, { from: '2018-01-01', families: ['funds', 'stocks'] });
  assert.deepEqual(range({ cash: '2026-12-10', funds: '2026-12-10' }).history.families, ['stocks']);
  assert.equal(range({ cash: '2026-12-10', funds: '2026-12-10', stocks: '2026-12-10' }).history, null);
  // The whole history is read already; a picked day is the user's choice, but still told apart.
  assert.equal(range({ funds: '2026-12-10' }).history, null);
  const picked = range({ cash: '2026-12-10' }, { since: true, from: '2026-12-01' });
  assert.equal(picked.history, null);
  assert.deepEqual(picked.missing, ['funds', 'stocks']);
});

test('without a usable coverage the start of an update is unknown, never guessed', () => {
  const unusable = [
    undefined, null, {}, { marginDays: 7, families: null }, covers({ cash: '2026-12-01' }, null),
    ...[null, '2026-13-40', '2026-02-30', 'ayer', '2027-01-05'].map((day) => all(day)),
  ];
  for (const coverage of unusable) {
    const range = rangeFor({ mode: 'update', from: '', today, recentDays, coverage });
    assert.equal(range.unknown, true, JSON.stringify(coverage));
    assert.equal(range.from, recentStart); // What a test download reads.
  }
});

test('90-day PSD2 boundary sets needsSignature only beyond 90 inclusive days', () => {
  assert.equal(rangeFor({ mode: 'update', today, recentDays, coverage: all(shiftDay(recentStart, 7)) }).needsSignature, false);
  const ninetyOneDaysAgo = shiftDay(recentStart, -1);
  assert.equal(rangeFor({ mode: 'update', today, recentDays, coverage: all(shiftDay(ninetyOneDaysAgo, 7)) }).needsSignature, true);
});

test('invalid or future picked dates are refused', () => {
  assert.match(rangeFor({ mode: 'update', since: true, from: '', today, recentDays, coverage: all('2026-12-01') }).error, /Desde/);
  for (const from of ['2026-02-30x', '2026-02-30', '2026-04-31'])
    assert.match(rangeFor({ mode: 'update', from, today, recentDays }).error, /no es válida/, from);
  assert.equal(rangeFor({ mode: 'update', from: '2024-02-29', today, recentDays }).from, '2024-02-15');
  assert.match(rangeFor({ mode: 'update', from: '2027-01-01', today, recentDays }).error, /posterior/);
  assert.match(rangeFor({ mode: 'new', from: '2027-01-01', today, recentDays }).error, /posterior/);
});

test("today is the broker's day in Madrid, not UTC's", () => {
  assert.equal(todayOf(new Date('2026-12-31T23:30:00Z')), '2027-01-01');
  assert.equal(todayOf(new Date('2026-06-30T22:30:00Z')), '2026-07-01');
  assert.equal(todayOf(new Date('2026-12-14T12:00:00Z')), '2026-12-14');
});
