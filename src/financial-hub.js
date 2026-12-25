// Runs on Financial Hub pages (top frame only, configured origins).
// 1. Authenticated bridge: relays `fh-bridge` requests from the extension's service worker to the
//    page over same-origin window.postMessage (`financial-hub:ext-request` / `ext-response`), so
//    Financial Hub uses the user's own session cookies without exposing credentials to the extension.
// 2. Fallback import flow on `/carteras/importar*`: when the upload step announces
//    `financial-hub:import-ready`, hands over the bundle of the read this page was opened for, once,
//    and confirms it when this window dispatches it. The page itself answers nothing: the
//    confirmation says the message reached a page that had asked for it, not what it did with it.

const READY = 'financial-hub:import-ready';
const EXT_REQUEST = 'financial-hub:ext-request';
const EXT_RESPONSE = 'financial-hub:ext-response';
const BRIDGE_TIMEOUT_MS = 45_000;

/** The reads this page already got: asking again confirms them again, without a second copy. */
const handed = new Set();
const confirmHanded = (runId) => chrome.runtime.sendMessage({ type: 'bundle-handed', runId }).catch(() => {});

/** Whether this page still is the import page of `url`: the site can move to another portfolio
 * without reloading while the bundle is on its way. */
function isAt(url) {
  const read = new URL(url);
  const page = new URL(window.location.href);
  return (
    page.pathname.replace(/\/$/, '') === read.pathname &&
    !page.searchParams.has('sesion') &&
    ['modo', 'cartera'].every((key) => page.searchParams.get(key) === read.searchParams.get(key))
  );
}

window.addEventListener('message', async (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (event.data?.type !== READY || typeof event.data.broker !== 'string') return;
  const pending = await chrome.runtime.sendMessage({ type: 'take-bundle', broker: event.data.broker });
  if (!pending?.bundle) return;
  const { bundle, bundleMessage, runId, url } = pending;
  if (!isAt(url)) return;
  if (handed.has(runId)) return void confirmHanded(runId);
  const onDispatched = (own) => {
    if (own.source !== window || own.data?.type !== bundleMessage || own.data.runId !== runId) return;
    window.removeEventListener('message', onDispatched);
    void confirmHanded(runId);
  };
  handed.add(runId);
  window.addEventListener('message', onDispatched);
  window.postMessage({ type: bundleMessage, bundle, runId }, window.location.origin);
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type !== 'fh-bridge' || typeof message.action !== 'string') return false;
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
