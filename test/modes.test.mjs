import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { gapAfter, OVERLAP_DAYS, rangeFor, shiftDay, todayOf } from '../src/modes.js';

// Where a read starts. An update must overlap what the portfolio already has by a week, so that
// Financial Hub can prove it continues the portfolio (cash accounts without running balance, fund
// transfers split across the edge). Synthetic dates only.
const today = '2026-12-14';
const recentDays = 90;
const recentStart = shiftDay(today, -(recentDays - 1)); // 2026-09-16

test('the overlap is a week', () => {
  assert.equal(OVERLAP_DAYS, 7);
});

test('an update whose recent days already overlap the last delivery keeps them, without signature', () => {
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: '2026-12-01' });
  assert.deepEqual(range, {
    from: recentStart,
    to: today,
    signature: false,
    overlap: { edge: '2026-12-01', source: 'delivery', moved: false },
  });
});

test('an update after a long pause starts a week before the last delivery and asks for a signature', () => {
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: '2026-08-31' });
  assert.equal(range.from, '2026-08-24');
  assert.equal(range.signature, true);
  assert.deepEqual(range.overlap, { edge: '2026-08-31', source: 'delivery', moved: true });
});

test('an edge just inside the recent days still gets its full week', () => {
  const lastTo = shiftDay(recentStart, 3);
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo });
  assert.equal(range.from, shiftDay(lastTo, -OVERLAP_DAYS));
  assert.equal(range.overlap.moved, true);
});

// The picked day is the portfolio's edge, whatever this browser delivered: the week is read before it.
test('a picked day after the last delivery overlaps the picked day, not the stale delivery', () => {
  // The portfolio was updated from Excel downloads after the extension's last delivery.
  const range = rangeFor({ mode: 'update', from: '2026-12-10', today, recentDays, lastTo: '2026-12-05' });
  assert.equal(range.from, '2026-12-03');
  assert.equal(range.signature, false);
  assert.deepEqual(range.overlap, { edge: '2026-12-10', source: 'picked', moved: true });
});

test('a picked day before the last delivery still gets its week', () => {
  // The last delivery was never imported: the portfolio ends at the picked day.
  const range = rangeFor({ mode: 'update', from: '2026-01-01', today, recentDays, lastTo: '2026-12-05' });
  assert.equal(range.from, '2025-12-25');
  assert.equal(range.signature, true);
  assert.deepEqual(range.overlap, { edge: '2026-01-01', source: 'picked', moved: true });
});

test('without a delivery, the day the user picks is the edge', () => {
  const range = rangeFor({ mode: 'update', from: '2026-12-10', today, recentDays, lastTo: null });
  assert.equal(range.from, '2026-12-03');
  assert.deepEqual(range.overlap, { edge: '2026-12-10', source: 'picked', moved: true });
});

test('«Desde» chosen without a day is an error, not the recent days', () => {
  for (const from of ['', undefined]) {
    const range = rangeFor({ mode: 'update', since: true, from, today, recentDays, lastTo: '2026-12-01' });
    assert.match(range.error, /Desde/);
  }
  assert.equal(rangeFor({ mode: 'update', since: false, from: '', today, recentDays, lastTo: null }).from, recentStart);
});

test('without a delivery or a picked day, the recent days are read and the edge is unknown', () => {
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: undefined });
  assert.equal(range.from, recentStart);
  assert.equal(range.overlap, null);
  assert.deepEqual(gapAfter({ lastTo: undefined, today }), { unknown: true });
  assert.equal(gapAfter({ lastTo: '2026-12-01', today }), null);
});

test('a stored delivery that is not a day, or is in the future, is ignored', () => {
  for (const lastTo of ['2026-13-40', '2026-02-30', '2026-04-31', 'ayer', '2027-01-05']) {
    const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo });
    assert.equal(range.from, recentStart, lastTo);
    assert.equal(range.overlap, null, lastTo);
    // gapAfter reads lastTo as rangeFor does: one it ignores is no delivery.
    assert.deepEqual(gapAfter({ lastTo, today }), { unknown: true }, lastTo);
  }
});

test('a new portfolio reads from the day picked, with no overlap', () => {
  const range = rangeFor({ mode: 'new', from: '2019-05-02', today, recentDays, lastTo: '2026-12-01' });
  assert.deepEqual(range, { from: '2019-05-02', to: today, signature: true, overlap: null });
  assert.match(rangeFor({ mode: 'new', from: '', today, recentDays }).error, /apertura/);
});

test('invalid or future starts are refused', () => {
  for (const from of ['2026-02-30x', '2026-02-30', '2026-04-31'])
    assert.match(rangeFor({ mode: 'update', from, today, recentDays }).error, /no es válida/, from);
  assert.equal(rangeFor({ mode: 'update', from: '2024-02-29', today, recentDays }).from, '2024-02-22');
  assert.match(rangeFor({ mode: 'update', from: '2027-01-01', today, recentDays }).error, /posterior/);
});

test("today is the broker's day in Madrid, not UTC's", () => {
  // 23:30 UTC on 31 December is already 1 January in Madrid (UTC+1 in winter).
  assert.equal(todayOf(new Date('2026-12-31T23:30:00Z')), '2027-01-01');
  // 22:30 UTC on 30 June is already 1 July in Madrid (UTC+2 in summer).
  assert.equal(todayOf(new Date('2026-06-30T22:30:00Z')), '2026-07-01');
  assert.equal(todayOf(new Date('2026-12-14T12:00:00Z')), '2026-12-14');
});
