import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { DEFAULT_NEW_FROM, gapAfter, OVERLAP_DAYS, rangeFor, shiftDay, todayOf } from '../src/modes.js';

// Where a read starts. With Financial Hub connected, `coverageFrom` gives the exact recommended
// start; offline, an update overlaps `lastTo` by 14 days (to cover external transfers) or reads
// the recent 90 days. A new portfolio automatically starts at MyInvestor's launch date (2018-01-01).
const today = '2026-12-14';
const recentDays = 90;
const recentStart = shiftDay(today, -(recentDays - 1)); // 2026-09-16

test('the offline overlap is 14 days and new portfolios default to 2018-01-01', () => {
  assert.equal(OVERLAP_DAYS, 14);
  assert.equal(DEFAULT_NEW_FROM, '2018-01-01');
});

test('an update with coverageFrom within 90 days uses it directly with needsSignature false', () => {
  const range = rangeFor({ mode: 'update', today, recentDays, coverageFrom: '2026-11-01', lastTo: '2026-08-01' });
  assert.deepEqual(range, {
    from: '2026-11-01',
    to: today,
    signature: false,
    needsSignature: false,
    overlap: { edge: '2026-11-01', source: 'coverage', moved: false },
  });
  assert.equal(gapAfter({ coverageFrom: '2026-11-01', lastTo: null, today }), null);

  // Exactly 90 inclusive days (89 days apart) still needs no signature.
  const edge = rangeFor({ mode: 'update', today, recentDays, coverageFrom: recentStart });
  assert.equal(edge.needsSignature, false);
});

test('an update with coverageFrom older than 90 days sets needsSignature true', () => {
  const ninetyOneDaysAgo = shiftDay(recentStart, -1); // 2026-09-15
  const range = rangeFor({ mode: 'update', today, recentDays, coverageFrom: ninetyOneDaysAgo });
  assert.equal(range.from, ninetyOneDaysAgo);
  assert.equal(range.to, today);
  assert.equal(range.needsSignature, true);
  assert.equal(range.signature, true);
  assert.deepEqual(range.overlap, { edge: ninetyOneDaysAgo, source: 'coverage', moved: false });
});

test('without coverageFrom, an update uses lastTo - 14 days', () => {
  const recent = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: '2026-12-01' });
  assert.deepEqual(recent, {
    from: '2026-11-17',
    to: today,
    signature: false,
    needsSignature: false,
    overlap: { edge: '2026-12-01', source: 'delivery', moved: true },
  });

  const stale = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: '2026-08-31' });
  assert.equal(stale.from, '2026-08-17');
  assert.equal(stale.needsSignature, true);
  assert.equal(stale.signature, true);
  assert.deepEqual(stale.overlap, { edge: '2026-08-31', source: 'delivery', moved: true });
});

test('a manually picked day overlaps by 14 days and overrides coverageFrom and lastTo', () => {
  const range = rangeFor({
    mode: 'update',
    since: true,
    from: '2026-12-10',
    today,
    recentDays,
    coverageFrom: '2026-10-01',
    lastTo: '2026-12-05',
  });
  assert.equal(range.from, '2026-11-26');
  assert.equal(range.needsSignature, false);
  assert.deepEqual(range.overlap, { edge: '2026-12-10', source: 'picked', moved: true });

  const old = rangeFor({ mode: 'update', from: '2026-01-01', today, recentDays, lastTo: '2026-12-05' });
  assert.equal(old.from, '2025-12-18');
  assert.equal(old.needsSignature, true);
  assert.deepEqual(old.overlap, { edge: '2026-01-01', source: 'picked', moved: true });
});

test('manual since without a day returns an error', () => {
  for (const from of ['', undefined]) {
    const range = rangeFor({ mode: 'update', since: true, from, today, recentDays, lastTo: '2026-12-01' });
    assert.match(range.error, /Desde/);
  }
  assert.equal(rangeFor({ mode: 'update', since: false, from: '', today, recentDays, lastTo: null }).from, recentStart);
});

test('without coverageFrom, lastTo or a picked day, the recent 90 days are read and the edge is unknown', () => {
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: undefined });
  assert.equal(range.from, recentStart);
  assert.equal(range.needsSignature, false);
  assert.equal(range.overlap, null);
  assert.deepEqual(gapAfter({ lastTo: undefined, today }), { unknown: true });
  assert.equal(gapAfter({ lastTo: '2026-12-01', today }), null);
});

test('invalid or future stored dates and coverageFrom are ignored', () => {
  for (const bad of ['2026-13-40', '2026-02-30', '2026-04-31', 'ayer', '2027-01-05']) {
    const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: bad, coverageFrom: bad });
    assert.equal(range.from, recentStart, bad);
    assert.equal(range.overlap, null, bad);
    assert.deepEqual(gapAfter({ lastTo: bad, coverageFrom: bad, today }), { unknown: true }, bad);
  }
});

test('a new portfolio reads automatically from 2018-01-01 without requiring a manual date', () => {
  const auto = rangeFor({ mode: 'new', today, recentDays, lastTo: '2026-12-01' });
  assert.deepEqual(auto, {
    from: '2018-01-01',
    to: today,
    signature: true,
    needsSignature: true,
    overlap: null,
  });

  // Manual override in advanced options still works if explicitly provided.
  const manual = rangeFor({ mode: 'new', from: '2021-05-02', today, recentDays });
  assert.deepEqual(manual, {
    from: '2021-05-02',
    to: today,
    signature: true,
    needsSignature: true,
    overlap: null,
  });
});

test('invalid or future manual starts are refused', () => {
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
