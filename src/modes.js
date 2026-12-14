// The two uses of the extension and the dates each one reads. "update" brings the recent
// movements to a portfolio that already exists; "new" reads the account from its opening for a
// new portfolio. Dates are `YYYY-MM-DD` days, as the brokers' APIs take them.

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The broker's time zone (MyInvestor, Spain): its days, and its PSD2 window, are Madrid's. */
export const BROKER_TIME_ZONE = 'Europe/Madrid';

const madridDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: BROKER_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Today as a `YYYY-MM-DD` day in the broker's time zone: the last day a read asks for. */
export const todayOf = (now = new Date()) => {
  const part = Object.fromEntries(madridDay.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${part.year}-${part.month}-${part.day}`;
};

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

/** A real calendar day: '2026-02-30' parses in some engines (as 2 March) and is refused here. */
const isDay = (value) =>
  typeof value === 'string' &&
  DAY.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  shiftDay(value, 0) === value;

/** The `to` of the last delivery, when it is a day no later than today. */
const deliveredBy = (lastTo, today) => (isDay(lastTo) && lastTo <= today ? lastTo : null);

/**
 * The days to read for a mode, and whether the broker will ask for a signature (more than its
 * `recentDays`, counting today). "new" needs its start. "update" reads either the recent days
 * (`since` false) or from the day the user picks (`since` true, `from`): the last day the
 * portfolio already has. An update starts OVERLAP_DAYS before its edge: the day the user picked
 * or, reading the recent days, the `to` day of the last delivery to Financial Hub from this
 * browser (`lastTo`), when that is earlier than the recent days allow. A picked day wins over
 * `lastTo`: a delivery may not have been imported, and the portfolio may have been updated since
 * from a download. `overlap` names the edge, where it comes from (`picked` or `delivery`) and
 * whether the start moved for it.
 */
export function rangeFor({ mode, from, since = mode === 'update' && Boolean(from), today, recentDays, lastTo }) {
  if (mode === 'new' && !from) return { error: 'Elige la fecha de apertura de tu cuenta (o una anterior).' };
  if (mode === 'update' && since && !from)
    return { error: `Elige el día «Desde» el que leer, o los últimos ${recentDays} días.` };
  const picked = mode === 'new' || since;
  let start = picked ? from : shiftDay(today, -(recentDays - 1));
  if (!isDay(start)) return { error: 'La fecha de inicio no es válida.' };
  if (start > today) return { error: 'La fecha de inicio no puede ser posterior a hoy.' };
  let overlap = null;
  if (mode === 'update') {
    const edge = since ? from : deliveredBy(lastTo, today);
    if (edge) {
      const needed = shiftDay(edge, -OVERLAP_DAYS);
      overlap = { edge, source: since ? 'picked' : 'delivery', moved: needed < start };
      if (needed < start) start = needed;
    }
  }
  return { from: start, to: today, signature: daysBetween(start, today) > recentDays - 1, overlap };
}

/**
 * Whether an update can tell where the portfolio ends: `{ unknown: true }` when this browser has
 * no delivery to compare with (`lastTo` up to `today`, as rangeFor takes it), or null. With one,
 * rangeFor already overlaps it; the server checks for itself either way.
 */
export function gapAfter({ lastTo, today }) {
  return deliveredBy(lastTo, today) ? null : { unknown: true };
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
