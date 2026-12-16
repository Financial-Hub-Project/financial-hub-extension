import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'bun:test';
import { DEFAULT_ORIGIN, allowedOrigin, fromImportPage, importOrigin, originMatchPattern, originUrl } from '../src/origins.js';

// The service worker runs here against an in-memory `chrome`: its message listener is the one it
// registers on load, so these tests drive the real handlers.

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
  sentToTabs: [],
  badges: [],
  fhTabs: [],
  tabAnswer: null,
  bridgeResponder: null,
  createFails: false,
};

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
      env.sentToTabs.push({ tabId, message });
      if (message.type === 'collect') return env.tabAnswer;
      if (message.type === 'collect-cancel') return { ok: true };
      if (message.type === 'fh-bridge') return env.bridgeResponder ? env.bridgeResponder(message, tabId) : null;
      return null;
    },
    async create({ url }) {
      if (env.createFails) throw new Error('no tab');
      env.created.push(url);
      return { id: 99, url };
    },
  },
  windows: {
    async update() {},
  },
  action: {
    async setBadgeText(info) {
      env.badges.push(info.text);
    },
    async setBadgeBackgroundColor() {},
  },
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
async function deliver(mode = 'new', portfolioId = null) {
  env.tabAnswer = { ok: true };
  const started = await send(
    { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode, from: '2026-08-10', to: '2026-11-07', portfolioId },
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
  env.sentToTabs.length = 0;
  env.badges.length = 0;
  env.fhTabs = [];
  env.bridgeResponder = null;
  env.createFails = false;
});

test('fh-status queries open FH tab via bridge and returns portfolios with coverage, or disconnected when absent', async () => {
  assert.deepEqual(await send({ type: 'fh-status', broker: 'myinvestor' }, popup), {
    connected: false,
    origin: DEFAULT_ORIGIN,
  });

  env.fhTabs = [{ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: false, windowId: 1 }];
  env.bridgeResponder = (message) => {
    assert.equal(message.action, 'status');
    assert.deepEqual(message.payload, { broker: 'myinvestor' });
    return {
      ok: true,
      data: {
        signedIn: true,
        portfolios: [{ id: 'p-1', name: 'Mi MyInvestor', coverage: { recommendedFrom: '2026-10-20', marginDays: 14 } }],
      },
    };
  };
  const connected = await send({ type: 'fh-status', broker: 'myinvestor' }, popup);
  assert.equal(connected.connected, true);
  assert.equal(connected.signedIn, true);
  assert.equal(connected.portfolios[0].coverage.recommendedFrom, '2026-10-20');
  assert.equal(connected.portfolios[0].coverage.marginDays, 14);
});

test('open-fh reuses and focuses an existing FH tab instead of opening duplicates', async () => {
  env.fhTabs = [{ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: false, windowId: 1 }];
  const focused = await send({ type: 'open-fh', path: '/carteras/p-1' }, popup);
  assert.equal(focused.ok, true);
  assert.equal(env.created.length, 0);
  assert.deepEqual(env.updated, [{ tabId: FH_TAB_ID, active: true, url: `${DEFAULT_ORIGIN}/carteras/p-1` }]);

  // When no FH tab exists, opens a single new tab.
  env.fhTabs = [];
  env.updated.length = 0;
  const opened = await send({ type: 'open-fh' }, popup);
  assert.equal(opened.ok, true);
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras`]);
});

test('clean update via bridge enters inline preview, confirm-apply applies and only then saves lastTo', async () => {
  env.fhTabs = [{ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: false, windowId: 1 }];
  env.bridgeResponder = (message) => {
    if (message.action === 'status') return { ok: true, data: { signedIn: true, portfolios: [{ id: 'p-1' }] } };
    if (message.action === 'upload-import') {
      assert.equal(message.payload.broker, 'myinvestor');
      assert.equal(message.payload.portfolioId, 'p-1');
      return {
        ok: true,
        data: {
          applyReady: true,
          blockingCount: 0,
          needsAmendConfirm: false,
          warningCount: 1,
          sessionId: 'sess-1',
          receiptId: 'rec-1',
          compilationHash: 'hash-1',
          counts: { new: 4, existing: 12 },
          reviewUrl: '/carteras/importar?sesion=sess-1',
          portfolioId: 'p-1',
        },
      };
    }
    if (message.action === 'apply-import') {
      assert.deepEqual(message.payload, { sessionId: 'sess-1', receiptId: 'rec-1', compilationHash: 'hash-1' });
      return { ok: true, data: { portfolioUrl: '/carteras/p-1' } };
    }
    return { ok: false };
  };

  const started = await deliver('update', 'p-1');
  // No tab created or focused during inline preview!
  assert.equal(env.created.length, 0);
  assert.equal(env.updated.length, 0);
  // lastTo MUST NOT be saved before confirm-apply succeeds!
  assert.equal(env.local.data.has('lastTo:myinvestor'), false);

  const { run: previewRun } = await send({ type: 'status', broker: 'myinvestor' }, popup);
  assert.equal(previewRun.status, 'preview');
  assert.equal(previewRun.preview.sessionId, 'sess-1');
  assert.deepEqual(previewRun.preview.counts, { new: 4, existing: 12 });
  assert.equal(previewRun.preview.warningCount, 1);

  const applied = await send({ type: 'confirm-apply', broker: 'myinvestor', runId: started.id }, popup);
  assert.equal(applied.ok, true);
  assert.equal(applied.run.status, 'applied');
  assert.equal(applied.run.portfolioUrl, '/carteras/p-1');
  assert.equal(env.local.data.get('lastTo:myinvestor'), '2026-11-07');
});

test('blocking issues or new portfolio via bridge reuse FH tab at reviewUrl without pending JSON', async () => {
  env.fhTabs = [{ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: false, windowId: 1 }];
  env.bridgeResponder = (message) => {
    if (message.action === 'status') return { ok: true, data: { signedIn: true, portfolios: [] } };
    if (message.action === 'upload-import') {
      return {
        ok: true,
        data: {
          applyReady: false,
          blockingCount: 2,
          needsAmendConfirm: false,
          sessionId: 'sess-2',
          reviewUrl: '/carteras/importar?sesion=sess-2',
        },
      };
    }
    return { ok: false };
  };

  await deliver('update', 'p-1');
  assert.equal(env.created.length, 0);
  assert.deepEqual(env.updated, [
    { tabId: FH_TAB_ID, active: true, url: `${DEFAULT_ORIGIN}/carteras/importar?sesion=sess-2` },
  ]);
  assert.equal(env.session.data.has('pending'), false);
  assert.equal(env.local.data.has('lastTo:myinvestor'), false);
  const { run } = await send({ type: 'status', broker: 'myinvestor' }, popup);
  assert.equal(run.status, 'delivered');
  assert.equal(run.reviewUrl, '/carteras/importar?sesion=sess-2');
});

test('cancel notifies the broker tab, marks run cancelled and clears FIRMA badge', async () => {
  env.tabAnswer = { ok: true };
  const started = await send(
    { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'update', from: '2026-08-10', to: '2026-11-07' },
    popup,
  );
  await send({ type: 'progress', runId: started.run.id, line: 'Esperando firma…', signature: true }, brokerTab);
  assert.equal(env.badges.at(-1), 'FIRMA');

  const res = await send({ type: 'cancel', broker: 'myinvestor', runId: started.run.id }, popup);
  assert.equal(res.ok, true);
  assert.equal(res.run.status, 'cancelled');
  assert.equal(env.badges.at(-1), '');
  assert.ok(env.sentToTabs.some((entry) => entry.tabId === TAB && entry.message.type === 'collect-cancel'));
});

test('fallback without FH tab delivers bundle once via take-bundle and records lastTo only then', async () => {
  await deliver();
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
  assert.equal(env.local.data.has('lastTo:myinvestor'), false);
  const taken = await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage());
  assert.deepEqual(taken, { bundle: valid, bundleMessage: 'financial-hub:myinvestor-api-bundle' });
  assert.equal(env.local.data.get('lastTo:myinvestor'), '2026-11-07');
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

test('a tampered origin setting falls back to Financial Hub for opening and taking the bundle', async () => {
  await env.local.set({ origin: 'https://evil.example' });
  await deliver();
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage('https://evil.example')), {});
  assert.equal((await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage())).bundle, valid);
});

test('a developer localhost origin receives the bundle and Financial Hub then does not', async () => {
  await env.local.set({ origin: 'http://localhost:3000' });
  await deliver();
  assert.deepEqual(env.created, ['http://localhost:3000/carteras/importar?broker=myinvestor&modo=nueva']);
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage()), {});
  assert.equal((await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage('http://localhost:3000'))).bundle, valid);
});

test('when Financial Hub cannot be opened the pending bundle is dropped and the read fails', async () => {
  env.createFails = true;
  await deliver();
  assert.equal(env.session.data.has('pending'), false);
  const { run } = await send({ type: 'status', broker: 'myinvestor' }, popup);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /No se pudo abrir Financial Hub: no tab/);
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, importPage()), {});
});

test('popup-only messages are refused from a tab, and unknown messages are not answered', async () => {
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
});

test('only Financial Hub and localhost are allowed import origins and safe navigation stays on origin', () => {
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
    setTimeout,
    clearTimeout,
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
  // Matching same-origin response resolves the bridge reply.
  for (const fn of [...windowListeners]) {
    fn({ source: fakeWindow, origin: DEFAULT_ORIGIN, data: { type: 'financial-hub:ext-response', requestId, ok: true, data: { signedIn: true, portfolios: [] } } });
  }
  assert.deepEqual(structuredClone(await replyPromise), { ok: true, data: { signedIn: true, portfolios: [] } });
});
