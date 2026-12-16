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
 * Days an update reads before `lastTo` (or a manually picked edge) when Financial Hub's own
 * coverage date is unavailable. 14 days covers external fund transfers and cash accounts without
 * running balance.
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
 *   2. Else if `coverageFrom` (from Financial Hub import-coverage) is valid, starts at `coverageFrom`.
 *   3. Else if `lastTo` (last applied sync in this browser) is valid, starts `OVERLAP_DAYS` before `lastTo`.
 *   4. Else reads the last `recentDays` (90 days).
 */
export function rangeFor({
  mode,
  from,
  since = mode === 'update' && Boolean(from),
  today,
  recentDays = 90,
  lastTo,
  coverageFrom,
  defaultNewFrom = DEFAULT_NEW_FROM,
}) {
  if (mode === 'new') {
    const start = from || defaultNewFrom;
    if (!isDay(start)) return { error: 'La fecha de inicio no es válida.' };
    if (start > today) return { error: 'La fecha de inicio no puede ser posterior a hoy.' };
    const needsSignature = daysBetween(start, today) > recentDays - 1;
    return {
      from: start,
      to: today,
      signature: needsSignature,
      needsSignature,
      overlap: null,
    };
  }

  if (since) {
    if (!from) return { error: `Elige el día «Desde» el que leer, o usa el rango automático.` };
    if (!isDay(from)) return { error: 'La fecha de inicio no es válida.' };
    if (from > today) return { error: 'La fecha de inicio no puede ser posterior a hoy.' };
    const start = shiftDay(from, -OVERLAP_DAYS);
    const needsSignature = daysBetween(start, today) > recentDays - 1;
    return {
      from: start,
      to: today,
      signature: needsSignature,
      needsSignature,
      overlap: { edge: from, source: 'picked', moved: true },
    };
  }

  const coverage = validDayUpTo(coverageFrom, today);
  if (coverage) {
    const needsSignature = daysBetween(coverage, today) > recentDays - 1;
    return {
      from: coverage,
      to: today,
      signature: needsSignature,
      needsSignature,
      overlap: { edge: coverage, source: 'coverage', moved: false },
    };
  }

  const delivered = validDayUpTo(lastTo, today);
  if (delivered) {
    const start = shiftDay(delivered, -OVERLAP_DAYS);
    const needsSignature = daysBetween(start, today) > recentDays - 1;
    return {
      from: start,
      to: today,
      signature: needsSignature,
      needsSignature,
      overlap: { edge: delivered, source: 'delivery', moved: true },
    };
  }

  const start = shiftDay(today, -(recentDays - 1));
  return {
    from: start,
    to: today,
    signature: false,
    needsSignature: false,
    overlap: null,
  };
}

/**
 * Whether an update can tell where the portfolio ends: `{ unknown: true }` when neither Financial
 * Hub's coverage nor this browser's last applied sync is known, or null otherwise.
 */
export function gapAfter({ lastTo, coverageFrom, today }) {
  return validDayUpTo(coverageFrom, today) || validDayUpTo(lastTo, today) ? null : { unknown: true };
}

/** Financial Hub's import page for a fallback delivered bundle. */
export function importUrl(origin, importBroker, mode) {
  const url = new URL('/carteras/importar', origin);
  url.searchParams.set('broker', importBroker);
  url.searchParams.set('modo', mode === 'new' ? 'nueva' : 'actualizar');
  return url.href;
}

/** A day the way the popup shows it: 07/11/2026. */
export const showDay = (day) => day.split('-').reverse().join('/');
