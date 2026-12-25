// Runs on Financial Hub pages (top frame only, configured origins).
// 1. Authenticated bridge: relays `fh-bridge` requests from the extension's service worker to the
//    page over same-origin window.postMessage (`financial-hub:ext-request` / `ext-response`), so
//    Financial Hub uses the user's own session cookies without exposing credentials to the extension.
// 2. Fallback import flow on `/carteras/importar*`: when the upload step announces
//    `financial-hub:import-ready`, hands over the pending bundle once.

const READY = 'financial-hub:import-ready';
const EXT_REQUEST = 'financial-hub:ext-request';
const EXT_RESPONSE = 'financial-hub:ext-response';
const BRIDGE_TIMEOUT_MS = 45_000;

window.addEventListener('message', async (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (event.data?.type !== READY || typeof event.data.broker !== 'string') return;
  const pending = await chrome.runtime.sendMessage({ type: 'take-bundle', broker: event.data.broker });
  if (!pending?.bundle) return;
  // With the mark of the account it was read for, when there is one: the page refuses another's and
  // asks the person about a bundle without it.
  const account = pending.account ? { account: pending.account } : {};
  window.postMessage({ type: pending.bundleMessage, bundle: pending.bundle, ...account }, window.location.origin);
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
