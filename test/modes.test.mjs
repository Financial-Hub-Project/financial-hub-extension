import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { DEFAULT_NEW_FROM, gapAfter, OVERLAP_DAYS, rangeFor, shiftDay, todayOf } from '../src/modes.js';

const today = '2026-12-14';
const recentDays = 90;
const recentStart = shiftDay(today, -(recentDays - 1)); // 2026-09-16

test('14-day offline overlap, coverageFrom priority, picked override and new-portfolio default', () => {
  assert.equal(OVERLAP_DAYS, 14);
  assert.equal(DEFAULT_NEW_FROM, '2018-01-01');
  const cases = [
    [{ mode: 'update', coverageFrom: '2026-11-01', lastTo: '2026-08-01' }, '2026-11-01', false, { edge: '2026-11-01', source: 'coverage', moved: false }],
    [{ mode: 'update', from: '', lastTo: '2026-12-01' }, '2026-11-17', false, { edge: '2026-12-01', source: 'delivery', moved: true }],
    [{ mode: 'update', since: true, from: '2026-12-10', coverageFrom: '2026-10-01', lastTo: '2026-12-05' }, '2026-11-26', false, { edge: '2026-12-10', source: 'picked', moved: true }],
    [{ mode: 'update', from: '' }, recentStart, false, null],
    [{ mode: 'new', lastTo: '2026-12-01' }, '2018-01-01', true, null],
  ];
  for (const [input, from, needsSignature, overlap] of cases) {
    const range = rangeFor({ ...input, today, recentDays });
    assert.equal(range.from, from);
    assert.equal(range.to, today);
    assert.equal(range.needsSignature, needsSignature);
    assert.deepEqual(range.overlap, overlap);
  }
});

test('90-day PSD2 boundary sets needsSignature only beyond 90 inclusive days', () => {
  assert.equal(rangeFor({ mode: 'update', today, recentDays, coverageFrom: recentStart }).needsSignature, false);
  const ninetyOneDaysAgo = shiftDay(recentStart, -1);
  assert.equal(rangeFor({ mode: 'update', today, recentDays, coverageFrom: ninetyOneDaysAgo }).needsSignature, true);
  assert.equal(rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: '2026-08-31' }).needsSignature, true);
});

test('invalid or future dates are ignored when stored and refused when manually picked', () => {
  for (const bad of ['2026-13-40', '2026-02-30', '2026-04-31', 'ayer', '2027-01-05']) {
    const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: bad, coverageFrom: bad });
    assert.equal(range.from, recentStart, bad);
    assert.deepEqual(gapAfter({ lastTo: bad, coverageFrom: bad, today }), { unknown: true }, bad);
  }
  assert.match(rangeFor({ mode: 'update', since: true, from: '', today, recentDays, lastTo: '2026-12-01' }).error, /Desde/);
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
