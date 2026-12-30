// Runs on Financial Hub pages (top frame only, the origins of manifest.json).
// 1. Authenticated bridge: relays `fh-bridge` requests from the extension's service worker to the
//    page over same-origin window.postMessage (`financial-hub:ext-request` / `ext-response`), so
//    Financial Hub uses the user's own session cookies without exposing credentials to the extension.
//    Each one says this extension's version: Financial Hub sends earlier ones to its import page.
// 2. Fallback import flow on `/carteras/importar*`: when the upload step announces
//    `financial-hub:import-ready`, hands over the bundle of the read this page was opened for, once,
//    and confirms it when this window dispatches it. The page itself answers nothing: the
//    confirmation says the message reached a page that had asked for it, not what it did with it.
// 3. On that same announcement it tells the page that the extension is here and works, with its
//    version: a page that hears nothing knows it has none, or one that cannot deliver on this site.

const READY = 'financial-hub:import-ready';
const HERE = 'financial-hub:extension-here';
const EXT_REQUEST = 'financial-hub:ext-request';
const EXT_RESPONSE = 'financial-hub:ext-response';
const BRIDGE_TIMEOUT_MS = 45_000;
/** Confirming takes as long as the page needs to know the outcome: it asks until the API, which gives
 * itself 60 seconds, can no longer write the import. */
const CONFIRM_TIMEOUT_MS = 150_000;
/** A page that is still starting misses what it is asked. Only `status`, which writes nothing, is
 * asked again (at these times) and given up sooner: the popup waits for it. */
const STATUS_AGAIN_MS = [1000, 3000, 7000];
const STATUS_TIMEOUT_MS = 12_000;

/** Reads posted to this window and not dispatched yet, with the address they are for. */
const dispatching = new Map();
/** Reads this page already got: asking again confirms them again, without a second copy. */
const seen = new Set();
const confirmHanded = (runId) => chrome.runtime.sendMessage({ type: 'bundle-handed', runId }).catch(() => {});

/** Whether this page still is the import page of `url`: the site can move to another portfolio
 * without reloading while the bundle is on its way. */
function isAt(url) {
  const read = new URL(url);
  const page = new URL(window.location.href);
  return (
    page.origin === read.origin &&
    page.pathname.replace(/\/$/, '') === read.pathname &&
    !page.searchParams.has('sesion') &&
    ['modo', 'cartera'].every((key) => page.searchParams.get(key) === read.searchParams.get(key))
  );
}

const sayHere = () =>
  window.postMessage({ type: HERE, version: chrome.runtime.getManifest().version }, window.location.origin);

/** Asks for the read of this page and posts it, unless it is already on its way or here. */
async function handOver(broker) {
  const pending = await chrome.runtime.sendMessage({ type: 'take-bundle', broker });
  sayHere();
  if (!pending?.bundle) return;
  const { bundle, bundleMessage, runId, url } = pending;
  if (!isAt(url) || dispatching.has(runId)) return;
  if (seen.has(runId)) return void confirmHanded(runId);
  dispatching.set(runId, url);
  window.postMessage({ type: bundleMessage, bundle, runId }, window.location.origin);
}

// This listener is added before the page runs, so it sees every message first: a read whose page
// moved elsewhere after posting it is stopped here, and only one that goes on is confirmed.
window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const { type, broker, runId } = event.data ?? {};
  if (type === READY && typeof broker === 'string') return void handOver(broker);
  if (!dispatching.has(runId)) return;
  const url = dispatching.get(runId);
  dispatching.delete(runId);
  if (!isAt(url)) return void event.stopImmediatePropagation();
  seen.add(runId);
  void confirmHanded(runId);
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  // This script started after the page did (access.js), so it missed the page's announcement.
  if (message?.type === 'fh-hello') {
    sayHere();
    reply(true);
    return false;
  }
  if (message?.type !== 'fh-bridge' || typeof message.action !== 'string') return false;
  // The tab may have moved to another site since the service worker looked at it.
  if (message.origin !== window.location.origin) {
    reply({ ok: false, error: 'La pestaña de Financial Hub ha cambiado de página.' });
    return false;
  }
  const requestId = crypto.randomUUID();
  let finished = false;
  const done = (answer) => {
    if (finished) return;
    finished = true;
    timers.forEach(clearTimeout);
    window.removeEventListener('message', onResponse);
    reply(answer);
  };
  const onResponse = (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (event.data?.type !== EXT_RESPONSE || event.data?.requestId !== requestId) return;
    const { type: _type, requestId: _requestId, ...rest } = event.data;
    done(rest);
  };
  const ask = () =>
    window.postMessage(
      { type: EXT_REQUEST, requestId, action: message.action, payload: message.payload ?? {}, version: chrome.runtime.getManifest().version },
      window.location.origin,
    );
  const isStatus = message.action === 'status';
  const timers = [
    setTimeout(
      // Not an answer of the page: what it was doing may still go on.
      () => done({ ok: false, silent: true, error: 'Financial Hub no respondió a tiempo.' }),
      isStatus ? STATUS_TIMEOUT_MS : message.action === 'apply-import' ? CONFIRM_TIMEOUT_MS : BRIDGE_TIMEOUT_MS,
    ),
    ...(isStatus ? STATUS_AGAIN_MS : []).map((ms) => setTimeout(ask, ms)),
  ];
  window.addEventListener('message', onResponse);
  ask();
  return true;
});
