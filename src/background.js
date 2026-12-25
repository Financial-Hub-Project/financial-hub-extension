// The service worker. It starts a read in the broker's tab, keeps its progress and result in
// session storage (the popup only shows them, so it can close at any moment), validates the
// bundle the adapter sends back and delivers it to Financial Hub — directly through the
// authenticated bridge when a Financial Hub tab is open and signed in, or falling back to
// `/carteras/importar`. Every step is a short message handler: nothing waits here for minutes,
// and a new message wakes the worker up even if Chrome had stopped it.
//
// Session storage (cleared when the browser closes) holds only each broker's read state with its
// messages, the opaque mark of the Financial Hub account it was started with, and a validated
// bundle until Financial Hub or the popup takes it. Local storage holds
// only the `to` day of each broker's last applied import, never account data.

import { brokerById, brokerForUrl } from './brokers.js';
import { importUrl } from './modes.js';
import { failureReport } from './report.js';
import { DEFAULT_ORIGIN, fromImportPage, importOrigin, originMatchPattern, originUrl, sameOrigin } from './origins.js';
import { applied, begin, cancelled, delivered, failed, previewed, progressed, saved, settle, signaturePrompt } from './run.js';
import { fetchVersionStatus, safeDownloadUrl, VERSION_CACHE_MS } from './version.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Financial Hub's opaque mark of an account: it tells two accounts apart and nothing else. Only
 * the page that made it can check it; this extension stores it and hands it back. */
const ACCOUNT_MARK = /^fha_[0-9a-f]{40}$/;
const accountMark = (value) => (typeof value === 'string' && ACCOUNT_MARK.test(value) ? value : null);
/** The mark as a message field, left out when there is none (a Financial Hub that gives none). */
const withAccount = (account) => (account ? { account } : {});
const runKey = (broker) => `run:${broker}`;
const lastToKey = (broker) => `lastTo:${broker}`;
const VERSION_CACHE_KEY = 'versionCheck';

/** Financial Hub's origin, or the developer's local one when set and allowed (origins.js). */
const configuredOrigin = async () => importOrigin((await chrome.storage.local.get({ origin: DEFAULT_ORIGIN })).origin);

/** Messages are handled one at a time, so two of them never update the same read at once. */
let queue = Promise.resolve();
function serial(task) {
  const next = queue.then(task);
  queue = next.catch(() => {});
  return next;
}

const readRun = async (broker) => (await chrome.storage.session.get(runKey(broker)))[runKey(broker)] ?? null;

/** Saves a read and, when it starts or stops waiting for a signature, marks the extension's icon:
 * the broker itself does not always notify the phone, and the popup may be closed. */
async function writeRun(run) {
  const before = await readRun(run.broker);
  await chrome.storage.session.set({ [runKey(run.broker)]: run });
  const name = brokerById(run.broker)?.name ?? run.broker;
  const prompt = signaturePrompt(run, name);
  if (Boolean(prompt) === Boolean(signaturePrompt(before, name))) return;
  await announceSignature(prompt).catch(() => {});
}

/** The action badge of a pending signature, visible with the popup closed, or its removal. */
async function announceSignature(prompt) {
  await chrome.action.setBadgeText({ text: prompt ? 'FIRMA' : '' });
  if (prompt) await chrome.action.setBadgeBackgroundColor({ color: '#b45309' });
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

/** Finds an open tab for the configured Financial Hub origin so we reuse it instead of opening duplicates. */
async function findFhTab(origin) {
  if (!chrome.tabs.query) return null;
  const tabs = await chrome.tabs.query({ url: originMatchPattern(origin) });
  const matching = (tabs ?? []).filter((tab) => Number.isInteger(tab?.id) && sameOrigin(tab.url, origin));
  if (!matching.length) return null;
  return (
    matching.find((tab) => tab.active) ??
    matching.find((tab) => typeof tab.url === 'string' && tab.url.includes('/carteras')) ??
    matching[0]
  );
}

/** Focuses an existing Financial Hub tab (navigating if requested) or opens one if none exists. */
async function focusOrOpenFhTab(origin, targetUrl, { navigate = true } = {}) {
  const existing = await findFhTab(origin);
  if (existing && chrome.tabs.update) {
    const update = { active: true };
    if (navigate && targetUrl && existing.url !== targetUrl) update.url = targetUrl;
    await chrome.tabs.update(existing.id, update);
    if (existing.windowId != null && chrome.windows?.update) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    return existing;
  }
  return chrome.tabs.create({ url: targetUrl });
}

/** Sends a bridge request to an open Financial Hub tab and normalizes its response. */
async function bridgeCall(tabId, action, payload = {}) {
  try {
    const answer = await chrome.tabs.sendMessage(tabId, { type: 'fh-bridge', action, payload });
    if (!answer || answer.ok === false || (answer.ok === undefined && answer.error)) {
      return {
        ok: false,
        error: answer?.error ?? 'No se pudo conectar con Financial Hub.',
        ...(typeof answer?.errorCode === 'string' ? { errorCode: answer.errorCode } : {}),
      };
    }
    const data = answer.data && typeof answer.data === 'object' ? answer.data : answer;
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** Records the last applied sync day for a broker (used only when no FH bridge coverage is available). */
async function recordLastTo(brokerId, day) {
  if (DAY.test(day ?? '')) await chrome.storage.local.set({ [lastToKey(brokerId)]: day });
}

/** The broker whose adapter sent a message from a tab. */
const tabBroker = (sender) => (sender.tab ? brokerForUrl(sender.url) : null);

/** Cached version check against `<origin>/extension/version.json` (fails open on network error). */
async function readVersionStatus({ force = false } = {}) {
  const currentVersion = chrome.runtime.getManifest?.()?.version ?? '';
  const origin = await configuredOrigin();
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
  /** From the popup: checks whether an open Financial Hub tab is connected and signed in. */
  async 'fh-status'(message, sender) {
    if (sender.tab) return {};
    const origin = await configuredOrigin();
    const broker = brokerById(message.broker)?.importBroker ?? 'myinvestor';
    const fhTab = await findFhTab(origin);
    if (!fhTab) return { connected: false, origin };
    const res = await bridgeCall(fhTab.id, 'status', { broker });
    if (!res.ok) return { connected: false, origin, tabOpen: true };
    return {
      connected: true,
      origin,
      signedIn: Boolean(res.data.signedIn),
      portfolios: Array.isArray(res.data.portfolios) ? res.data.portfolios : [],
      account: accountMark(res.data.account),
    };
  },

  /** From the popup: focuses an existing Financial Hub tab or opens one at `origin + (path || '/carteras')`. */
  async 'open-fh'(message, sender) {
    if (sender.tab) return { ok: false };
    const origin = await configuredOrigin();
    const hasPath = typeof message.path === 'string' && message.path.length > 0;
    const url = originUrl(origin, hasPath ? message.path : '/carteras');
    await focusOrOpenFhTab(origin, url, { navigate: hasPath });
    return { ok: true, url };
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
    const portfolioId = typeof message.portfolioId === 'string' && message.portfolioId ? message.portfolioId : null;
    // The account the popup showed the portfolios of. A download goes to nobody's account.
    const account = purpose === 'sync' ? accountMark(message.account) : null;
    const request = { id: crypto.randomUUID(), broker: broker.id, tabId: message.tabId, purpose, mode, portfolioId, account };
    const started = begin(await current(broker.id), { ...request, range: { from: message.from, to: message.to } }, Date.now());
    if (started.busy) return { ok: false, busy: true, run: started.run };
    let run = started.run;
    await writeRun(run);
    let answer = null;
    try {
      answer = await chrome.tabs.sendMessage(run.tabId, { type: 'collect', runId: run.id, from: message.from, to: message.to });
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

  /** From the popup: cancels the read in progress in the broker's tab and clears FIRMA badge. */
  async cancel(message, sender) {
    const broker = brokerById(message.broker);
    if (sender.tab || !broker) return { ok: false };
    const run = await readRun(broker.id);
    if (!run) return { ok: true, run: null };
    if (run.status === 'running') {
      await chrome.tabs.sendMessage(run.tabId, { type: 'collect-cancel', runId: run.id }).catch(() => {});
    }
    const next = cancelled(run, Date.now());
    await writeRun(next);
    return { ok: true, run: next };
  },

  /** From the popup: applies a clean previewed import directly through the Financial Hub bridge. */
  async 'confirm-apply'(message, sender) {
    const broker = brokerById(message.broker);
    if (sender.tab || !broker) return { ok: false, error: 'Solicitud no válida.' };
    const run = await readRun(broker.id);
    if (!run || run.status !== 'preview' || !run.preview || (message.runId && run.id !== message.runId)) {
      return { ok: false, error: 'No hay ninguna vista previa pendiente de confirmar.' };
    }
    const origin = await configuredOrigin();
    const fhTab = await findFhTab(origin);
    if (!fhTab) {
      return { ok: false, error: 'Abre Financial Hub para confirmar y aplicar la actualización.' };
    }
    const { sessionId, receiptId, compilationHash, portfolioId } = run.preview;
    const res = await bridgeCall(fhTab.id, 'apply-import', {
      sessionId,
      receiptId,
      compilationHash,
      ...withAccount(run.account),
    });
    if (!res.ok) {
      return { ok: false, error: res.error || 'No se pudo aplicar la importación en Financial Hub.' };
    }
    const portfolioUrl = res.data?.portfolioUrl ?? (portfolioId ? `/carteras/${portfolioId}` : '/carteras');
    const next = applied(run, { portfolioUrl }, Date.now());
    await writeRun(next);
    await recordLastTo(broker.id, run.range?.to);
    return { ok: true, run: next };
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

    const origin = await configuredOrigin();
    const fhTab = await findFhTab(origin);
    if (fhTab) {
      const fhStatus = await bridgeCall(fhTab.id, 'status', { broker: broker.importBroker });
      if (fhStatus.ok && fhStatus.data?.signedIn) {
        const payload = {
          broker: broker.importBroker,
          bundle: result.deliver,
          ...(run.portfolioId ? { portfolioId: run.portfolioId } : {}),
          ...withAccount(run.account),
        };
        const upload = await bridgeCall(fhTab.id, 'upload-import', payload);
        // Another account is signed in now: the bundle is not its, so it is dropped, not left pending.
        if (upload.errorCode === 'ACCOUNT_MISMATCH') {
          await writeRun(fail(run, upload.error));
          return { ok: true };
        }
        if (upload.ok && upload.data) {
          const data = upload.data;
          const blockingCount = Number(data.blockingCount ?? 0);
          const warningCount = Number(data.warningCount ?? 0);
          const reviewUrl = data.reviewUrl ?? (data.sessionId ? `/carteras/importar?sesion=${encodeURIComponent(data.sessionId)}` : '/carteras/importar');
          const canApplyInline =
            data.applyReady === true &&
            blockingCount === 0 &&
            !data.needsAmendConfirm &&
            run.mode === 'update' &&
            Boolean(data.sessionId && data.receiptId && data.compilationHash);

          if (canApplyInline) {
            const preview = {
              sessionId: data.sessionId,
              receiptId: data.receiptId,
              compilationHash: data.compilationHash,
              counts: data.counts ?? {},
              warningCount,
              reviewUrl,
              portfolioId: data.portfolioId ?? run.portfolioId ?? null,
            };
            await writeRun(previewed(result.base ?? result.run, preview, Date.now()));
            return { ok: true };
          }

          try {
            await focusOrOpenFhTab(origin, originUrl(origin, reviewUrl), { navigate: true });
            const line =
              blockingCount > 0 || data.needsAmendConfirm
                ? 'Hay incidencias o cambios que revisar en Financial Hub: revisa la vista previa.'
                : run.mode === 'new'
                  ? 'Abierto Financial Hub: crea la cartera nueva y revisa la vista previa.'
                  : 'Abierto Financial Hub para revisar la vista previa.';
            await writeRun(delivered(result.base ?? result.run, { reviewUrl, line }, Date.now()));
          } catch (error) {
            await writeRun(fail(run, `No se pudo abrir Financial Hub: ${error?.message ?? error}`));
          }
          return { ok: true };
        }
      }
    }

    // Fallback when no signed-in Financial Hub tab is available (or bridge upload failed):
    // keep pending bundle in session storage and reuse/open `/carteras/importar`.
    // `lastTo` is NOT updated here — only when `take-bundle` delivers it.
    try {
      await chrome.storage.session.set({
        pending: { broker: broker.id, bundle: result.deliver, to: run.range.to, ...withAccount(run.account) },
      });
      await focusOrOpenFhTab(origin, importUrl(origin, broker.importBroker, run.mode), { navigate: true });
      await writeRun(result.run);
    } catch (error) {
      await chrome.storage.session.remove('pending');
      await writeRun(fail(run, `No se pudo abrir Financial Hub: ${error?.message ?? error}`));
    }
    return { ok: true };
  },

  /** From Financial Hub's import page (top frame, configured origin): the pending bundle of the
   * broker it asks for, once. */
  async 'take-bundle'(message, sender) {
    if (!fromImportPage(sender, await configuredOrigin())) return {};
    const { pending } = await chrome.storage.session.get('pending');
    const broker = brokerById(pending?.broker);
    if (!broker || broker.importBroker !== message.broker) return {};
    await chrome.storage.session.remove('pending');
    // The import page has the bundle: the next update can tell whether it leaves a gap after it.
    await recordLastTo(broker.id, pending.to);
    return { bundle: pending.bundle, bundleMessage: broker.bundleMessage, ...withAccount(pending.account) };
  },
};

// Exploring a broker's web records in the page until it reloads: the tab's REC badge goes with it.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading') chrome.action.setBadgeText({ tabId, text: null }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const handler = Object.hasOwn(handlers, message?.type ?? '') ? handlers[message.type] : null;
  if (!handler || sender.id !== chrome.runtime.id) return false;
  serial(() => handler(message, sender)).then(reply, (error) => reply({ ok: false, error: String(error?.message ?? error) }));
  return true;
});
