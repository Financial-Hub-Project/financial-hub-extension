import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'bun:test';
import { DEFAULT_ORIGIN, allowedOrigin, fromImportPage, importOrigin, originMatchPattern, originUrl } from '../src/origins.js';
import { safeDownloadUrl } from '../src/version.js';

// The service worker runs here against an in-memory `chrome` and offline `fetch`: its message
// listener is the one it registers on load, so these tests drive the real security handlers.

const EXTENSION = 'extension-id';
const TAB = 7;
const FH_TAB_ID = 42;
const BROKER_URL = 'https://newapp.myinvestor.es/app/home';
const valid = JSON.stringify({
  format: 'financial-hub/myinvestor-api',
  version: 2,
  capturedAt: '2026-11-07T10:00:00.000Z',
  range: { from: '2026-08-10', to: '2026-11-07' },
  accounts: [{ id: 'acc_a1b2c3d4e5f6', kind: 'main', fundOrders: [], stockOrders: [], cash: [] }],
  probed: { positions: false, managedPortfolios: false, pensionPlans: false },
});

function area() {
  const data = new Map();
  return {
    data,
    async get(keys) {
      if (typeof keys === 'string') return data.has(keys) ? { [keys]: data.get(keys) } : {};
      return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, data.has(key) ? data.get(key) : fallback]));
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
    },
    async remove(key) {
      data.delete(key);
    },
  };
}

const env = {
  listener: null,
  session: area(),
  local: area(),
  created: [],
  updated: [],
  fhTabs: [],
  tabAnswer: null,
  bridgeResponder: null,
  createFails: false,
};

// Keep service-worker version checks offline and deterministic (no real network or timer waits).
globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });

globalThis.chrome = {
  runtime: { id: EXTENSION, getManifest: () => ({ version: '0.2.0' }), onMessage: { addListener: (listener) => (env.listener = listener) } },
  storage: { session: env.session, local: env.local },
  tabs: {
    onUpdated: { addListener() {} },
    async query() {
      return env.fhTabs;
    },
    async update(tabId, props) {
      env.updated.push({ tabId, ...props });
      const found = env.fhTabs.find((t) => t.id === tabId);
      if (found && props.url) found.url = props.url;
      return found;
    },
    async sendMessage(tabId, message) {
      if (message.type === 'collect') return env.tabAnswer;
      if (message.type === 'fh-bridge') return env.bridgeResponder ? env.bridgeResponder(message, tabId) : null;
      return null;
    },
    async create({ url }) {
      if (env.createFails) throw new Error('no tab');
      env.created.push(url);
      return { id: 99, url };
    },
  },
  windows: { async update() {} },
  action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
};
await import('../src/background.js');

/** Sends a message the way Chrome does and resolves with the handler's reply (or undefined). */
function send(message, sender) {
  return new Promise((resolve) => {
    const async = env.listener(message, { id: EXTENSION, ...sender }, resolve);
    if (!async) resolve(undefined);
  });
}

const popup = {};
const brokerTab = { tab: { id: TAB }, url: BROKER_URL, frameId: 0 };
const importPage = (origin = DEFAULT_ORIGIN, path = '/carteras/importar?broker=myinvestor&modo=nueva') => ({
  tab: { id: 9 },
  frameId: 0,
  origin,
  url: `${origin}${path}`,
});

/** Runs a sync read up to the delivery of its bundle, as the popup and the adapter do. */
async function deliver(mode = 'new', portfolioId = null, account = undefined) {
  env.tabAnswer = { ok: true };
  const started = await send(
    { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode, from: '2026-08-10', to: '2026-11-07', portfolioId, account },
    popup,
  );
  assert.equal(started.run.status, 'running');
  assert.deepEqual(await send({ type: 'collected', runId: started.run.id, ok: true, bundle: valid }, brokerTab), { ok: true });
  return started.run;
}

beforeEach(() => {
  env.session.data.clear();
  env.local.data.clear();
  env.created.length = 0;
  env.updated.length = 0;
  env.fhTabs = [];
  env.bridgeResponder = null;
  env.createFails = false;
});

test('fallback delivery hands bundle once via take-bundle, records lastTo only then, and drops on tab failure', async () => {
  await deliver();
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
  assert.equal(env.local.data.has('lastTo:myinvestor'), false);
  const taken = await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage());
  assert.deepEqual(taken, { bundle: valid, bundleMessage: 'financial-hub:myinvestor-api-bundle' });
  assert.equal(env.local.data.get('lastTo:myinvestor'), '2026-11-07');
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage()), {});

  env.createFails = true;
  await deliver();
  assert.equal(env.session.data.has('pending'), false);
  assert.equal((await send({ type: 'status', broker: 'myinvestor' }, popup)).run.status, 'failed');
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage()), {});
});

test('take-bundle ignores any sender that is not the top frame of the configured import page', async () => {
  await deliver();
  const refused = [
    importPage('https://evil.example'),
    importPage('https://financial-hub.es.evil.example'),
    importPage('http://localhost:3000'),
    importPage(DEFAULT_ORIGIN, '/cartera'),
    { ...importPage(), frameId: 3 },
    { ...importPage(), tab: undefined },
    { ...importPage(), origin: 'https://evil.example' },
    { ...importPage(), url: 'not a url' },
    { ...brokerTab },
  ];
  for (const sender of refused) assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, sender), {});
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'other' }, importPage()), {});
  assert.equal(await send({ type: 'take-bundle', broker: 'myinvestor' }, { ...importPage(), id: 'another-extension' }), undefined);
  assert.equal(env.local.data.has('lastTo:myinvestor'), false);
  assert.equal((await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage())).bundle, valid);
});

test('tampered origin falls back to Financial Hub; developer localhost origin isolates delivery', async () => {
  await env.local.set({ origin: 'https://evil.example' });
  await deliver();
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage('https://evil.example')), {});
  assert.equal((await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage())).bundle, valid);

  await env.local.set({ origin: 'http://localhost:3000' });
  await deliver();
  assert.equal(env.created.at(-1), 'http://localhost:3000/carteras/importar?broker=myinvestor&modo=nueva');
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage()), {});
  assert.equal((await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage('http://localhost:3000'))).bundle, valid);
});

test('popup-only messages are refused from tabs, unknown messages ignored, and leaking/foreign bundles rejected', async () => {
  env.tabAnswer = { ok: true };
  const start = { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'new', from: '2026-08-10', to: '2026-11-07' };
  assert.deepEqual(await send(start, brokerTab), { ok: false });
  assert.deepEqual(await send({ ...start, from: '10/08/2026' }, popup), { ok: false, error: 'Fechas no válidas.' });
  assert.deepEqual(await send({ type: 'status', broker: 'myinvestor' }, brokerTab), {});
  assert.deepEqual(await send({ type: 'fh-status', broker: 'myinvestor' }, brokerTab), {});
  assert.deepEqual(await send({ type: 'open-fh' }, brokerTab), { ok: false });
  assert.deepEqual(await send({ type: 'cancel', broker: 'myinvestor' }, brokerTab), { ok: false });
  assert.equal(await send({ type: 'toString' }, popup), undefined);
  assert.equal(await send(null, popup), undefined);

  // A read result from another tab is ignored, and a bundle carrying a forbidden credential fails without pending storage.
  const started = await send(start, popup);
  assert.deepEqual(await send({ type: 'collected', runId: started.run.id, ok: true, bundle: valid }, { ...brokerTab, tab: { id: TAB + 1 } }), { ok: false });
  const leaking = JSON.stringify({ ...JSON.parse(valid), accounts: [{ ...JSON.parse(valid).accounts[0], token: 'secret' }] });
  assert.deepEqual(await send({ type: 'collected', runId: started.run.id, ok: true, bundle: leaking }, brokerTab), { ok: true });
  assert.equal(env.session.data.has('pending'), false);
  const { run } = await send({ type: 'status', broker: 'myinvestor' }, popup);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /token is a forbidden key/);
});

test('only Financial Hub and localhost are allowed import origins, safe navigation and downloadUrl stay allowlisted', () => {
  assert.equal(allowedOrigin(DEFAULT_ORIGIN), true);
  assert.equal(allowedOrigin('http://localhost'), true);
  assert.equal(allowedOrigin('http://localhost:3000'), true);
  for (const origin of [
    'https://localhost:3000',
    'http://localhost.evil.example',
    'http://127.0.0.1:3000',
    'http://financial-hub.es',
    'https://www.financial-hub.es',
    'https://financial-hub.es/',
    'http://localhost:3000/carteras',
    'javascript:alert(1)',
    '',
    null,
    42,
  ])
    assert.equal(allowedOrigin(origin), false, String(origin));
  assert.equal(importOrigin('https://evil.example'), DEFAULT_ORIGIN);
  assert.equal(importOrigin('http://localhost:5173'), 'http://localhost:5173');
  assert.equal(originMatchPattern('http://localhost:3000'), 'http://localhost/*');
  assert.equal(originUrl(DEFAULT_ORIGIN, '/carteras/importar?sesion=1'), `${DEFAULT_ORIGIN}/carteras/importar?sesion=1`);
  assert.equal(originUrl(DEFAULT_ORIGIN, 'https://evil.example/steal'), `${DEFAULT_ORIGIN}/carteras`);
  assert.equal(fromImportPage(importPage(DEFAULT_ORIGIN, '/carteras/importar/'), DEFAULT_ORIGIN), true);
  assert.equal(fromImportPage(importPage(DEFAULT_ORIGIN, '/carteras/importarx'), DEFAULT_ORIGIN), false);
  assert.equal(
    safeDownloadUrl('https://evil.example/ext.zip'),
    'https://github.com/Financial-Hub-Project/financial-hub-extension/archive/refs/heads/main.zip',
  );
  assert.equal(safeDownloadUrl('https://financial-hub.es/extension'), 'https://financial-hub.es/extension');
});

// Distribution: `http://localhost/*` stays in the published manifest for contributors, and is
// exactly the developer origin allowed above; no other plain-HTTP or extra Financial Hub origin.
test('the manifest grants Financial Hub only on its own origin and localhost with zero extra permissions', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const fhScript = manifest.content_scripts.find((entry) => entry.js.includes('src/financial-hub.js'));
  assert.deepEqual(fhScript.matches, [`${DEFAULT_ORIGIN}/*`, 'http://localhost/*']);
  assert.equal(fhScript.all_frames, undefined);
  assert.deepEqual(manifest.permissions, ['storage', 'activeTab', 'scripting']);
  const plain = manifest.host_permissions.filter((pattern) => pattern.startsWith('http:'));
  assert.deepEqual(plain, ['http://localhost/*']);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
});

test('financial-hub.js relays fh-bridge requests over same-origin postMessage and ignores foreign responses', async () => {
  const vm = await import('node:vm');
  const script = new vm.Script(readFileSync(new URL('../src/financial-hub.js', import.meta.url), 'utf8'));
  const windowListeners = new Set();
  const posted = [];
  let runtimeListener = null;
  const fakeWindow = {
    location: { origin: DEFAULT_ORIGIN },
    addEventListener: (_type, fn) => windowListeners.add(fn),
    removeEventListener: (_type, fn) => windowListeners.delete(fn),
    postMessage: (data, targetOrigin) => posted.push({ data, targetOrigin }),
  };
  script.runInNewContext({
    window: fakeWindow,
    crypto: globalThis.crypto,
    setTimeout: () => 0,
    clearTimeout: () => {},
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => (runtimeListener = fn) },
        sendMessage: async () => ({}),
      },
    },
  });

  const replyPromise = new Promise((resolve) => {
    const keptOpen = runtimeListener({ type: 'fh-bridge', action: 'status', payload: { broker: 'myinvestor' } }, null, resolve);
    assert.equal(keptOpen, true);
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].targetOrigin, DEFAULT_ORIGIN);
  assert.equal(posted[0].data.type, 'financial-hub:ext-request');
  assert.equal(posted[0].data.action, 'status');
  const { requestId } = posted[0].data;

  // Foreign origin and mismatched requestId must be ignored.
  for (const fn of [...windowListeners]) {
    fn({ source: fakeWindow, origin: 'https://evil.example', data: { type: 'financial-hub:ext-response', requestId, ok: true, signedIn: false } });
    fn({ source: fakeWindow, origin: DEFAULT_ORIGIN, data: { type: 'financial-hub:ext-response', requestId: 'other', ok: true, signedIn: false } });
  }
  for (const fn of [...windowListeners]) {
    fn({ source: fakeWindow, origin: DEFAULT_ORIGIN, data: { type: 'financial-hub:ext-response', requestId, ok: true, data: { signedIn: true, portfolios: [] } } });
  }
  assert.deepEqual(structuredClone(await replyPromise), { ok: true, data: { signedIn: true, portfolios: [] } });
});

test('bridge upload with blocking issues reuses FH tab at reviewUrl without storing pending JSON', async () => {
  env.fhTabs = [{ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: false, windowId: 1 }];
  env.bridgeResponder = (message) => {
    if (message.action === 'status') return { ok: true, data: { signedIn: true, portfolios: [] } };
    if (message.action === 'upload-import') {
      return { ok: true, data: { applyReady: false, blockingCount: 2, sessionId: 'sess-2', reviewUrl: '/carteras/importar?sesion=sess-2' } };
    }
    return { ok: false };
  };
  await deliver('update', 'p-1');
  assert.equal(env.created.length, 0);
  assert.deepEqual(env.updated, [{ tabId: FH_TAB_ID, active: true, url: `${DEFAULT_ORIGIN}/carteras/importar?sesion=sess-2` }]);
  assert.equal(env.session.data.has('pending'), false);
  assert.equal(env.local.data.has('lastTo:myinvestor'), false);
});

// The bundle goes back with the mark of the account the read was started with, so Financial Hub
// can refuse it when another one is signed in by then.
const MARK_A = `fha_${'a'.repeat(40)}`;
const MARK_B = `fha_${'b'.repeat(40)}`;
const fhTab = () => ({ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: false, windowId: 1 });

/** Financial Hub with one account signed in, as its bridge answers: records what it is asked. */
function hub(signedInMark, calls = []) {
  env.fhTabs = [fhTab()];
  env.bridgeResponder = ({ action, payload }) => {
    calls.push({ action, payload });
    if (action === 'status') return { ok: true, data: { signedIn: true, portfolios: [], account: signedInMark } };
    if (payload.account !== signedInMark) return { ok: false, error: 'Otra cuenta.', errorCode: payload.account ? 'ACCOUNT_MISMATCH' : 'ACCOUNT_UNKNOWN' };
    if (action === 'apply-import') return { ok: true, data: { portfolioUrl: '/carteras/p-1' } };
    return { ok: true, data: { applyReady: true, blockingCount: 0, sessionId: 's', receiptId: 'r', compilationHash: 'h', reviewUrl: '/carteras/importar?sesion=s' } };
  };
  return calls;
}

test('the popup gets the account mark, and only a well-formed one', async () => {
  hub(MARK_A);
  assert.equal((await send({ type: 'fh-status', broker: 'myinvestor' }, popup)).account, MARK_A);
  for (const odd of ['user_123', `${MARK_A}0`, 42, null, undefined]) {
    hub(odd);
    assert.equal((await send({ type: 'fh-status', broker: 'myinvestor' }, popup)).account, null, String(odd));
  }
});

test('upload and apply carry the mark the read was started with', async () => {
  const calls = hub(MARK_A);
  const run = await deliver('update', 'p-1', MARK_A);
  assert.equal(calls.find((call) => call.action === 'upload-import').payload.account, MARK_A);
  assert.equal((await send({ type: 'confirm-apply', broker: 'myinvestor', runId: run.id }, popup)).run.status, 'applied');
  assert.equal(calls.find((call) => call.action === 'apply-import').payload.account, MARK_A);
});

test('a preview of one account is not applied by another', async () => {
  hub(MARK_A);
  const run = await deliver('update', 'p-1', MARK_A);
  hub(MARK_B);
  assert.deepEqual(await send({ type: 'confirm-apply', broker: 'myinvestor', runId: run.id }, popup), { ok: false, error: 'Otra cuenta.' });
  assert.equal(env.local.data.has('lastTo:myinvestor'), false);
});

test('a bundle read for another account is dropped with the reason, never left pending', async () => {
  hub(MARK_B);
  await deliver('update', 'p-1', MARK_A);
  assert.equal(env.session.data.has('pending'), false);
  assert.deepEqual(env.created, []);
  assert.deepEqual(env.updated, []);
  const { run } = await send({ type: 'status', broker: 'myinvestor' }, popup);
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'Otra cuenta.');
  assert.equal(JSON.stringify([...env.session.data]).includes('capturedAt'), false);
});

test('an unmarked bundle Financial Hub does not take waits for the person on the import page', async () => {
  hub(MARK_B);
  await deliver('update', 'p-1');
  assert.equal(env.updated.at(-1).url, `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=actualizar`);
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage()), {
    bundle: valid,
    bundleMessage: 'financial-hub:myinvestor-api-bundle',
  });
});

test('the pending bundle is handed over with its mark, and a download keeps none', async () => {
  await deliver('new', null, MARK_A);
  assert.equal((await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage())).account, MARK_A);

  const start = { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'download', mode: 'new', from: '2026-08-10', to: '2026-11-07' };
  assert.equal((await send({ ...start, account: MARK_A }, popup)).run.account, null);
});

test('financial-hub.js posts the pending bundle with its account mark, and without one as before', async () => {
  const vm = await import('node:vm');
  const script = new vm.Script(readFileSync(new URL('../src/financial-hub.js', import.meta.url), 'utf8'));
  for (const mark of [{ account: MARK_A }, {}]) {
    const posted = [];
    let onMessage = null;
    const page = {
      location: { origin: DEFAULT_ORIGIN },
      addEventListener: (_type, fn) => (onMessage = fn),
      postMessage: (data, targetOrigin) => posted.push({ data: { ...data }, targetOrigin }),
    };
    script.runInNewContext({
      window: page,
      chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ bundle: valid, bundleMessage: 'x:bundle', ...mark }) } },
    });
    await onMessage({ source: page, origin: DEFAULT_ORIGIN, data: { type: 'financial-hub:import-ready', broker: 'myinvestor' } });
    assert.deepEqual(posted, [{ data: { type: 'x:bundle', bundle: valid, ...mark }, targetOrigin: DEFAULT_ORIGIN }]);
  }
});
