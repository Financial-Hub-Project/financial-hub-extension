// Long lists from MyInvestor's API, read in pieces: consecutive date windows and, when a response
// says there are more, its pages. A classic script (no imports or exports) loaded before
// content.js in the same isolated world; the tests import it too. Nothing here sees the token.

globalThis.fhLists = (() => {
  const DAY_MS = 86_400_000;
  /** Orders are asked for one year at a time instead of one range of several years. */
  const WINDOW_DAYS = 365;
  /** An order list this long is read again in halves: MyInvestor cuts the cash list without an error
   * (see `readCash`), and nothing in an order list would say so. Shorter ones are not cut:
   * about 150 orders are known to arrive for one year. */
  const LONG_LIST = 100;
  /** The most cash movements MyInvestor has been seen to return at once. */
  const CASH_LIMIT = 209;
  /** Movements this recent need no signature, so they are asked for apart from the older ones. */
  const RECENT_DAYS = 90;
  const MAX_PAGES = 50;
  const NESTED = ['pagination', 'paging', 'pageable', 'page', 'meta'];
  const SIGNALS = {
    page: { keys: ['page', 'pageNumber', 'currentPage'], type: 'number' },
    pages: { keys: ['totalPages', 'pageCount'], type: 'number' },
    total: { keys: ['totalElements', 'totalCount', 'totalItems', 'totalRecords', 'totalResults'], type: 'number' },
    more: { keys: ['hasNext', 'hasMore', 'hasNextPage', 'hasMoreResults'], type: 'boolean' },
    last: { keys: ['last', 'isLast', 'lastPage'], type: 'boolean' },
  };

  const USE_FILES = 'Para esta cuenta, importa los Excel de Inversis en Financial Hub.';

  const shift = (day, days) =>
    new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  /** Consecutive [from, to] windows of at most `days` days that cover the range without overlap. */
  function dateWindows(from, to, days = WINDOW_DAYS) {
    // No dates in the message: it ends up in the failure report, which carries no values.
    if (!(from <= to)) throw new Error('El rango de fechas no es válido.');
    const windows = [];
    for (let start = from; start <= to; start = shift(start, days)) {
      const end = shift(start, days - 1);
      windows.push([start, end < to ? end : to]);
    }
    return windows;
  }

  const text = (value) => String(value ?? '');

  /** The version to keep of one order read several times, whatever the order of the reads: the
   * completed one, else the cancelled one, else the last. `same` fields must agree wherever they
   * have a value; `same` and `exact` fields must be equal in every completed version. An order both
   * completed and cancelled, or any other disagreement, is a conflict, never a choice. */
  function reconcile(versions, same, exact) {
    const done = versions.filter((item) => item.status === 'COMPLETE');
    const cancelled = versions.filter((item) => /CANCEL|REJECT/i.test(text(item.status)));
    const differ = (values) => new Set(values).size > 1;
    if (
      (done.length && cancelled.length) ||
      same.some((field) => differ(versions.map((item) => text(item[field])).filter(Boolean))) ||
      [...same, ...exact].some((field) => differ(done.map((item) => text(item[field]))))
    )
      throw new Error('MyInvestor devolvió datos distintos para una misma referencia de orden.');
    return done[0] ?? cancelled[0] ?? versions.at(-1);
  }

  /** The items of one window, plus those of its halves while it is suspiciously long: the halves
   * bring whatever a silent limit left out. */
  async function readWindow(start, end, read, signal) {
    if (signal?.aborted) throw signal.reason ?? new Error('Lectura cancelada.');
    const items = await read(start, end);
    if (items.length < LONG_LIST) return items;
    if (start === end) throw new Error(`MyInvestor devolvió demasiadas órdenes de un mismo día para saber si están todas. ${USE_FILES}`);
    const middle = shift(start, Math.floor((Date.parse(end) - Date.parse(start)) / DAY_MS / 2));
    return [
      ...items,
      ...(await readWindow(start, middle, read, signal)),
      ...(await readWindow(shift(middle, 1), end, read, signal)),
    ];
  }

  /** A list read window by window over [from, to], each item once by `key` (see `reconcile`). */
  async function readWindows({ from, to, read, key, days, same = [], exact = [], signal }) {
    const byKey = new Map();
    for (const [start, end] of dateWindows(from, to, days)) {
      for (const item of await readWindow(start, end, read, signal)) {
        const id = text(key(item));
        if (!id) throw new Error('MyInvestor devolvió una orden sin referencia.');
        if (!byKey.has(id)) byKey.set(id, []);
        byKey.get(id).push(item);
      }
    }
    return [...byKey.values()].map((versions) => reconcile(versions, same, exact));
  }

  /** `data` as a list with no empty items. A missing list is not an empty one: it fails. */
  function requireList(data) {
    if (data === null || data === undefined) throw new Error('MyInvestor devolvió una respuesta vacía en lugar de una lista.');
    if (!Array.isArray(data)) {
      // Only plain field names: a key could be an id, and the message reaches public reports.
      const names = Object.keys(data).filter((name) => /^[A-Za-z_]+$/.test(name));
      throw new Error(`MyInvestor devolvió una lista con otra forma (${names.join(', ')}).`);
    }
    if (data.some((item) => item === null || item === undefined))
      throw new Error('MyInvestor devolvió una lista con elementos vacíos.');
    return data;
  }

  /** The list of a response: MyInvestor wraps it in `payload.data`. */
  const listOf = (body) => requireList(isObject(body) && 'payload' in body ? body.payload?.data : body);

  /** A paging value of the expected type, or undefined. Numbers may come as text; one that is not
   * a whole count fails the read. */
  function signal(key, value, type) {
    if (value == null || (key === 'page' && isObject(value))) return undefined;
    if (type !== 'number') return typeof value === type ? value : undefined;
    const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (!Number.isSafeInteger(number) || number < 0)
      throw new Error(`MyInvestor devolvió un número de paginación no válido (${key}).`);
    return number;
  }

  const contradiction = (signals) =>
    new Error(`MyInvestor devolvió una lista cuya paginación se contradice (${signals.join(', ')}).`);

  const FAILED = /^(error|fail(ed|ure)?|ko)$/i;

  /** Fails when a response says itself that it went wrong: its list, even an empty one, proves
   * nothing. Only field names reach the error. */
  function refuseFailure(body) {
    for (const level of [body, body?.payload].filter(isObject)) {
      const names = [
        ...['success', 'ok'].filter((key) => level[key] === false),
        ...['error', 'errors'].filter((key) => (Array.isArray(level[key]) ? level[key].length : level[key])),
        ...['status', 'result'].filter((key) => typeof level[key] === 'string' && FAILED.test(level[key])),
      ];
      if (names.length) throw new Error(`MyInvestor indicó un fallo al devolver una lista (${names.join(', ')}). Vuelve a intentarlo.`);
    }
  }

  /** The paging fields of a response (the body, its payload and its data, and their paging
   * objects), with the names of the ones found: only names ever reach an error or a report. */
  function paging(body) {
    refuseFailure(body);
    const places = [];
    for (const level of [body, body?.payload, body?.payload?.data])
      if (isObject(level)) {
        places.push(level);
        for (const key of NESTED) if (isObject(level[key])) places.push(level[key]);
      }
    const found = { signals: [] };
    for (const [name, { keys, type }] of Object.entries(SIGNALS))
      for (const place of places)
        for (const key of keys) {
          const value = signal(key, place[key], type);
          if (value === undefined) continue;
          if (!found.signals.includes(key)) found.signals.push(key);
          if (found[name] === undefined) {
            found[name] = value;
            if (name === 'page') found.pageKey = key;
          } else if (name !== 'page' && found[name] !== value) throw contradiction(found.signals);
        }
    return found;
  }

  /** Whether more items follow after `items` read in `pages` pages: true, false, or undefined when
   * the response does not say. Every field that speaks must agree. */
  function hasMore(info, items, pages) {
    const says = [];
    if (info.more !== undefined) says.push(info.more);
    if (info.last !== undefined) says.push(!info.last);
    if (info.total !== undefined) says.push(items < info.total);
    if (info.pages !== undefined) says.push(pages < info.pages);
    if (new Set(says).size > 1 || items > info.total || (items && pages > info.pages)) throw contradiction(info.signals);
    return says[0];
  }

  /** The paging of a first response, which must be the first page (numbered from 0 or 1). */
  function firstPaging(body) {
    const info = paging(body);
    if (info.page > 1) throw contradiction(info.signals);
    return info;
  }

  /**
   * Every item of a list endpoint. `read(page)` fetches one response body: `page` is null for the
   * first request, then `{ key, value }` for the query parameter of the next page. A page is
   * followed only when the response names its page and confirms the one asked for; any other
   * "there is more" fails the read, so a list is never returned half-read. `key` identifies an
   * item: one that comes twice, in one page or in two, means another may be missing.
   */
  async function readPages(read, key = (item) => JSON.stringify(item), signal = null) {
    if (signal?.aborted) throw signal.reason ?? new Error('Lectura cancelada.');
    const body = await read(null);
    const all = [];
    const seen = new Set();
    const add = (page) => {
      for (const item of page) {
        const id = text(key(item));
        if (id && seen.has(id))
          throw new Error('MyInvestor repitió elementos en una lista. Vuelve a intentarlo.');
        seen.add(id);
        all.push(item);
      }
    };
    add(listOf(body));
    let info = firstPaging(body);
    let more = hasMore(info, all.length, 1);
    for (let count = 1; more; count++) {
      if (signal?.aborted) throw signal.reason ?? new Error('Lectura cancelada.');
      if (typeof info.page !== 'number' || count >= MAX_PAGES)
        throw new Error(
          `MyInvestor devolvió una lista con más páginas que la extensión no sabe pedir (${info.signals.join(', ')}).`,
        );
      const next = info.page + 1;
      const nextBody = await read({ key: info.pageKey, value: next });
      const page = listOf(nextBody);
      const current = paging(nextBody);
      if (current.page !== next)
        throw new Error(`MyInvestor no devolvió la página ${next} de una lista (${current.signals.join(', ')}).`);
      for (const name of ['total', 'pages']) {
        if (info[name] !== undefined && current[name] !== undefined && info[name] !== current[name])
          throw contradiction(current.signals);
        current[name] ??= info[name];
      }
      add(page);
      info = current;
      more = hasMore(info, all.length, count + 1);
      if (more === undefined)
        throw new Error(`MyInvestor no confirmó si una lista tiene más páginas (${info.signals.join(', ')}).`);
      if (more && !page.length)
        throw new Error(`MyInvestor devolvió una página vacía a mitad de una lista (${info.signals.join(', ')}).`);
    }
    return all;
  }

  /** A decimal as an integer of ten-thousandths, so that balances add up exactly; NaN if it is not one. */
  const units = (value) =>
    typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))
      ? Math.round(Number(value) * 10_000)
      : NaN;

  const unproven = (what) => new Error(`MyInvestor ${what}, así que pueden faltar movimientos de efectivo. ${USE_FILES}`);

  /** One cash response as movements, oldest first, whose balances follow one another, and whether
   * it says that more are left (undefined when it does not say). */
  function cashPart(body, start, end) {
    const data = isObject(body) && 'payload' in body ? body.payload?.data : body;
    const list = requireList(data?.flowList);
    const more = hasMore(firstPaging(body), list.length, 1);
    const rows = list.map((flow) => {
      const day = String(flow.operationDate ?? '').slice(0, 10);
      const after = units(flow.totalBalance);
      const size = Math.abs(units(flow.amount));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(after + size) || !['IN', 'OUT'].includes(flow.flowType))
        throw unproven('devolvió un movimiento sin fecha, importe o saldo');
      if (day < start || day > end) throw unproven('devolvió movimientos de otras fechas');
      return { flow, day, before: after - (flow.flowType === 'IN' ? size : -size), after };
    });
    const follows = (sorted) =>
      sorted.every((row, i) => !i || (sorted[i - 1].day <= row.day && sorted[i - 1].after === row.before));
    // MyInvestor lists them newest first.
    const sorted = [[...rows].reverse(), rows].find(follows);
    if (!sorted) throw unproven('devolvió saldos que no encadenan');
    // Empty lists have only been seen with both balances at 0, so theirs prove nothing.
    if (sorted.length)
      for (const [name, value] of [['startBalance', sorted[0].before], ['endBalance', sorted.at(-1).after]])
        if (data[name] != null && units(data[name]) !== value) throw unproven('devolvió un saldo que no cuadra con sus movimientos');
    return { data, rows: sorted, more };
  }

  /**
   * Every cash movement of an account over [from, to], newest first, with its first and last balance.
   * MyInvestor answers with the oldest movements of the range up to a limit, so a list that says it
   * has more, or that reaches the known limit, goes on from its last day: that day is read again
   * whole, because the cut may fall in the middle of it. Nothing is ever removed for being equal to
   * another movement. The read fails unless every balance follows from the one before, also from one
   * answer to the next, and what was left out turns up where it should.
   *
   * `read(start, end)` fetches one response body; `onMore(said)` is told that another is needed and
   * whether MyInvestor said so itself.
   */
  async function readCash({ from, to, read, onMore = () => {}, signal }) {
    const recent = shift(to, 1 - RECENT_DAYS);
    const ranges = from < recent ? [[from, shift(recent, -1)], [recent, to]] : [[from, to]];
    const all = [];
    let empty = null;
    const add = (rows) => {
      if (rows.length && all.length && all.at(-1).after !== rows[0].before)
        throw unproven('devolvió dos tramos cuyos saldos no encadenan');
      all.push(...rows);
    };
    for (const [first, end] of ranges) {
      let start = first;
      let left = null;
      for (let count = 1; ; count += 1) {
        if (signal?.aborted) throw signal.reason ?? new Error('Lectura cancelada.');
        const { data, rows, more } = cashPart(await read(start, end), start, end);
        if (left) {
          const same = left.rows.every(({ day, before, after }, i) => rows[i]?.day === day && rows[i].before === before && rows[i].after === after);
          if (!same) throw unproven('devolvió datos distintos al pedir dos veces el mismo día');
          // Nothing new after the cut: what is missing is somewhere else.
          if (rows.length === left.rows.length && left.more !== false) throw unproven('cortó la lista y no devuelve el resto');
        }
        if (!more && rows.length < CASH_LIMIT) {
          if (!rows.length) empty = data;
          add(rows);
          break;
        }
        const last = rows.at(-1)?.day;
        if (!last || last === start || count >= MAX_PAGES) throw unproven('no devuelve completo el efectivo de un mismo día');
        onMore(more === true);
        add(rows.filter((row) => row.day < last));
        left = { rows: rows.filter((row) => row.day === last), more };
        start = last;
      }
    }
    const [opening, closing] = all.length
      ? [all[0].before / 10_000, all.at(-1).after / 10_000]
      : [empty?.startBalance, empty?.endBalance];
    return { flows: all.map((row) => row.flow).reverse(), startBalance: opening, endBalance: closing };
  }

  /** Validates the account lists before reading orders or movements. Version 2 groups multiple
   * securities and cash accounts separately under `accounts[]`, so multiple accounts are allowed;
   * empty lists, missing identifiers, invalid currencies or duplicated account ids still fail. */
  function checkAccounts(securities, cash) {
    if (!securities.length && !cash.length) throw new Error('MyInvestor no devolvió ninguna cuenta.');
    if (!securities.every((item) => item.accountId) || !cash.every((item) => item.accountUuid))
      throw new Error('MyInvestor devolvió una cuenta sin identificador.');
    if (!cash.every((item) => /^[A-Z]{3}$/.test(item.currency)))
      throw new Error('MyInvestor devolvió una cuenta de efectivo sin divisa.');
    const distinctSec = new Set(securities.map((item) => String(item.accountId))).size === securities.length;
    const distinctCash = new Set(cash.map((item) => String(item.accountUuid))).size === cash.length;
    if (!distinctSec || !distinctCash)
      throw new Error('MyInvestor devolvió cuentas duplicadas con el mismo identificador.');
  }

  return { dateWindows, readWindows, readPages, requireList, readCash, checkAccounts, RECENT_DAYS, USE_FILES };
})();
