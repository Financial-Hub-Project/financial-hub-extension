// The two uses of the extension and the dates each one reads. "update" brings the recent
// movements to a portfolio that already exists; "new" reads the account from its opening for a
// new portfolio. Dates are `YYYY-MM-DD` days, as the brokers' APIs take them.

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today as a `YYYY-MM-DD` day (UTC, the same day the adapters read up to). */
export const todayOf = (now = new Date()) => now.toISOString().slice(0, 10);

export const shiftDay = (day, days) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/**
 * Days an update reads before the edge of what the portfolio already has. Financial Hub proves an
 * update continues the portfolio by the movements both share: a cash account without running
 * balance needs at least the last imported day again, and an internal fund transfer can leave one
 * account days before it reaches the other. A week covers both.
 */
export const OVERLAP_DAYS = 7;

const isDay = (value) => typeof value === 'string' && DAY.test(value) && !Number.isNaN(Date.parse(value));

/**
 * The days to read for a mode, and whether the broker will ask for a signature (more than its
 * `recentDays`, counting today). "update" defaults to the recent days; "new" needs its start.
 * An update starts at least OVERLAP_DAYS before its edge: the `to` day of the last delivery to
 * Financial Hub from this browser (`lastTo`) or, without one, the start the user picked. `overlap`
 * then names that edge and whether the start moved for it.
 */
export function rangeFor({ mode, from, today, recentDays, lastTo }) {
  if (mode === 'new' && !from) return { error: 'Elige la fecha de apertura de tu cuenta (o una anterior).' };
  let start = from || shiftDay(today, -(recentDays - 1));
  if (!isDay(start)) return { error: 'La fecha de inicio no es válida.' };
  if (start > today) return { error: 'La fecha de inicio no puede ser posterior a hoy.' };
  let overlap = null;
  if (mode === 'update') {
    const edge = isDay(lastTo) && lastTo <= today ? lastTo : from || null;
    if (edge) {
      const needed = shiftDay(edge, -OVERLAP_DAYS);
      overlap = { edge, moved: needed < start };
      if (needed < start) start = needed;
    }
  }
  return { from: start, to: today, signature: daysBetween(start, today) > recentDays - 1, overlap };
}

/**
 * Whether an update can tell where the portfolio ends: `{ unknown: true }` when this browser has
 * no delivery to compare with (`lastTo`), or null. With one, rangeFor already overlaps it; the
 * server checks for itself either way.
 */
export function gapAfter({ lastTo }) {
  return isDay(lastTo) ? null : { unknown: true };
}

/** Financial Hub's import page for a delivered bundle. `modo` is the contract with the web app,
 * which ignores it until it knows it. */
export function importUrl(origin, importBroker, mode) {
  const url = new URL('/carteras/importar', origin);
  url.searchParams.set('broker', importBroker);
  url.searchParams.set('modo', mode === 'new' ? 'nueva' : 'actualizar');
  return url.href;
}

/** A day the way the popup shows it: 07/11/2026. */
export const showDay = (day) => day.split('-').reverse().join('/');
