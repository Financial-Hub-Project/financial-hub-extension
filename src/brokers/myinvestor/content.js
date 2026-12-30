// MyInvestor adapter (v2). Runs on newapp.myinvestor.es. When the user asks (through the service
// worker), it reads the account(s) through MyInvestor's own API with the session this page already
// holds, and sends a version 2 multi-account bundle for Financial Hub back to the service worker.
// The token never leaves this page: only the bundle (orders, cash movements, optional positions)
// and progress lines are sent.

const API = 'https://api.myinvestor.es';
const FORMAT = 'financial-hub/myinvestor-api';
const DAY_MS = 86_400_000;
const SIGNATURE_POLL_MS = 3000;
// The popup tells the user they have 5 minutes (signaturePrompt in run.js).
const SIGNATURE_TIMEOUT_MS = 5 * 60 * 1000;
/** Limit for one request, body included: without it a stalled one would leave the read going on forever. */
const REQUEST_TIMEOUT_MS = 60_000;
/** Bounded retries for transient network errors, 429 and 5xx on idempotent GET calls. */
const RETRY_DELAYS_MS = [400, 1200];
/** Approvals on the phone that one cash account may ask for. One is known to cover its first request;
 * whether it covers the following ones is not, and asking for more is the user's call. */
const MAX_SIGNATURES = 1;
const { checkAccounts, dateWindows, readCash, readPages, readWindows, requireList, RECENT_DAYS, USE_FILES } = globalThis.fhLists;

class CancelledError extends Error {
  constructor() {
    super('Lectura cancelada.');
    this.name = 'CancelledError';
    this.cancelled = true;
  }
}

class SessionError extends Error {}

const checkCancelled = (signal) => {
  if (signal?.aborted) throw new CancelledError();
};

const daysBetween = (from, to) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

const isFiniteNumber = (value) =>
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value));

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function linkAbort(runSignal, timeoutSignal) {
  if (!runSignal || typeof AbortController === 'undefined') {
    return { signal: timeoutSignal, cleanup() {} };
  }
  const controller = new AbortController();
  const abortFrom = (source) => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  if (runSignal.aborted) abortFrom(runSignal);
  else if (timeoutSignal.aborted) abortFrom(timeoutSignal);
  const onRun = () => abortFrom(runSignal);
  const onTimeout = () => abortFrom(timeoutSignal);
  runSignal.addEventListener('abort', onRun, { once: true });
  timeoutSignal.addEventListener('abort', onTimeout, { once: true });
  return {
    signal: controller.signal,
    cleanup() {
      runSignal.removeEventListener('abort', onRun);
      timeoutSignal.removeEventListener('abort', onTimeout);
    },
  };
}

function token() {
  const raw = localStorage.getItem('myinvestor-app:TOKEN');
  if (!raw) throw new Error('Inicia sesión en MyInvestor en esta pestaña y vuelve a intentarlo.');
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : raw;
  } catch {
    return raw;
  }
}

function headers(extra = {}) {
  const set = { Authorization: `Bearer ${token()}`, Accept: 'application/json', ...extra };
  const { fhDevice, fhApp } = document.documentElement.dataset;
  if (fhDevice) set['x-device-id'] = fhDevice;
  if (fhApp) set['x-myinvestor-app'] = fhApp;
  return set;
}

/** A path fit for an error message (it ends up in public failure reports): ids become `{id}`. */
const endpoint = (path) =>
  path
    .split('?')[0]
    .split('/')
    .map((part) => (part.length >= 6 && /\d/.test(part) ? '{id}' : part))
    .join('/');

async function call(path, init = {}, runSignal = null) {
  checkCancelled(runSignal);
  const { retry = true, ...fetchInit } = init;
  const method = String(fetchInit.method ?? 'GET').toUpperCase();
  const maxRetries = retry && method === 'GET' ? RETRY_DELAYS_MS.length : 0;

  for (let attempt = 0; ; attempt += 1) {
    checkCancelled(runSignal);
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const linked = linkAbort(runSignal, timeoutSignal);
    const translateAbort = (error) => {
      if (runSignal?.aborted) return new CancelledError();
      if (timeoutSignal.aborted) return new Error(`MyInvestor no respondió a tiempo en ${endpoint(path)}. Vuelve a intentarlo.`);
      return error;
    };

    let response;
    try {
      response = await fetch(`${API}${path}`, { ...fetchInit, headers: headers(fetchInit.headers), signal: linked.signal });
    } catch (error) {
      linked.cleanup();
      if (runSignal?.aborted || timeoutSignal.aborted) throw translateAbort(error);
      if (attempt < maxRetries) {
        await sleep(RETRY_DELAYS_MS[attempt], runSignal);
        continue;
      }
      throw error;
    }

    if (response.status === 401) {
      linked.cleanup();
      throw new SessionError('La sesión de MyInvestor ha caducado. Recarga la página y vuelve a intentarlo.');
    }

    if (attempt < maxRetries && (response.status === 429 || (response.status >= 500 && response.status <= 599))) {
      linked.cleanup();
      await sleep(RETRY_DELAYS_MS[attempt], runSignal);
      continue;
    }

    let body = null;
    try {
      body = await response.json();
    } catch (error) {
      linked.cleanup();
      if (runSignal?.aborted || timeoutSignal.aborted) throw translateAbort(error);
      // An empty or non-JSON body is reported by status below.
      return { status: response.status, body: null, data: null };
    }
    linked.cleanup();
    return { status: response.status, body, data: body && body.payload ? body.payload.data : body };
  }
}

async function get(path, runSignal) {
  const { status, data } = await call(path, {}, runSignal);
  if (status !== 200) throw new Error(`MyInvestor respondió ${status} en ${endpoint(path)}`);
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error(`MyInvestor devolvió una respuesta vacía o con otra forma en ${endpoint(path)}`);
  return data;
}

/** Every item of a list endpoint, following its pages when the response has them (lists.js). */
const list = (path, key, runSignal) =>
  readPages(
    async (page) => {
      const { status, body } = await call(
        page ? `${path}${path.includes('?') ? '&' : '?'}${page.key}=${page.value}` : path,
        {},
        runSignal,
      );
      if (status !== 200) throw new Error(`MyInvestor respondió ${status} en ${endpoint(path)}`);
      return body;
    },
    key,
    runSignal,
  );

/** Non-destructive probe for optional endpoints that may not exist for every user. */
async function probeOptional(fn, runSignal) {
  checkCancelled(runSignal);
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    if (error?.cancelled || runSignal?.aborted) throw new CancelledError();
    return { ok: false, value: null };
  }
}

/** Deterministic opaque account identifier (short SHA-256 hex) so raw ids/IBANs never enter the bundle. */
async function opaqueId(raw) {
  const input = `fh:myinvestor:${String(raw)}`;
  if (typeof crypto !== 'undefined' && crypto?.subtle && typeof TextEncoder !== 'undefined') {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `acc_${hex.slice(0, 12)}`;
  }
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const hex = ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')).slice(0, 12);
  return `acc_${hex}`;
}

/** Classifies an account into a fixed non-PII kind enum; raw labels/aliases are never stored. */
function classifyAccountKind(raw) {
  if (!raw || typeof raw !== 'object') return 'main';
  const hint = [
    raw.kind,
    raw.type,
    raw.accountType,
    raw.productType,
    raw.portfolioType,
    raw.subType,
    raw.category,
    raw.alias,
    raw.name,
    raw.description,
  ]
    .filter((value) => typeof value === 'string')
    .join(' ');
  if (raw.isManaged === true || raw.managedPortfolio === true || raw.roboadvisor === true) return 'managed_portfolio';
  if (/robo|managed|gestionad|indexad|cartera\s+metal|cartera\s+indie|cartera\s+rock|cartera\s+pop|cartera\s+heavy|cartera\s+classic/i.test(hint))
    return 'managed_portfolio';
  if (/credit|cr[eé]dito|loan|pr[eé]stamo|pignor/i.test(hint)) return 'credit';
  if (
    /joint|cotitular|compartid|co_holder/i.test(hint) ||
    (Array.isArray(raw.holders) && raw.holders.length > 1) ||
    (typeof raw.numberOfHolders === 'number' && raw.numberOfHolders > 1)
  )
    return 'joint';
  if (/saving|ahorro|remunerad|deposit|dep[oó]sito|hucha/i.test(hint)) return 'savings';
  return 'main';
}

const day = (date) => date.toISOString().slice(0, 10);

/** Keeps only the named fields: the bundle carries what Financial Hub reads and nothing else
 * (no account numbers, no holder's id). */
const pick = (object, keys) =>
  object ? Object.fromEntries(keys.filter((key) => key in object).map((key) => [key, object[key]])) : null;
const FUND_FIELDS = ['reference', 'isin', 'fundName', 'operationType', 'status', 'shares', 'market', 'currency'];
const EXECUTION_FIELDS = ['operationNumber', 'executionDate', 'executedShares', 'netAmountFundCurrency', 'netAmountEUR'];
const STOCK_FIELDS = ['id', 'status', 'operation', 'marketId'];
const STOCK_DETAIL_FIELDS = [
  'instrumentIsin', 'instrumentName', 'instrumentCurrency', 'executionDate', 'finishDate',
  'executedShares', 'netAmountCurrency', 'netAmountEUR',
];
const FLOW_FIELDS = [
  'operationDate', 'valueDate', 'operationType', 'concept', 'amount', 'flowType', 'currency',
  'totalBalance', 'operationRef',
];

/** Normalizes an optional positions payload into strict non-PII records, or null if unrecognizable. */
function normalizePositions(data, capturedAt) {
  const listData = Array.isArray(data)
    ? data
    : Array.isArray(data?.positions)
      ? data.positions
      : Array.isArray(data?.items)
        ? data.items
        : null;
  if (!listData) return null;
  const normalized = [];
  for (const item of listData) {
    if (!item || typeof item !== 'object') return null;
    const isin = item.isin ?? item.instrumentIsin ?? item.fundIsin ?? item.assetIsin;
    const shares = item.shares ?? item.quantity ?? item.units ?? item.titles;
    if (typeof isin !== 'string' || !isin.length || !isFiniteNumber(shares)) return null;
    const marketValue = item.marketValue ?? item.valuation ?? item.currentValue ?? item.amountEUR ?? item.amount ?? null;
    const currency = item.currency ?? item.instrumentCurrency ?? 'EUR';
    const asOf = item.asOf ?? item.valuationDate ?? item.navDate ?? item.date ?? capturedAt;
    const entry = { isin, shares };
    if (isFiniteNumber(marketValue)) entry.marketValue = marketValue;
    if (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) entry.currency = currency;
    if (typeof asOf === 'string' && /^\d{4}-\d{2}-\d{2}/.test(asOf)) entry.asOf = asOf;
    normalized.push(entry);
  }
  return normalized;
}

/** Sends a signature request to the phone and waits until the user approves it there. */
async function approve(id, log, { index, total, signal }) {
  if (!document.documentElement.dataset.fhDevice)
    throw new Error('Navega un momento por MyInvestor y vuelve a intentarlo (falta el dispositivo).');
  const sent = await call(`/signature/api/v3/signature/${id}?method=INAPP`, { method: 'POST' }, signal);
  if (sent.status !== 200) throw new Error('MyInvestor no pudo enviar la firma al móvil');
  // MyInvestor does not always notify the phone: the service worker tells the user to open the app.
  const suffix = total > 1 ? ` (cuenta ${index}/${total})` : '';
  log(`Esperando firma en tu móvil${suffix}…`, { signature: true, phase: 'signature', current: index, total });
  const deadline = Date.now() + SIGNATURE_TIMEOUT_MS;
  for (;;) {
    await sleep(SIGNATURE_POLL_MS, signal);
    const state = await call(`/signature/api/v3/signature?signatureRequestId=${id}`, {}, signal);
    const status = state.data?.status;
    if (status === 'COMPLETE') {
      log(`Firma aprobada: leyendo los movimientos${suffix}…`, { phase: 'cash', current: index, total });
      return;
    }
    if (status && /REJECT|CANCEL|EXPIRE|ERROR/i.test(status))
      throw new Error('La firma se rechazó o caducó.');
    if (Date.now() > deadline) throw new Error('No se aprobó la firma a tiempo.');
  }
}

/**
 * Reads the cash movements of one account, one range per call. Within the last 90 days MyInvestor
 * answers at once; an older range needs the user's approval in the MyInvestor app (PSD2): the
 * request is sent to the phone, approved there, and repeated with its signature id. That id is
 * tried on the account's next ranges too. `used` counts requests and approvals.
 */
function cashReader(accountUuid, to, log, used, step) {
  const { signal } = step;
  let signature = null;
  let approvals = 0;

  /** A later range with the signature already approved, or null when MyInvestor does not take it. */
  const reuse = async (path) => {
    try {
      const answer = await call(path, { headers: { 'x-signature-id': signature } }, signal);
      return answer.status === 202 || (answer.status >= 400 && answer.status < 500) ? null : answer;
    } catch (error) {
      if (error instanceof SessionError) return null;
      throw error;
    }
  };

  return async (start, end) => {
    const path = `/account/api/v3/account/${accountUuid}/flows?dateFrom=${start}&dateTo=${end}`;
    used.requests += 1;
    const old = daysBetween(start, to) > RECENT_DAYS - 1;
    const answer = (old && signature && (await reuse(path))) || (await call(path, {}, signal));
    if (answer.status === 200) return answer.body;
    const id = answer.data?.signatureRequestId;
    if (answer.status !== 202 || !id) throw new Error(`MyInvestor respondió ${answer.status} al pedir los movimientos`);
    if (approvals >= MAX_SIGNATURES)
      throw new Error(`MyInvestor pide otra firma para leer el resto del efectivo y la lectura se ha parado para no dejarlo a medias. ${USE_FILES}`);
    await approve(id, log, step);
    approvals += 1;
    used.approvals += 1;
    signature = id;
    const signed = await call(path, { headers: { 'x-signature-id': id } }, signal);
    if (signed.status !== 200) throw new Error('MyInvestor no devolvió los movimientos firmados');
    return signed.body;
  };
}

/** Matches a cash account to an existing securities account entry, or returns null for standalone. */
function findTargetAccount(cashAccount, cashKind, secEntries) {
  if (!secEntries.length) return null;
  const linkedId =
    cashAccount.securitiesAccountId ?? cashAccount.linkedSecuritiesAccountId ?? cashAccount.relatedAccountId ?? null;
  if (linkedId != null) {
    const direct = secEntries.find((entry) => String(entry.rawAccountId) === String(linkedId));
    if (direct) return direct.account;
  }
  const byCashRef = secEntries.find(
    (entry) =>
      (entry.rawCashUuid && String(entry.rawCashUuid) === String(cashAccount.accountUuid)) ||
      (entry.rawCashId && cashAccount.accountId && String(entry.rawCashId) === String(cashAccount.accountId)),
  );
  if (byCashRef) return byCashRef.account;

  if (secEntries.length === 1) {
    const single = secEntries[0].account;
    const sameCurrencyExists = single.cash.some((item) => item.currency === cashAccount.currency);
    const compatibleKind = cashKind === 'main' || cashKind === single.kind;
    if (!sameCurrencyExists && compatibleKind) return single;
  }
  return null;
}

const orderReference = (order) => order.reference;
const orderId = (order) => order.id;
const fundOrdersOf = (account, signal) => (start, end) =>
  list(`/cperf-server/api/v3/securities-accounts/${account.accountId}/orders?dateFrom=${start}&dateTo=${end}`, orderReference, signal);
const stockOrdersOf = (account, signal) => (start, end) =>
  list(`/broker/v2/stock-orders?stockAccountId=${account.accountId}&type=ALL&dateFrom=${start}&dateTo=${end}`, orderId, signal);

/** Fails fast, before the long part, when the cash movements will need a signature and the device
 * header was not captured yet. */
function checkDevice(from, to) {
  if (daysBetween(from, to) > RECENT_DAYS - 1 && !document.documentElement.dataset.fhDevice) {
    throw new Error(
      'Para leer más de 90 días hace falta aprobar una firma en tu móvil. Navega un momento por MyInvestor y vuelve a intentarlo (falta el dispositivo).',
    );
  }
}

const ORDER_KINDS = {
  funds: { name: 'fondos', read: fundOrdersOf, key: orderReference },
  stocks: { name: 'acciones', read: stockOrdersOf, key: orderId },
};

/** The first kind of order in `history` with any completed between `history.from` and the day
 * before `from`, with the ones found in that account, or null. Order lists need no signature,
 * whatever their dates. An order whose state is unknown stops the read. */
async function olderOrders(securities, history, from, log, signal) {
  const until = day(new Date(Date.parse(`${from}T00:00:00Z`) - DAY_MS));
  for (const family of history.families) {
    const kind = ORDER_KINDS[family];
    log(`Comprobando si hay órdenes de ${kind.name} anteriores…`, { phase: 'history' });
    for (const account of securities) {
      checkCancelled(signal);
      const orders = await readWindows({
        from: history.from,
        to: until,
        key: kind.key,
        signal,
        read: kind.read(account, signal),
      });
      if (orders.some((order) => typeof order.status !== 'string' || !order.status))
        throw new Error('MyInvestor devolvió una orden sin estado: no se puede saber si falta en la cartera.');
      const found = orders.filter((order) => order.status === 'COMPLETE').map((order) => String(kind.key(order)));
      if (found.length) return { ...kind, family, accountId: account.accountId, found };
    }
  }
  return null;
}

/** Fails when the read of a kind of order lacks a completed one that was already seen. */
function checkStillThere(older, family, account, orders) {
  if (older?.family !== family || older.accountId !== account.accountId) return;
  const completed = new Set(orders.filter((order) => order.status === 'COMPLETE').map((order) => String(older.key(order))));
  if (!older.found.every((id) => completed.has(id)))
    throw new Error('MyInvestor dejó de devolver una orden que acababa de mostrar. Vuelve a intentarlo.');
}

async function collect({ from: asked, to, history }, log, signal) {
  let from = asked;
  checkCancelled(signal);
  checkDevice(from, to);

  log('Leyendo cuentas…', { phase: 'accounts' });
  const securities = await list('/cperf-server/api/v2/securities-accounts/self-basic', undefined, signal);
  const cashAccounts = await list('/cperf-server/api/v2/cash-accounts/self', undefined, signal);
  checkAccounts(securities, cashAccounts);

  // The portfolio never imported these kinds of order: if the account has older ones, the range
  // asked for would leave them out, and they need their cash movements too.
  const older = history ? await olderOrders(securities, history, from, log, signal) : null;
  if (older) {
    from = history.from;
    log(
      `Hay órdenes de ${older.name} anteriores que esta cartera no tiene: se lee todo el historial y MyInvestor pedirá tu firma.`,
      { phase: 'history' },
    );
    checkDevice(from, to);
  }

  const capturedAt = new Date().toISOString();
  const probed = { positions: false, managedPortfolios: false, pensionPlans: false };
  const accounts = [];
  const secEntries = [];
  const windows = dateWindows(from, to).length;
  if (windows > 1) log(`Leyendo las órdenes en ${windows} tramos de un año…`, { phase: 'windows' });

  let totalFundOrders = 0;
  let totalStockOrders = 0;

  for (const [secIndex, account] of securities.entries()) {
    checkCancelled(signal);
    const kind = classifyAccountKind(account);
    if (kind === 'managed_portfolio') probed.managedPortfolios = true;
    const fundOrders = [];
    const stockOrders = [];

    const funds = await readWindows({
      from,
      to,
      key: orderReference,
      same: ['isin', 'operationType', 'currency'],
      exact: ['shares'],
      signal,
      read: fundOrdersOf(account, signal),
    });
    checkStillThere(older, 'funds', account, funds);

    for (let i = 0; i < funds.length; i += 1) {
      checkCancelled(signal);
      if (i === 0 || i === funds.length - 1 || funds.length <= 10 || (i + 1) % 5 === 0) {
        log(`Órdenes de fondos (${i + 1}/${funds.length})…`, {
          phase: `funds:${secIndex}`,
          current: i + 1,
          total: funds.length,
          replace: i > 0,
        });
      }
      const order = funds[i];
      const detail =
        order.status === 'COMPLETE'
          ? await get(`/cperf-server/api/v2/securities-accounts/${account.accountId}/orders/${order.reference}`, signal)
          : null;
      const executions = detail && requireList(detail.relatedOperations);
      if (executions && !executions.length)
        throw new Error('MyInvestor devolvió una orden completada sin su ejecución.');
      fundOrders.push({
        ...pick(order, FUND_FIELDS),
        detail: executions && { relatedOperations: executions.map((item) => pick(item, EXECUTION_FIELDS)) },
      });
    }

    const stocks = await readWindows({
      from,
      to,
      key: orderId,
      same: ['operation', 'marketId'],
      signal,
      read: stockOrdersOf(account, signal),
    });
    checkStillThere(older, 'stocks', account, stocks);

    for (let i = 0; i < stocks.length; i += 1) {
      checkCancelled(signal);
      if (i === 0 || i === stocks.length - 1 || stocks.length <= 10 || (i + 1) % 5 === 0) {
        log(`Órdenes de acciones (${i + 1}/${stocks.length})…`, {
          phase: `stocks:${secIndex}`,
          current: i + 1,
          total: stocks.length,
          replace: i > 0,
        });
      }
      const order = stocks[i];
      const detail = order.status === 'COMPLETE' ? await get(`/broker/v2/stock-orders/${order.id}`, signal) : null;
      stockOrders.push({ ...pick(order, STOCK_FIELDS), detail: pick(detail, STOCK_DETAIL_FIELDS) });
    }

    totalFundOrders += fundOrders.length;
    totalStockOrders += stockOrders.length;

    const entry = {
      id: await opaqueId(account.accountId),
      kind,
      fundOrders,
      stockOrders,
      cash: [],
    };

    const posProbe = await probeOptional(async () => {
      const res = await call(`/cperf-server/api/v2/securities-accounts/${account.accountId}/positions`, { retry: false }, signal);
      if (res.status !== 200) return null;
      return normalizePositions(res.data, capturedAt);
    }, signal);
    if (posProbe.ok && Array.isArray(posProbe.value)) {
      probed.positions = true;
      entry.positions = posProbe.value;
    }

    accounts.push(entry);
    secEntries.push({
      rawAccountId: account.accountId,
      rawCashUuid: account.cashAccountUuid ?? null,
      rawCashId: account.cashAccountId ?? null,
      account: entry,
    });
  }

  log(`${totalFundOrders} órdenes de fondos y ${totalStockOrders} de acciones leídas.`, { phase: 'orders-done' });

  let totalFlows = 0;
  const used = { requests: 0, approvals: 0 };
  for (let i = 0; i < cashAccounts.length; i += 1) {
    checkCancelled(signal);
    const account = cashAccounts[i];
    log(`Movimientos de efectivo (cuenta ${i + 1}/${cashAccounts.length})…`, {
      phase: 'cash',
      current: i + 1,
      total: cashAccounts.length,
    });
    const step = { index: i + 1, total: cashAccounts.length, signal };
    const { flows, startBalance, endBalance } = await readCash({
      from,
      to,
      signal,
      read: cashReader(account.accountUuid, to, log, used, step),
      onMore: (said) =>
        log(
          said
            ? 'MyInvestor avisa de que hay más movimientos: leyendo los siguientes…'
            : 'La lista llega al máximo que devuelve MyInvestor: comprobando si hay más movimientos…',
          { phase: 'cash', current: i + 1, total: cashAccounts.length },
        ),
    });
    totalFlows += flows.length;

    const cashEntry = {
      currency: account.currency,
      flows: flows.map((flow) => pick(flow, FLOW_FIELDS)),
    };
    if (isFiniteNumber(startBalance)) cashEntry.startBalance = startBalance;
    if (isFiniteNumber(endBalance)) cashEntry.endBalance = endBalance;

    const cashKind = classifyAccountKind(account);
    const target = findTargetAccount(account, cashKind, secEntries);
    if (target) {
      target.cash.push(cashEntry);
    } else {
      accounts.push({
        id: await opaqueId(account.accountUuid),
        kind: cashKind,
        fundOrders: [],
        stockOrders: [],
        cash: [cashEntry],
      });
    }
  }
  log(`${totalFlows} movimientos de efectivo leídos (${used.requests} peticiones, ${used.approvals} firmas).`, { phase: 'cash-done' });

  // Non-destructive probes for managed portfolios and pension plans (never fail the read).
  if (!probed.managedPortfolios) {
    const managedProbe = await probeOptional(async () => {
      const res = await call('/cperf-server/api/v2/managed-portfolios/self', { retry: false }, signal);
      if (res.status !== 200 || !Array.isArray(res.data)) return null;
      return res.data;
    }, signal);
    if (managedProbe.ok && Array.isArray(managedProbe.value)) probed.managedPortfolios = true;
  }

  const pensionPlans = [];
  const pensionProbe = await probeOptional(async () => {
    const res = await call('/cperf-server/api/v2/pension-plans/self', { retry: false }, signal);
    if (res.status !== 200 || !Array.isArray(res.data)) return null;
    return res.data;
  }, signal);
  if (pensionProbe.ok && Array.isArray(pensionProbe.value)) {
    probed.pensionPlans = true;
    for (const plan of pensionProbe.value) {
      if (!plan || typeof plan !== 'object') continue;
      const rawId = plan.planId ?? plan.accountId ?? plan.id ?? plan.code;
      if (!rawId) continue;
      const item = { id: await opaqueId(`pension:${rawId}`) };
      if (typeof plan.isin === 'string') item.isin = plan.isin;
      if (isFiniteNumber(plan.shares ?? plan.units)) item.shares = plan.shares ?? plan.units;
      if (isFiniteNumber(plan.marketValue ?? plan.valuation)) item.marketValue = plan.marketValue ?? plan.valuation;
      if (typeof plan.currency === 'string' && /^[A-Z]{3}$/.test(plan.currency)) item.currency = plan.currency;
      pensionPlans.push(item);
    }
  }

  const bundle = {
    format: FORMAT,
    version: 2,
    capturedAt,
    range: { from, to },
    accounts,
    probed,
  };
  if (pensionPlans.length) bundle.pensionPlans = pensionPlans;
  return bundle;
}

/** The read in progress in this tab, if any: there is only ever one. */
let current = null;
const isDay = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

/** Sends the result to the service worker, which wakes up for it even if Chrome had stopped it
 * while the user approved the signature. The popup may be closed by then. */
async function send(result) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await chrome.runtime.sendMessage(result);
    } catch (error) {
      if (attempt === 3) return console.error('Financial Hub: the result of the read could not be sent', error);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

// The service worker asks for a read with `collect` and gets an answer at once; the result comes
// later as a `collected` message. `collect-status` tells whether that read is still going on here,
// and `collect-cancel` aborts fetches and signature polling immediately.
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type === 'collect-status') {
    reply({ runId: current?.runId ?? null });
    return false;
  }
  if (message?.type === 'collect-cancel') {
    if (current && (!message.runId || current.runId === message.runId)) {
      current.controller?.abort(new CancelledError());
      reply({ ok: true });
    } else {
      reply({ ok: false });
    }
    return false;
  }
  if (message?.type !== 'collect' || typeof message.runId !== 'string') return false;
  if (current) {
    reply({ ok: false, busy: true });
    return false;
  }
  const { runId } = message;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  current = { runId, controller };
  reply({ ok: true });
  const lines = [];
  let lastPhase = null;
  const log = (line, { signature = false, phase = null, current: stepCurrent = null, total = null, replace = false } = {}) => {
    if (replace && phase && phase === lastPhase && lines.length > 0) lines[lines.length - 1] = line;
    else lines.push(line);
    lastPhase = phase;
    chrome.runtime
      .sendMessage({ type: 'progress', runId, line, signature, phase, current: stepCurrent, total, replace })
      .catch(() => {});
  };
  const to = isDay(message.to) ? message.to : day(new Date());
  const from = isDay(message.from) ? message.from : day(new Date(Date.now() - 89 * DAY_MS));
  const families = Object.keys(ORDER_KINDS).filter((name) => message.history?.families?.includes(name));
  const history = families.length && isDay(message.history.from) && message.history.from < from ? { from: message.history.from, families } : null;
  collect({ from, to, history }, log, controller?.signal ?? null)
    .then((bundle) => ({ type: 'collected', runId, ok: true, bundle: JSON.stringify(bundle), lines }))
    .catch((error) =>
      error?.cancelled
        ? { type: 'collected', runId, ok: false, cancelled: true, error: 'Lectura cancelada.', lines }
        : { type: 'collected', runId, ok: false, error: String(error.message ?? error), lines },
    )
    // The read counts as going on until the service worker has the result.
    .then(send)
    .finally(() => {
      current = null;
    });
  return false;
});
