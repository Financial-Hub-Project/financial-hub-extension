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

/** What a read brings, by the family names of Financial Hub's coverage. */
const READ_FAMILIES = ['cash', 'funds', 'stocks'];

/**
 * Where a portfolio's coverage lets an update start, or null when it does not say: `edge` is the
 * last imported day of the family furthest behind, `from` leaves the coverage's margin before it
 * and `missing` lists what was never imported.
 */
function startOf(coverage, today) {
  const { families, marginDays } = coverage ?? {};
  if (!Array.isArray(families) || !Number.isInteger(marginDays) || marginDays < 0) return null;
  if (!families.every((item) => isDay(item?.importedThrough))) return null;
  const missing = READ_FAMILIES.filter((name) => !families.some((item) => item.family === name));
  if (!families.length) return { missing };
  const edge = families.map((item) => item.importedThrough).sort()[0];
  const from = shiftDay(edge, -marginDays);
  return from <= today ? { edge, from, missing } : null;
}

/**
 * The days to read for a mode, and whether the broker will ask for a PSD2 signature (more than
 * `recentDays` inclusive, i.e. `daysBetween(from, to) > recentDays - 1`).
 *
 * - "new": reads automatically from `defaultNewFrom` (2018-01-01) unless a manual `from` is given.
 * - "update":
 *   1. If `since` is true, starts `OVERLAP_DAYS` before the manually picked `from`.
 *   2. Else starts from the target portfolio's `coverage`: Financial Hub derives it from the
 *      movements that portfolio already has, so a read that was never applied does not move it.
 *      See `startOf`. A portfolio without imported cash needs the whole history.
 *   3. Else the start is `unknown`: an update must not guess it, and only a test download uses the
 *      last `recentDays` returned.
 *
 * `missing` names the families the portfolio never imported. The coverage cannot tell "never
 * imported" from "the account has none", so for orders `history` asks the adapter to look for
 * older ones (listing them needs no signature) and to read everything if it finds any.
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
  const covered = mode === 'update' ? startOf(coverage, today) : null;
  const missing = covered?.missing ?? [];
  const range = (start, overlap = null, { unknown = false, history = null } = {}) => {
    const needsSignature = daysBetween(start, today) > recentDays - 1;
    return { from: start, to: today, signature: needsSignature, needsSignature, overlap, unknown, missing, history };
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

  if (missing.includes('cash')) return range(defaultNewFrom, { edge: null, source: 'missing' });
  if (covered)
    return range(covered.from, { edge: covered.edge, source: 'coverage' }, {
      history: missing.length ? { from: defaultNewFrom, families: missing } : null,
    });
  return range(shiftDay(today, -(recentDays - 1)), null, { unknown: true });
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
