// The two uses of the extension and the dates each one reads. "update" brings the recent
// movements to a portfolio that already exists; "new" reads the account from the broker's launch
// date for a new portfolio. Dates are `YYYY-MM-DD` days in the broker's time zone.

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The broker's time zone (MyInvestor, Spain): its days, and its PSD2 window, are Madrid's. */
export const BROKER_TIME_ZONE = 'Europe/Madrid';

/** Default start day for importing a new MyInvestor portfolio (launch year). */
export const DEFAULT_NEW_FROM = '2018-01-01';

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

export const daysBetween = (from, to) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/**
 * Days an update reads before a manually picked day: they cover external fund transfers and cash
 * accounts without running balance. Financial Hub's own coverage date already has its margin.
 */
export const OVERLAP_DAYS = 14;

/** A real calendar day: '2026-02-30' parses in some engines (as 2 March) and is refused here. */
const isDay = (value) =>
  typeof value === 'string' &&
  DAY.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  shiftDay(value, 0) === value;

/** A valid calendar day no later than today, or null. */
const validDayUpTo = (value, today) => (isDay(value) && value <= today ? value : null);

/**
 * The days to read for a mode, and whether the broker will ask for a PSD2 signature (more than
 * `recentDays` inclusive, i.e. `daysBetween(from, to) > recentDays - 1`).
 *
 * - "new": reads automatically from `defaultNewFrom` (2018-01-01) unless a manual `from` is given.
 * - "update":
 *   1. If `since` is true, starts `OVERLAP_DAYS` before the manually picked `from`.
 *   2. Else starts at the target portfolio's `coverage.recommendedFrom`: Financial Hub derives it
 *      from the movements that portfolio already has, so a read that was never applied does not
 *      move it. A portfolio with nothing imported needs the whole history.
 *   3. Else the start is `unknown`: an update must not guess it, and only a test download uses the
 *      last `recentDays` returned.
 */
export function rangeFor({
  mode,
  from,
  since = mode === 'update' && Boolean(from),
  today,
  recentDays = 90,
  coverage,
  defaultNewFrom = DEFAULT_NEW_FROM,
}) {
  const range = (start, overlap = null, unknown = false) => {
    const needsSignature = daysBetween(start, today) > recentDays - 1;
    return { from: start, to: today, signature: needsSignature, needsSignature, overlap, unknown };
  };

  if (mode === 'new') {
    const start = from || defaultNewFrom;
    if (!isDay(start)) return { error: 'La fecha de inicio no es válida.' };
    if (start > today) return { error: 'La fecha de inicio no puede ser posterior a hoy.' };
    return range(start);
  }

  if (since) {
    if (!from) return { error: `Elige el día «Desde» el que leer, o usa el rango automático.` };
    if (!isDay(from)) return { error: 'La fecha de inicio no es válida.' };
    if (from > today) return { error: 'La fecha de inicio no puede ser posterior a hoy.' };
    return range(shiftDay(from, -OVERLAP_DAYS), { edge: from, source: 'picked' });
  }

  const covered = validDayUpTo(coverage?.recommendedFrom, today);
  if (covered) return range(covered, { edge: covered, source: 'coverage' });
  if (coverage?.families?.length === 0) return range(defaultNewFrom, { edge: null, source: 'empty' });
  return range(shiftDay(today, -(recentDays - 1)), null, true);
}

/** Financial Hub's import page for a read it has to collect. An update names its portfolio: the
 * dates read are that portfolio's, and another one could be missing earlier movements. */
export function importUrl(origin, importBroker, mode, portfolioId = null) {
  const url = new URL('/carteras/importar', origin);
  url.searchParams.set('broker', importBroker);
  url.searchParams.set('modo', mode === 'new' ? 'nueva' : 'actualizar');
  if (mode !== 'new' && portfolioId) url.searchParams.set('cartera', portfolioId);
  return url.href;
}

/** A day the way the popup shows it: 07/11/2026. */
export const showDay = (day) => day.split('-').reverse().join('/');
