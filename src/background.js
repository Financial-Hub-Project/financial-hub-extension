// The service worker. It starts a read in the broker's tab, keeps its progress and result in
// session storage (the popup only shows them, so it can close at any moment), validates the
// bundle the adapter sends back and delivers it to Financial Hub — directly through the
// authenticated bridge when a Financial Hub tab is open and signed in, or falling back to
// `/carteras/importar`. Every step is a short message handler: nothing waits here for minutes,
// and a new message wakes the worker up even if Chrome had stopped it.
//
// Session storage (cleared when the browser closes) holds only each broker's read state with its
// messages and a validated bundle until Financial Hub or the popup takes it. Nothing about a read
// outlives the session: Financial Hub knows up to which day each portfolio was imported.

import { canReach, hasAppAccess, startInOpenTabs, syncAppScript } from './access.js';
import { applyAnswer, statusAnswer, uploadAnswer } from './answers.js';
import { BROKERS, brokerById, brokerForUrl } from './brokers.js';
import { importUrl } from './modes.js';
import { failureReport } from './report.js';
import {
  APP_ORIGIN, DEFAULT_ORIGIN, FH_ORIGINS, fromImportPage, importOrigin, isImportUrl, localOrigin, originMatchPattern, originUrl, sameOrigin, siteName,
} from './origins.js';
import {
  applied, begin, cancelled, confirming, delivered, failed, handed, isConfirming, previewed, progressed, saved, settle, signaturePrompt,
  unconfirmed, waiting,
} from './run.js';
import { fetchVersionStatus, safeDownloadUrl, VERSION_CACHE_MS } from './version.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const runKey = (broker) => `run:${broker}`;
const VERSION_CACHE_KEY = 'versionCheck';
const ENTRY_KEY = 'entry';

/** The site that publishes versions: financial-hub.es, or the developer's local one when set. */
async function mainOrigin() {
  const { origin } = await chrome.storage.local.get({ origin: DEFAULT_ORIGIN });
  return localOrigin(origin) ? origin : DEFAULT_ORIGIN;
}

const siteOf = (url) => FH_ORIGINS.find((origin) => sameOrigin(url, origin)) ?? null;
const getTab = (tabId) => (Number.isInteger(tabId) ? chrome.tabs.get(tabId).catch(() => null) : null);

/** Remembers the tab the user comes from and its site: the last import page that asked for a read,
 * or the tab this extension opened on Financial Hub (`opened`), whose site is not known until that
 * opening ends (`origin` null). `hidden`: it ended on a page this extension may not see. */
const noteEntry = (tabId, origin, { opened = false, hidden = false } = {}) =>
  chrome.storage.session.set({ [ENTRY_KEY]: { tabId, origin, opened, hidden } });
const readEntry = async () => (await chrome.storage.session.get(ENTRY_KEY))[ENTRY_KEY] ?? null;

/** Follows the tab this extension opened only until that opening ends: where Financial Hub took it
 * is its site. Leaving that site later is the user's own browsing, and forgets the tab for good. */
async function followOpened(tabId, status, url) {
  const entry = await readEntry();
  if (!entry?.opened || entry.tabId !== tabId) return;
  const site = siteOf(url);
  if (entry.origin === null && !entry.hidden) {
    if (status !== 'complete') return;
    if (site) await noteEntry(tabId, site, { opened: true });
    else if (!url) await noteEntry(tabId, null, { opened: true, hidden: true });
    else await chrome.storage.session.remove(ENTRY_KEY);
  } else if (site !== entry.origin) await chrome.storage.session.remove(ENTRY_KEY);
}

/** Whether Financial Hub has just taken the user to app.financial-hub.es without this extension having
 * its permission: the tab it opened ended out of its sight, and financial-hub.es does redirect. Until
 * the site moves there, nothing leads here. */
async function sentToApp() {
  if (!(await readEntry())?.hidden || (await hasAppAccess())) return false;
  const answer = await fetch(`${DEFAULT_ORIGIN}/carteras`, { redirect: 'manual', credentials: 'omit', cache: 'no-store' }).catch(() => null);
  return answer?.type === 'opaqueredirect';
}

/** The permission of app.financial-hub.es was given or taken away, from the popup or from Chrome's own
 * pages. When given, the user comes from the tab where they were going to import. */
async function followAccess() {
  if (!(await syncAppScript())) return;
  const tabs = await startInOpenTabs();
  const entry = await readEntry();
  const importing = tabs.find((tab) => tab.active && isImportUrl(tab.url, APP_ORIGIN) && isBrokerImport(tab.url));
  const opened = tabs.find((tab) => entry?.hidden && tab.id === entry.tabId);
  if (opened) await noteEntry(opened.id, APP_ORIGIN, { opened: true });
  else if (importing) await noteEntry(importing.id, APP_ORIGIN);
}
const isBrokerImport = (url) =>
  BROKERS.some((broker) => broker.importBroker === new URL(url).searchParams.get('broker'));

/** The tab the user comes from, while it is still there: on that site's import page or, if this
 * extension opened it, on the site where that opening ended. */
async function entryTab() {
  const entry = await readEntry();
  if (!entry?.origin) return null;
  const { tabId, origin, opened } = entry;
  const tab = await getTab(tabId);
  return sameOrigin(tab?.url, origin) && (opened || isImportUrl(tab.url, origin)) ? { id: tabId, origin } : null;
}

/** Where a read started now goes: to the site the user comes from, by default financial-hub.es. */
async function chosenOrigin() {
  const main = await mainOrigin();
  return main === DEFAULT_ORIGIN ? ((await entryTab())?.origin ?? main) : main;
}

/** The site the popup is showing, or the one that applies now when it names none of ours. */
const shownOrigin = async (origin) =>
  FH_ORIGINS.includes(origin) && (await canReach(origin)) ? origin : chosenOrigin();

/** The site a read was started for: every later step of it stays there. */
const originOf = (run) => importOrigin(run.origin);

/** Messages are handled one at a time, so two of them never update the same read at once. */
let queue = Promise.resolve();
function serial(task) {
  const next = queue.then(task);
  queue = next.catch(() => {});
  return next;
}

const readRun = async (broker) => (await chrome.storage.session.get(runKey(broker)))[runKey(broker)] ?? null;

/** What the icon says while a read waits for the user: the broker does not always notify the phone,
 * a read on hold opens nothing, and the popup may be closed. */
const badgeOf = (run, name) => (signaturePrompt(run, name) ? 'FIRMA' : run?.status === 'waiting' && run.hold ? 'ABRE' : '');

/** Saves a read and updates the icon's badge when what it waits for changes. */
async function writeRun(run) {
  const before = await readRun(run.broker);
  await chrome.storage.session.set({ [runKey(run.broker)]: run });
  const name = brokerById(run.broker)?.name ?? run.broker;
  const badge = badgeOf(run, name);
  if (badge === badgeOf(before, name)) return;
  await announce(badge).catch(() => {});
}

/** The action badge, visible with the popup closed, or its removal. */
async function announce(text) {
  await chrome.action.setBadgeText({ text });
  if (text) await chrome.action.setBadgeBackgroundColor({ color: '#b45309' });
}

/** A failed read with its failure report, which carries no values (report.js): the invalid
 * bundle, if any, is only described there and never stored. */
const fail = (run, error, bundle) => {
  const next = failed(run, error, Date.now());
  return { ...next, report: failureReport({ broker: run.broker, step: run.purpose, error: next.error, bundle }) };
};

/** Whether the read is still going on in its tab (closing or reloading the tab ends it). A tab
 * that does not answer in time (frozen in the background) is left to its read, so the queue of
 * messages never waits on it. */
const PING_MS = 2000;
function alive(run) {
  const ping = chrome.tabs
    .sendMessage(run.tabId, { type: 'collect-status' })
    .then((answer) => answer?.runId === run.id, () => false);
  return Promise.race([ping, new Promise((resolve) => setTimeout(resolve, PING_MS, true))]);
}

/** The broker's last read, marked failed if it ended without sending its result. */
async function current(broker) {
  const run = await readRun(broker);
  if (run?.status !== 'running' || (await alive(run))) return run;
  const ended = fail(run, 'La lectura se interrumpió porque se cerró o recargó la pestaña del bróker. Vuelve a intentarlo.');
  await writeRun(ended);
  return ended;
}

/** The open tabs of a Financial Hub site. */
async function fhTabs(origin) {
  if (!chrome.tabs.query) return [];
  const tabs = await chrome.tabs.query({ url: originMatchPattern(origin) });
  return (tabs ?? []).filter((tab) => Number.isInteger(tab?.id) && sameOrigin(tab.url, origin));
}

const preferredTab = (tabs) =>
  tabs.find((tab) => tab.active) ??
  tabs.find((tab) => typeof tab.url === 'string' && tab.url.includes('/carteras')) ??
  tabs[0] ??
  null;

/** Finds an open tab of a Financial Hub site so we reuse it instead of opening duplicates: first
 * the one the user comes from. */
async function findFhTab(origin) {
  const [tabs, entry] = [await fhTabs(origin), await entryTab()];
  return tabs.find((tab) => tab.id === entry?.id) ?? preferredTab(tabs);
}

/** Brings a tab to the front, loading `url` in it when given (the same URL reloads it). */
async function focusTab(tab, url) {
  await chrome.tabs.update(tab.id, url ? { active: true, url } : { active: true });
  if (tab.windowId != null && chrome.windows?.update) {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  return tab;
}

/** The tab a read was started from, or null once it was closed or left the site. No other tab ever
 * takes its place: it could be a different person's session, or another task. */
async function tabOfRead(run) {
  const tab = await getTab(run.fhTabId);
  return tab && sameOrigin(tab.url, originOf(run)) ? tab : null;
}

/**
 * Shows `url` of a read: in its own tab when that one is free, else in a new one. A tab on the
 * import page is never free: it may hold a file the user has not uploaded yet.
 */
async function showForRead(run, url) {
  const own = await tabOfRead(run);
  if (own && (own.url === url || !isImportUrl(own.url, originOf(run)))) return focusTab(own, own.url === url ? undefined : url);
  const shown = (await fhTabs(originOf(run))).find((tab) => tab.url === url);
  return shown ? focusTab(shown) : chrome.tabs.create({ url });
}

/** The import page for a waiting read: its broker, its mode and the portfolio its dates are for. */
const deliveryUrl = (origin, run) =>
  importUrl(origin, brokerById(run.broker).importBroker, run.mode, run.portfolioId);

/** Whether an import page address leads to the same destination as the read. */
function sameDestination(url, origin, run) {
  const { searchParams: page } = new URL(url);
  const { searchParams: read } = new URL(deliveryUrl(origin, run));
  return !page.has('sesion') && ['modo', 'cartera'].every((key) => page.get(key) === read.get(key));
}

/**
 * Loads the import page for a waiting read and remembers its tab, the only one that may take the
 * bundle: the read's own one, or a new one. The page asks for it only when it loads, so its own tab
 * is loaded again and any other tab is left alone.
 */
async function openImportPage(origin, run) {
  const url = deliveryUrl(origin, run);
  const tabs = await fhTabs(origin);
  const own = tabs.find((tab) => tab.id === run.deliveryTabId && isImportUrl(tab.url, origin) && sameDestination(tab.url, origin, run));
  const start = tabs.find((tab) => tab.id === run.fhTabId && !isImportUrl(tab.url, origin));
  const target = own ?? start;
  const tab = target ? await focusTab(target, url) : await chrome.tabs.create({ url });
  // From here on this is the read's tab, also when the user opened it for a read on hold.
  await writeRun({ ...run, deliveryTabId: tab.id, hold: null });
}

/**
 * Hands a finished read to an import page without asking only where that surprises nobody: in the
 * tab it was started from, looked at again now because it may have been closed at any moment, or in
 * a new one when none was open at the start. Otherwise the bundle is kept and nothing is opened:
 * the user decides from the popup.
 */
async function deliverByPage(run, pending) {
  const origin = originOf(run);
  const hold = async (reason) => writeRun(waiting({ ...run, hold: reason }, pending.bundle, Date.now()));
  if (!Number.isInteger(run.fhTabId)) {
    try {
      await writeRun(pending);
      await openImportPage(origin, pending);
    } catch (error) {
      await writeRun(fail(run, `No se pudo abrir Financial Hub: ${error?.message ?? error}`));
    }
    return;
  }
  if (!(await canReach(origin))) return hold('access');
  const start = await tabOfRead(run);
  if (!start) return hold('closed');
  // An open import may hold files the user chose: loading it again would drop them.
  if (isImportUrl(start.url, origin)) return hold('importing');
  try {
    // Before loading the page: it asks for the bundle as soon as it opens.
    await writeRun({ ...pending, deliveryTabId: start.id });
    await focusTab(start, deliveryUrl(origin, run));
  } catch {
    await hold('closed');
  }
}

/** The waiting read that a message from its own import page is about, or null. */
async function readOfPage(sender, matches) {
  for (const broker of BROKERS) {
    const run = await readRun(broker.id);
    if (run?.status !== 'waiting' || !matches(run, broker)) continue;
    const origin = originOf(run);
    if (!(await canReach(origin))) return null;
    return fromImportPage(sender, origin) && run.deliveryTabId === sender.tab.id && sameDestination(sender.url, origin, run) ? { run, broker } : null;
  }
  return null;
}

/** Sends a bridge request to an open tab of a Financial Hub site, which refuses it if it is no
 * longer there, and normalizes its response. `unknown`: it was sent and nobody said how it ended (the
 * tab was closed or reloaded, it took too long, or the page itself cannot tell). */
async function bridgeCall(tabId, origin, action, payload = {}) {
  try {
    const answer = await chrome.tabs.sendMessage(tabId, { type: 'fh-bridge', origin, action, payload });
    if (!answer || answer.ok === false || (answer.ok === undefined && answer.error)) {
      const unknown = !answer || answer.silent === true || answer.errorCode === 'OUTCOME_UNKNOWN';
      return { ok: false, unknown, error: answer?.error ?? 'No se pudo conectar con Financial Hub.' };
    }
    const data = answer.data && typeof answer.data === 'object' ? answer.data : answer;
    return { ok: true, data };
  } catch (error) {
    const text = String(error?.message ?? error);
    // Only this one means that no script was there to take it.
    return { ok: false, unknown: !text.includes('Receiving end does not exist'), error: text };
  }
}

/** Chrome stops this worker after 30 seconds without a call to its APIs, and with the popup closed
 * nobody else would hear how `work` ends. */
async function awake(work) {
  const beat = setInterval(() => void chrome.runtime.getPlatformInfo(), 20_000);
  try {
    return await work;
  } finally {
    clearInterval(beat);
  }
}

/** The kinds of order whose older history the adapter has to look into first (modes.js), or null. */
function orderHistory({ from, history }) {
  const families = ['funds', 'stocks'].filter((name) => history?.families?.includes?.(name));
  return families.length && DAY.test(history.from ?? '') && history.from < from ? { from: history.from, families } : null;
}

/** The broker whose adapter sent a message from a tab. */
const tabBroker = (sender) => (sender.tab ? brokerForUrl(sender.url) : null);

/** Cached version check against `<origin>/extension/version.json` (fails open on network error). */
async function readVersionStatus({ force = false } = {}) {
  const currentVersion = chrome.runtime.getManifest?.()?.version ?? '';
  const origin = await mainOrigin();
  const now = Date.now();
  if (!force) {
    const cached = (await chrome.storage.session.get(VERSION_CACHE_KEY))[VERSION_CACHE_KEY];
    if (
      cached &&
      cached.origin === origin &&
      cached.currentVersion === currentVersion &&
      now - cached.checkedAt < VERSION_CACHE_MS
    ) {
      return cached.result;
    }
  }
  const result = await fetchVersionStatus({ origin, currentVersion });
  if (result.status !== 'unknown') {
    await chrome.storage.session
      .set({ [VERSION_CACHE_KEY]: { origin, currentVersion, checkedAt: now, result } })
      .catch(() => {});
  }
  return result;
}

const handlers = {
  /** From the popup: checks installed version against Financial Hub's version manifest. */
  async 'version-status'(message, sender) {
    if (sender.tab) return {};
    return readVersionStatus({ force: Boolean(message.force) });
  },

  /** From the popup: opens an allowlisted extension update URL in a new tab. */
  async 'open-update'(message, sender) {
    if (sender.tab) return { ok: false };
    const url = safeDownloadUrl(message.url);
    await chrome.tabs.create({ url });
    return { ok: true, url };
  },
  /** From the popup: where a read would go now, and whether an open tab of that site (`fhTabId`, the
   * one a read started now belongs to) is connected and signed in. */
  async 'fh-status'(message, sender) {
    if (sender.tab) return {};
    const origin = await chosenOrigin();
    const broker = brokerById(message.broker)?.importBroker ?? 'myinvestor';
    const fhTab = await findFhTab(origin);
    if (!fhTab) return { connected: false, origin, sentToApp: await sentToApp() };
    const res = await bridgeCall(fhTab.id, origin, 'status', { broker });
    if (!res.ok) return { connected: false, origin, fhTabId: fhTab.id, tabOpen: true };
    return { connected: true, origin, fhTabId: fhTab.id, ...statusAnswer(res.data) };
  },

  /** From the popup: focuses an open tab of the site its header shows, or opens one to connect,
   * which is where the user comes from next. */
  async 'open-fh'(message, sender) {
    if (sender.tab) return { ok: false };
    const origin = await shownOrigin(message.origin);
    const open = await findFhTab(origin);
    const url = originUrl(origin, '/carteras');
    if (open) await focusTab(open);
    else await noteEntry((await chrome.tabs.create({ url })).id, null, { opened: true });
    return { ok: true, url };
  },

  /** From the popup: opens the review or the portfolio of a read, on the site it belongs to. */
  async 'open-run'(message, sender) {
    const broker = brokerById(message.broker);
    const run = !sender.tab && broker ? await readRun(broker.id) : null;
    if (!run || run.id !== message.runId) return { ok: false };
    if (!(await canReach(originOf(run)))) return { ok: false, access: false };
    const path =
      run.status === 'applied'
        ? run.portfolioUrl
        : message.portfolio && run.preview
          ? `/carteras/${encodeURIComponent(run.preview.portfolioId)}`
          : (run.reviewUrl ?? '/carteras/importar');
    const url = originUrl(originOf(run), path);
    await showForRead(run, url);
    return { ok: true, url };
  },

  /** From the popup: goes to the import page of a read handed to it. A waiting read loads it again
   * so it is taken; one already handed over is only focused, because reloading would drop it. */
  async 'open-delivery'(message, sender) {
    const broker = brokerById(message.broker);
    const run = !sender.tab && broker ? await readRun(broker.id) : null;
    if (run?.status !== 'waiting' && run?.status !== 'delivered') return { ok: false };
    const origin = originOf(run);
    if (!(await canReach(origin))) return { ok: false, access: false };
    if (run.status === 'waiting') {
      await openImportPage(origin, run);
      return { ok: true };
    }
    const own = (await fhTabs(origin)).find((tab) => tab.id === run.deliveryTabId);
    if (own) await focusTab(own);
    else await showForRead(run, originUrl(origin, '/carteras'));
    return { ok: true };
  },

  /** From the popup: starts a read in the broker's tab, unless one is already going on. */
  async start(message, sender) {
    const broker = brokerById(message.broker);
    if (sender.tab || !broker || !Number.isInteger(message.tabId)) return { ok: false };
    if (!DAY.test(message.from ?? '') || !DAY.test(message.to ?? '')) return { ok: false, error: 'Fechas no válidas.' };
    const purpose = message.purpose === 'sync' ? 'sync' : 'download';
    if (purpose === 'sync' && !broker.supported)
      return { ok: false, error: `${broker.name} aún no se puede importar en Financial Hub.` };
    if (purpose === 'sync') {
      const version = await readVersionStatus();
      if (version.status === 'unsupported') {
        return {
          ok: false,
          unsupportedVersion: true,
          error: `Esta versión de la extensión (v${version.currentVersion}) ya no es compatible. Actualiza a la v${version.latestVersion} antes de sincronizar.`,
        };
      }
    }
    const mode = message.mode === 'new' ? 'new' : 'update';
    const history = orderHistory(message);
    const portfolioId = typeof message.portfolioId === 'string' && message.portfolioId ? message.portfolioId : null;
    const origin = await shownOrigin(message.origin);
    // The tab the popup talked to; the portfolio and its dates came from there.
    const fhTab = Number.isInteger(message.fhTabId) ? await getTab(message.fhTabId) : await findFhTab(origin);
    if (purpose === 'sync' && Number.isInteger(message.fhTabId) && !sameOrigin(fhTab?.url, origin))
      return { ok: false, error: `La pestaña de ${siteName(origin)} se ha cerrado o ya no está allí. Cierra esta ventana y vuelve a abrirla.` };
    const request = {
      id: crypto.randomUUID(), broker: broker.id, tabId: message.tabId, purpose, mode, origin, fhTabId: fhTab?.id ?? null, portfolioId,
    };
    const started = begin(await current(broker.id), { ...request, range: { from: message.from, to: message.to } }, Date.now());
    if (started.busy) return { ok: false, busy: true, run: started.run };
    if (started.waiting) {
      return {
        ok: false,
        run: started.run,
        error: 'Financial Hub aún no ha confirmado que tiene la lectura anterior. Ábrelo para que la reciba, o descártala, antes de leer otra vez.',
      };
    }
    let run = started.run;
    await writeRun(run);
    let answer = null;
    try {
      answer = await chrome.tabs.sendMessage(run.tabId, { type: 'collect', runId: run.id, from: message.from, to: message.to, history });
    } catch {
      // No content script in the tab: the extension was installed or reloaded after it opened.
    }
    if (!answer?.ok) {
      run = fail(
        run,
        answer?.busy
          ? `Ya hay una lectura en curso en esta pestaña de ${broker.name}: espera a que termine o recarga la pestaña.`
          : `Recarga la pestaña de ${broker.name} y vuelve a intentarlo (la extensión se instaló o se actualizó después de abrirla).`,
      );
      await writeRun(run);
    }
    return { ok: true, run };
  },

  /** From the popup: cancels the read in progress in the broker's tab and clears FIRMA badge, or
   * discards one Financial Hub has not collected or the user has not confirmed. Any other read, or one that moved on since the
   * popup showed it, stays as it is. */
  async cancel(message, sender) {
    const broker = brokerById(message.broker);
    if (sender.tab || !broker) return { ok: false };
    const run = await readRun(broker.id);
    if (!run) return { ok: true, run: null };
    if (run.id !== message.runId || !['running', 'waiting', 'preview'].includes(run.status)) return { ok: true, run };
    if (isConfirming(run, Date.now())) return { ok: false, run };
    if (run.status === 'running') {
      await chrome.tabs.sendMessage(run.tabId, { type: 'collect-cancel', runId: run.id }).catch(() => {});
    }
    const next = cancelled(run, Date.now());
    await writeRun(next);
    return { ok: true, run: next };
  },

  /** From the popup: confirms a clean previewed import through the Financial Hub bridge. It can take
   * over a minute, so only its two ends wait for the other messages (`UNQUEUED`): meanwhile the popup
   * can be closed and opened again, and the read says it is being confirmed. */
  async 'confirm-apply'(message, sender) {
    const broker = brokerById(message.broker);
    if (sender.tab || !broker) return { ok: false, error: 'Solicitud no válida.' };
    const begun = await serial(async () => {
      const run = await readRun(broker.id);
      if (!run || run.status !== 'preview' || !run.preview || (message.runId && run.id !== message.runId))
        return { error: 'No hay ninguna vista previa pendiente de confirmar.' };
      if (isConfirming(run, Date.now())) return { error: 'Ya se está confirmando: espera a que termine.' };
      const fhTab = await tabOfRead(run);
      if (!fhTab)
        return {
          error: `La pestaña de ${siteName(originOf(run))} donde empezaste se ha cerrado o ya no está allí. Pulsa «Revisar» para confirmar la importación allí.`,
        };
      await writeRun(confirming(run, Date.now()));
      return { run, fhTab };
    });
    if (begun.error) return { ok: false, error: begun.error };
    const { run, fhTab } = begun;
    const { sessionId, compilationHash, portfolioId } = run.preview;
    const res = await awake(bridgeCall(fhTab.id, originOf(run), 'apply-import', { sessionId, compilationHash, portfolioId }));
    return serial(async () => {
      const now = await readRun(broker.id);
      if (now?.id !== run.id || now.status !== 'preview') return { ok: res.ok, run: now };
      const next = res.ok
        ? applied(now, { portfolioUrl: applyAnswer(res.data).portfolioUrl ?? `/carteras/${portfolioId}` }, Date.now())
        : unconfirmed(now, res.unknown, Date.now());
      await writeRun(next);
      return res.ok ? { ok: true, run: next } : { ok: false, unknown: res.unknown, error: res.unknown ? null : res.error, run: next };
    });
  },

  /** From the popup: the broker's last read. */
  async status(message, sender) {
    const broker = brokerById(message.broker);
    return !sender.tab && broker ? { run: await current(broker.id) } : {};
  },

  /** From the popup: it saved a downloaded bundle, which is then dropped. */
  async saved(message, sender) {
    const broker = brokerById(message.broker);
    if (sender.tab || !broker) return {};
    const next = saved(await readRun(broker.id), message.runId, Date.now());
    if (next) await writeRun(next);
    return {};
  },

  /** From the adapter: a progress line of the read in progress. */
  async progress(message, sender) {
    const broker = tabBroker(sender);
    const next = broker && progressed(await readRun(broker.id), message, sender.tab.id, Date.now());
    if (next) await writeRun(next);
    return {};
  },

  /** From the adapter: the result of the read, with the bundle as JSON text. */
  async collected(message, sender) {
    const broker = tabBroker(sender);
    const run = broker && (await readRun(broker.id));
    const result = run && settle(run, message, sender.tab.id, Date.now());
    if (!result) return { ok: false };
    if (result.cancelled) {
      await writeRun(result.run);
      return { ok: true };
    }
    if (result.failure) {
      await writeRun(fail(result.run, result.failure.error, result.failure.bundle));
      return { ok: true };
    }
    if (!result.deliver) {
      // A download keeps its bundle in session storage until the popup saves it.
      try {
        await writeRun(result.run);
      } catch (error) {
        await writeRun(fail(run, `No se pudo guardar el paquete en el navegador: ${error?.message ?? error}`));
      }
      return { ok: true };
    }

    const origin = originOf(run);
    const startTab = await tabOfRead(run);
    // Without a chosen portfolio the bridge would create one: the import page asks for it instead.
    const hasTarget = run.mode === 'new' || Boolean(run.portfolioId);
    const fhTab = hasTarget ? startTab : null;
    if (fhTab) {
      const fhStatus = await bridgeCall(fhTab.id, origin, 'status', { broker: broker.importBroker });
      if (fhStatus.ok && statusAnswer(fhStatus.data).signedIn) {
        const payload = {
          broker: broker.importBroker,
          bundle: result.deliver,
          ...(run.portfolioId ? { portfolioId: run.portfolioId } : {}),
        };
        const upload = await bridgeCall(fhTab.id, origin, 'upload-import', payload);
        const data = upload.ok ? uploadAnswer(upload.data) : null;
        if (data) {
          const { blockingCount, warningCount, reviewUrl } = data;
          const canApplyInline =
            data.applyReady &&
            blockingCount === 0 &&
            !data.needsAmendConfirm &&
            run.mode === 'update' &&
            // What the popup shows and what it confirms has to be the portfolio the user chose.
            data.portfolioId === run.portfolioId &&
            Boolean(data.compilationHash);

          if (canApplyInline) {
            const preview = {
              sessionId: data.sessionId,
              compilationHash: data.compilationHash,
              counts: data.counts,
              warningCount,
              reviewUrl,
              portfolioId: data.portfolioId,
              portfolioName: data.portfolioName,
            };
            await writeRun(previewed(result.run, preview, Date.now()));
            return { ok: true };
          }

          try {
            await showForRead(run, originUrl(origin, reviewUrl));
            const line =
              blockingCount > 0 || data.needsAmendConfirm
                ? 'Hay incidencias o cambios que revisar en Financial Hub: revisa la vista previa.'
                : run.mode === 'new'
                  ? 'Abierto Financial Hub: crea la cartera nueva y revisa la vista previa.'
                  : 'Abierto Financial Hub para revisar la vista previa.';
            await writeRun(delivered(result.run, { reviewUrl, line }, Date.now()));
          } catch (error) {
            await writeRun(fail(run, `No se pudo abrir Financial Hub: ${error?.message ?? error}`));
          }
          return { ok: true };
        }
      }
    }

    // Without a target, a signed-in tab or a successful upload, an import page takes the bundle, and
    // the read is delivered only once it got there.
    await deliverByPage(run, waiting(result.run, result.deliver, Date.now()));
    return { ok: true };
  },

  /** From the import page opened for a waiting read (its tab, top frame, the read's own site and
   * same destination): the bundle, kept until `bundle-handed` in case this answer is lost. Any
   * import page that asks is also where the user comes from: the next read goes to its site. */
  async 'take-bundle'(message, sender) {
    const known = BROKERS.some((broker) => broker.importBroker === message.broker);
    const site = FH_ORIGINS.find((origin) => fromImportPage(sender, origin));
    if (known && site) await noteEntry(sender.tab.id, site);
    const found = await readOfPage(sender, (_run, broker) => broker.importBroker === message.broker);
    if (!found) return {};
    const url = deliveryUrl(originOf(found.run), found.run);
    return { bundle: found.run.bundle, bundleMessage: found.broker.bundleMessage, runId: found.run.id, url };
  },

  /** From that same page: the bundle of this read was dispatched in it. */
  async 'bundle-handed'(message, sender) {
    const found = await readOfPage(sender, (run) => run.id === message.runId);
    if (found) await writeRun(handed(found.run, Date.now()));
    return {};
  },
};

// Versions up to 0.2.1 kept the day of each broker's last read; nothing uses it any more.
chrome.runtime.onInstalled.addListener(() => {
  void serial(syncAppScript).catch(() => {});
  return chrome.storage.local.remove(BROKERS.map(({ id }) => `lastTo:${id}`));
});

// The popup may close when Chrome asks for the permission: what follows is done here.
chrome.permissions.onAdded.addListener(() => void serial(followAccess).catch(() => {}));
chrome.permissions.onRemoved.addListener(() => void serial(followAccess).catch(() => {}));

// Exploring a broker's web records in the page until it reloads: the tab's REC badge goes with it.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === 'loading') chrome.action.setBadgeText({ tabId, text: null }).catch(() => {});
  const { url } = tab; // as it was in this event: by the time it is handled the tab may be elsewhere
  if (change.status) void serial(() => followOpened(tabId, change.status, url)).catch(() => {});
});

/** Handlers that queue their own steps, because the rest of them takes long. */
const UNQUEUED = new Set(['confirm-apply']);

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const handler = Object.hasOwn(handlers, message?.type ?? '') ? handlers[message.type] : null;
  if (!handler || sender.id !== chrome.runtime.id) return false;
  (UNQUEUED.has(message.type) ? handler(message, sender) : serial(() => handler(message, sender))).then(reply, (error) => reply({ ok: false, error: String(error?.message ?? error) }));
  return true;
});
