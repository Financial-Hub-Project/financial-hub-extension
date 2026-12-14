import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { gapAfter, OVERLAP_DAYS, rangeFor, shiftDay } from '../src/modes.js';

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
    overlap: { edge: '2026-12-01', moved: false },
  });
});

test('an update after a long pause starts a week before the last delivery and asks for a signature', () => {
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: '2026-08-31' });
  assert.equal(range.from, '2026-08-24');
  assert.equal(range.signature, true);
  assert.deepEqual(range.overlap, { edge: '2026-08-31', moved: true });
});

test('an edge just inside the recent days still gets its full week', () => {
  const lastTo = shiftDay(recentStart, 3);
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo });
  assert.equal(range.from, shiftDay(lastTo, -OVERLAP_DAYS));
  assert.equal(range.overlap.moved, true);
});

test('a start the user picks after the last delivery is moved back to overlap it', () => {
  const range = rangeFor({ mode: 'update', from: '2026-12-10', today, recentDays, lastTo: '2026-12-05' });
  assert.equal(range.from, '2026-11-28');
  assert.equal(range.signature, false);
});

test('a start the user picks earlier than the overlap is kept', () => {
  const range = rangeFor({ mode: 'update', from: '2026-01-01', today, recentDays, lastTo: '2026-12-05' });
  assert.equal(range.from, '2026-01-01');
  assert.equal(range.overlap.moved, false);
});

test('without a delivery, the day the user picks is the edge', () => {
  const range = rangeFor({ mode: 'update', from: '2026-12-10', today, recentDays, lastTo: null });
  assert.equal(range.from, '2026-12-03');
  assert.deepEqual(range.overlap, { edge: '2026-12-10', moved: true });
});

test('without a delivery or a picked day, the recent days are read and the edge is unknown', () => {
  const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo: undefined });
  assert.equal(range.from, recentStart);
  assert.equal(range.overlap, null);
  assert.deepEqual(gapAfter({ lastTo: undefined }), { unknown: true });
  assert.equal(gapAfter({ lastTo: '2026-12-01' }), null);
});

test('a stored delivery that is not a day, or is in the future, is ignored', () => {
  for (const lastTo of ['2026-13-40', 'ayer', '2027-01-05']) {
    const range = rangeFor({ mode: 'update', from: '', today, recentDays, lastTo });
    assert.equal(range.from, recentStart, lastTo);
    assert.equal(range.overlap, null, lastTo);
  }
});

test('a new portfolio reads from the day picked, with no overlap', () => {
  const range = rangeFor({ mode: 'new', from: '2019-05-02', today, recentDays, lastTo: '2026-12-01' });
  assert.deepEqual(range, { from: '2019-05-02', to: today, signature: true, overlap: null });
  assert.match(rangeFor({ mode: 'new', from: '', today, recentDays }).error, /apertura/);
});

test('invalid or future starts are refused', () => {
  assert.match(rangeFor({ mode: 'update', from: '2026-02-30x', today, recentDays }).error, /no es válida/);
  assert.match(rangeFor({ mode: 'update', from: '2027-01-01', today, recentDays }).error, /posterior/);
});
