// Runs on Financial Hub pages (top frame only, the origins of manifest.json).
// 1. Authenticated bridge: relays `fh-bridge` requests from the extension's service worker to the
//    page over same-origin window.postMessage (`financial-hub:ext-request` / `ext-response`), so
//    Financial Hub uses the user's own session cookies without exposing credentials to the extension.
// 2. Fallback import flow on `/carteras/importar*`: when the upload step announces
//    `financial-hub:import-ready`, hands over the bundle of the read this page was opened for, once,
//    and confirms it when this window dispatches it. The page itself answers nothing: the
//    confirmation says the message reached a page that had asked for it, not what it did with it.
// 3. On that same announcement it tells the page that the extension is here and works, with its
//    version: a page that hears nothing knows it has none, or one that does not know this site.

const READY = 'financial-hub:import-ready';
const HERE = 'financial-hub:extension-here';
const EXT_REQUEST = 'financial-hub:ext-request';
const EXT_RESPONSE = 'financial-hub:ext-response';
const BRIDGE_TIMEOUT_MS = 45_000;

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

/** Asks for the read of this page and posts it, unless it is already on its way or here. */
async function handOver(broker) {
  const pending = await chrome.runtime.sendMessage({ type: 'take-bundle', broker });
  window.postMessage({ type: HERE, version: chrome.runtime.getManifest().version }, window.location.origin);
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
    clearTimeout(timer);
    window.removeEventListener('message', onResponse);
    reply(answer);
  };
  const onResponse = (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (event.data?.type !== EXT_RESPONSE || event.data?.requestId !== requestId) return;
    const { type: _type, requestId: _requestId, ...rest } = event.data;
    done(rest);
  };
  const timer = setTimeout(
    () => done({ ok: false, error: 'Financial Hub no respondió a tiempo.' }),
    BRIDGE_TIMEOUT_MS,
  );
  window.addEventListener('message', onResponse);
  window.postMessage(
    { type: EXT_REQUEST, requestId, action: message.action, payload: message.payload ?? {} },
    window.location.origin,
  );
  return true;
});
