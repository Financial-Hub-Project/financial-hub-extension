import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { DEFAULT_NEW_FROM, OVERLAP_DAYS, rangeFor, shiftDay, todayOf } from '../src/modes.js';

const today = '2026-12-14';
const recentDays = 90;
const recentStart = shiftDay(today, -(recentDays - 1)); // 2026-09-16

const covers = (recommendedFrom, families = [{ family: 'cash' }]) => ({ recommendedFrom, families });

test('an update starts where Financial Hub says the portfolio was last imported, or at a picked day', () => {
  assert.equal(OVERLAP_DAYS, 14);
  assert.equal(DEFAULT_NEW_FROM, '2018-01-01');
  const cases = [
    [{ mode: 'update', coverage: covers('2026-11-01') }, '2026-11-01', false, { edge: '2026-11-01', source: 'coverage' }],
    [{ mode: 'update', since: true, from: '2026-12-10', coverage: covers('2026-10-01') }, '2026-11-26', false, { edge: '2026-12-10', source: 'picked' }],
    // Nothing imported yet: the whole history is missing, not the last 90 days.
    [{ mode: 'update', coverage: covers(null, []) }, '2018-01-01', true, { edge: null, source: 'empty' }],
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

test('without a usable coverage the start of an update is unknown, never guessed', () => {
  const unusable = [undefined, null, covers(null), ...['2026-13-40', '2026-02-30', 'ayer', '2027-01-05'].map((day) => covers(day))];
  for (const coverage of unusable) {
    const range = rangeFor({ mode: 'update', from: '', today, recentDays, coverage });
    assert.equal(range.unknown, true, JSON.stringify(coverage));
    assert.equal(range.from, recentStart); // What a test download reads.
  }
});

test('90-day PSD2 boundary sets needsSignature only beyond 90 inclusive days', () => {
  assert.equal(rangeFor({ mode: 'update', today, recentDays, coverage: covers(recentStart) }).needsSignature, false);
  const ninetyOneDaysAgo = shiftDay(recentStart, -1);
  assert.equal(rangeFor({ mode: 'update', today, recentDays, coverage: covers(ninetyOneDaysAgo) }).needsSignature, true);
});

test('invalid or future picked dates are refused', () => {
  assert.match(rangeFor({ mode: 'update', since: true, from: '', today, recentDays, coverage: covers('2026-12-01') }).error, /Desde/);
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
