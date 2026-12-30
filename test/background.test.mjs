import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'bun:test';
import { APP_ORIGIN, DEFAULT_ORIGIN, allowedOrigin, fromImportPage, importOrigin, originMatchPattern, originUrl } from '../src/origins.js';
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
    async remove(keys) {
      for (const key of [keys].flat()) data.delete(key);
    },
  };
}

const env = {
  listener: null,
  installed: null,
  session: area(),
  local: area(),
  created: [],
  updated: [],
  fhTabs: [],
  tabAnswer: null,
  collectRequest: null,
  bridgeResponder: null,
  createFails: false,
  access: false,
  scripts: [],
  injected: [],
};

// Keep service-worker version checks offline and deterministic (no real network or timer waits).
globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });

/** A tab as the extension sees it: without its address when it has no permission for the site. */
const seen = (tab) => (env.access || !tab.url.startsWith(`${APP_ORIGIN}/`) ? tab : { ...tab, url: undefined });

globalThis.chrome = {
  permissions: {
    contains: async () => env.access,
    onAdded: { addListener: (listener) => (env.accessGiven = listener) },
    onRemoved: { addListener: (listener) => (env.accessTaken = listener) },
  },
  scripting: {
    getRegisteredContentScripts: async () => env.scripts,
    registerContentScripts: async (scripts) => void env.scripts.push(...scripts),
    unregisterContentScripts: async () => void (env.scripts = []),
    executeScript: async ({ target }) => void env.injected.push(target.tabId),
  },
  runtime: {
    id: EXTENSION,
    getManifest: () => ({ version: '0.2.0' }),
    onMessage: { addListener: (listener) => (env.listener = listener) },
    onInstalled: { addListener: (listener) => (env.installed = listener) },
  },
  storage: { session: env.session, local: env.local },
  tabs: {
    onUpdated: { addListener: (listener) => (env.tabUpdated = listener) },
    /** Like Chrome: only the tabs of the asked site, without its port, and none it may not see. */
    async query({ url }) {
      return env.fhTabs.filter((tab) => seen(tab).url?.startsWith([url].flat()[0].slice(0, -2)));
    },
    async get(tabId) {
      const found = env.fhTabs.find((tab) => tab.id === tabId);
      if (!found) throw new Error('No tab with id');
      return seen(found);
    },
    async update(tabId, props) {
      env.updated.push({ tabId, ...props });
      const found = env.fhTabs.find((t) => t.id === tabId);
      if (found && props.url) found.url = props.url;
      return found;
    },
    async sendMessage(tabId, message) {
      if (message.type === 'collect') {
        env.collectRequest = message;
        return env.tabAnswer;
      }
      if (message.type === 'fh-hello' && !env.injected.includes(tabId)) throw new Error('Receiving end does not exist.');
      if (message.type === 'fh-bridge') return env.bridgeResponder ? env.bridgeResponder(message, tabId) : null;
      return null;
    },
    async create({ url }) {
      if (env.createFails) throw new Error('no tab');
      env.created.push(url);
      const tab = { id: 99 + env.created.length, url, active: true };
      env.fhTabs.push(tab);
      return tab;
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

const readState = async () => (await send({ type: 'status', broker: 'myinvestor' }, popup)).run;
/** The import page as the tab the extension opened (or moved) for the read. */
const deliveryPage = async () => {
  const { deliveryTabId } = await readState();
  const tab = env.fhTabs.find((item) => item.id === deliveryTabId);
  return { tab: { id: tab.id }, frameId: 0, origin: new URL(tab.url).origin, url: tab.url };
};
const takeBundle = async (sender) =>
  send({ type: 'take-bundle', broker: 'myinvestor' }, sender ?? (await deliveryPage()));
/** Takes the bundle and confirms it reached the page, as the content script does. */
async function collect(sender) {
  const page = sender ?? (await deliveryPage());
  const answer = await takeBundle(page);
  if (answer.bundle) await send({ type: 'bundle-handed', runId: answer.runId }, page);
  return answer;
}

/** Runs a sync read up to the delivery of its bundle, as the popup and the adapter do. */
async function deliver(mode = 'new', portfolioId = null, bundle = valid) {
  env.tabAnswer = { ok: true };
  const started = await send(
    { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode, from: '2026-08-10', to: '2026-11-07', portfolioId },
    popup,
  );
  assert.equal(started.run.status, 'running');
  assert.deepEqual(await send({ type: 'collected', runId: started.run.id, ok: true, bundle }, brokerTab), { ok: true });
  return started.run;
}

/** The read is on hold and nothing was opened or loaded; the user opens a page for it. */
async function openHeld() {
  const run = await readState();
  assert.equal(run.status, 'waiting');
  assert.ok(run.hold);
  assert.deepEqual([env.created, env.updated], [[], []]);
  await send({ type: 'open-delivery', broker: 'myinvestor' }, popup);
}

beforeEach(() => {
  env.session.data.clear();
  env.local.data.clear();
  env.created.length = 0;
  env.updated.length = 0;
  env.fhTabs = [];
  env.bridgeResponder = null;
  env.createFails = false;
  env.access = false;
  env.scripts = [];
  env.injected = [];
});

test('a read is delivered only once the page confirms it, survives a lost answer and leaves no date behind', async () => {
  const run = await deliver();
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
  const page = await deliveryPage();
  const answer = { bundle: valid, bundleMessage: 'financial-hub:myinvestor-api-bundle', runId: run.id, url: env.created[0] };
  // The page reloads before the answer arrives: the bundle is still there for the next request.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await takeBundle(page), answer);
    assert.equal((await readState()).status, 'waiting');
  }

  // Only that read, from its own page, can be confirmed.
  await send({ type: 'bundle-handed', runId: 'another-read' }, page);
  await send({ type: 'bundle-handed', runId: run.id }, { ...page, tab: { id: FH_TAB_ID } });
  await send({ type: 'bundle-handed', runId: run.id }, brokerTab);
  assert.equal((await readState()).status, 'waiting');
  await send({ type: 'bundle-handed', runId: run.id }, page);
  const taken = await readState();
  assert.equal(taken.status, 'delivered');
  assert.equal(taken.bundle, undefined);
  assert.equal(env.local.data.size, 0);

  // Confirming again changes nothing, and nothing is handed twice.
  await send({ type: 'bundle-handed', runId: run.id }, page);
  assert.deepEqual(await readState(), taken);
  assert.deepEqual(await takeBundle(page), {});
});

test('only the page opened for a read, on its own portfolio, receives it', async () => {
  const A = 'pf_0123456789abcdef0123456789abcdef';
  const B = 'pf_fedcba9876543210fedcba9876543210';
  const pageOf = (id) => `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=actualizar&cartera=${id}`;
  env.fhTabs = [{ id: FH_TAB_ID, url: pageOf(B), active: true, windowId: 1 }];
  await deliver('update', A);
  await openHeld();
  const own = await deliveryPage();
  assert.equal(own.url, pageOf(A));
  for (const other of [
    { ...own, tab: { id: FH_TAB_ID }, url: pageOf(B) },
    { ...own, tab: { id: FH_TAB_ID } }, // same address, another tab
    { ...own, url: pageOf(B) }, // its tab, moved to another portfolio
    { ...own, url: `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=actualizar` },
    { ...own, url: `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva` },
  ])
    assert.deepEqual(await takeBundle(other), {}, `${other.tab.id} ${other.url}`);

  // Its tab is gone: the read keeps waiting until the user opens it again.
  env.fhTabs = env.fhTabs.filter((tab) => tab.id === FH_TAB_ID);
  assert.deepEqual(await takeBundle({ ...own, tab: { id: FH_TAB_ID }, url: pageOf(B) }), {});
  assert.equal((await readState()).status, 'waiting');
  await send({ type: 'open-delivery', broker: 'myinvestor' }, popup);
  assert.equal((await collect()).bundle, valid);
  assert.equal((await readState()).status, 'delivered');
});

test('an update without a chosen portfolio is never uploaded or confirmed: the import page asks for it', async () => {
  env.fhTabs = [{ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: true, windowId: 1 }];
  const actions = [];
  env.bridgeResponder = (message) => {
    actions.push(message.action);
    if (message.action === 'status') return { ok: true, data: { signedIn: true, portfolios: [] } };
    return { ok: true, data: { applyReady: true, blockingCount: 0, sessionId: 's', receiptId: 's', compilationHash: 'h' } };
  };
  await deliver('update', null);
  assert.equal(actions.includes('upload-import'), false);
  assert.equal((await readState()).status, 'waiting');
  assert.equal((await deliveryPage()).url, `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=actualizar`);
  assert.equal((await send({ type: 'confirm-apply', broker: 'myinvestor' }, popup)).ok, false);
});

test('opening a review leaves an import in progress alone', async () => {
  const importing = { id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`, active: true, windowId: 1 };
  env.fhTabs = [importing];
  env.bridgeResponder = (message) =>
    message.action === 'status'
      ? { ok: true, data: { signedIn: true, portfolios: [] } }
      : { ok: true, data: { applyReady: false, blockingCount: 1, sessionId: '7', reviewUrl: '/carteras/importar?sesion=7' } };
  await deliver('update', 'pf_0123456789abcdef0123456789abcdef');
  assert.deepEqual(env.updated, []);
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?sesion=7`]);
});

test('the adapter is told which kinds of order the portfolio never imported, and nothing else', async () => {
  env.tabAnswer = { ok: true };
  const start = { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'update', from: '2026-08-10', to: '2026-11-07' };
  for (const [history, sent] of [
    [{ from: '2018-01-01', families: ['stocks'] }, { from: '2018-01-01', families: ['stocks'] }],
    [{ from: '2026-08-10', families: ['stocks'] }, null],
    [{ from: '2018-01-01', families: ['cash', 'other'] }, null],
    [{ from: 'ayer', families: ['funds'] }, null],
    [undefined, null],
  ]) {
    env.session.data.clear();
    await send({ ...start, history }, popup);
    assert.deepEqual(env.collectRequest.history, sent, JSON.stringify(history));
  }
});

test('a read whose Financial Hub tab cannot open fails and keeps no bundle', async () => {
  env.createFails = true;
  await deliver();
  const run = await readState();
  assert.equal(run.status, 'failed');
  assert.equal(run.bundle, undefined);
  assert.deepEqual(await takeBundle(importPage()), {});
});

test('a sync started with an import open leaves it alone and waits for the user to open another page', async () => {
  // The page announces itself only when it mounts: focusing the open one would deliver nothing,
  // and reloading it would drop what it already holds.
  const open = `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`;
  for (const url of [open, `${DEFAULT_ORIGIN}/carteras/importar?sesion=12`]) {
    env.session.data.clear();
    env.created.length = 0;
    env.updated.length = 0;
    env.fhTabs = [{ id: FH_TAB_ID, url, active: true, windowId: 1 }];
    await deliver();
    await openHeld();
    assert.deepEqual(env.created, [open]);
    assert.deepEqual(env.updated, []);
    assert.equal((await readState()).status, 'waiting');
    assert.equal((await collect()).bundle, valid);
    assert.equal((await readState()).status, 'delivered');
  }
});

test('a read nobody collected is never replaced: it is collected or discarded first', async () => {
  await deliver();
  const first = await readState();
  for (const purpose of ['sync', 'download']) {
    const refused = await send(
      { type: 'start', broker: 'myinvestor', tabId: TAB, purpose, mode: 'new', from: '2026-08-10', to: '2026-11-08' },
      popup,
    );
    assert.equal(refused.ok, false);
    assert.match(refused.error, /aún no ha confirmado/);
    assert.equal(refused.run.id, first.id);
  }
  assert.equal((await collect()).bundle, valid);

  // Discarding is explicit, drops the bundle, and never rewrites a read that was collected.
  env.fhTabs = [];
  await deliver();
  const second = await readState();
  const secondPage = await deliveryPage();
  assert.equal((await send({ type: 'cancel', broker: 'myinvestor', runId: first.id }, popup)).run.status, 'waiting');
  assert.equal((await send({ type: 'cancel', broker: 'myinvestor', runId: second.id }, popup)).run.status, 'cancelled');
  assert.equal((await readState()).bundle, undefined);
  assert.deepEqual(await takeBundle(secondPage), {});
  env.fhTabs = [];
  const third = await deliver();
  await collect();
  assert.equal((await send({ type: 'cancel', broker: 'myinvestor', runId: third.id }, popup)).run.status, 'delivered');
});

test('going to Financial Hub reopens the page of a waiting read and only focuses a collected one', async () => {
  const url = `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`;
  const other = { id: FH_TAB_ID, url, active: true, windowId: 1 };
  env.fhTabs = [other];
  await deliver();
  await openHeld();
  const [, own] = env.fhTabs;
  await send({ type: 'open-delivery', broker: 'myinvestor' }, popup);
  assert.deepEqual(env.updated, [{ tabId: own.id, active: true, url }]);

  env.updated.length = 0;
  await collect();
  await send({ type: 'open-delivery', broker: 'myinvestor' }, popup);
  assert.deepEqual(env.updated, [{ tabId: own.id, active: true }]);

  // Its tab was closed while waiting: another page collects it, not the one already mounted.
  env.session.data.clear();
  env.fhTabs = [other];
  await deliver();
  env.fhTabs = [other];
  env.created.length = 0;
  await send({ type: 'open-delivery', broker: 'myinvestor' }, popup);
  assert.deepEqual(env.created, [url]);
  assert.deepEqual(await send({ type: 'open-delivery', broker: 'myinvestor' }, brokerTab), { ok: false });
});

test('an update handed to the import page stays on the portfolio its dates were chosen for', async () => {
  await deliver('update', 'pf_0123456789abcdef0123456789abcdef');
  assert.deepEqual(env.created, [
    `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=actualizar&cartera=pf_0123456789abcdef0123456789abcdef`,
  ]);
});

test('installing or updating forgets the dates earlier versions kept', async () => {
  await env.local.set({ 'lastTo:myinvestor': '2026-11-07', origin: 'http://localhost:3000' });
  await env.installed();
  assert.deepEqual([...env.local.data.keys()], ['origin']);
});

test('take-bundle ignores any sender that is not the top frame of the configured import page', async () => {
  await deliver();
  const own = await deliveryPage();
  const refused = [
    { ...importPage('https://evil.example'), tab: own.tab },
    { ...importPage('https://financial-hub.es.evil.example'), tab: own.tab },
    { ...importPage('http://localhost:3000'), tab: own.tab },
    { ...importPage(DEFAULT_ORIGIN, '/cartera'), tab: own.tab },
    { ...own, frameId: 3 },
    { ...own, tab: undefined },
    { ...own, origin: 'https://evil.example' },
    { ...own, url: 'not a url' },
    { ...brokerTab },
  ];
  for (const sender of refused) assert.deepEqual(await send({ type: 'take-bundle', broker: 'myinvestor' }, sender), {});
  assert.deepEqual(await send({ type: 'take-bundle', broker: 'other' }, own), {});
  assert.equal(await send({ type: 'take-bundle', broker: 'myinvestor' }, { ...own, id: 'another-extension' }), undefined);
  assert.equal((await collect(own)).bundle, valid);
});

test('tampered origin falls back to Financial Hub; developer localhost origin isolates delivery', async () => {
  await env.local.set({ origin: 'https://evil.example' });
  await deliver();
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
  assert.deepEqual(await takeBundle({ ...importPage('https://evil.example'), tab: (await deliveryPage()).tab }), {});
  assert.equal((await collect()).bundle, valid);

  env.fhTabs = [];
  await env.local.set({ origin: 'http://localhost:3000' });
  await deliver();
  assert.equal(env.created.at(-1), 'http://localhost:3000/carteras/importar?broker=myinvestor&modo=nueva');
  assert.deepEqual(await takeBundle({ ...importPage(), tab: (await deliveryPage()).tab }), {});
  assert.equal((await collect()).bundle, valid);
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
  const run = await readState();
  assert.equal(run.bundle, undefined);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /token is a forbidden key/);
});

test('only the two sites of Financial Hub and localhost are allowed import origins, safe navigation and downloadUrl stay allowlisted', () => {
  assert.equal(allowedOrigin(DEFAULT_ORIGIN), true);
  assert.equal(allowedOrigin(APP_ORIGIN), true);
  assert.equal(allowedOrigin('http://localhost'), true);
  assert.equal(allowedOrigin('http://localhost:3000'), true);
  for (const origin of [
    'https://localhost:3000',
    'http://localhost.evil.example',
    'http://127.0.0.1:3000',
    'http://financial-hub.es',
    'https://www.financial-hub.es',
    'https://app.financial-hub.es/',
    'http://app.financial-hub.es',
    'https://app.financial-hub.es:8443',
    'https://x.app.financial-hub.es',
    'https://app-financial-hub.es',
    'https://*.financial-hub.es',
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
// exactly the developer origin allowed above; no other plain-HTTP origin and no wildcard.
test('the manifest grants only financial-hub.es and localhost, and leaves the app as an optional permission', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const fhScript = manifest.content_scripts.find((entry) => entry.js.includes('src/financial-hub.js'));
  assert.deepEqual(fhScript.matches, [`${DEFAULT_ORIGIN}/*`, 'http://localhost/*']);
  assert.deepEqual(manifest.host_permissions, ['https://newapp.myinvestor.es/*', ...fhScript.matches]);
  // The app is not public yet: Chrome's own pages would name a required permission to everyone.
  assert.deepEqual(manifest.optional_host_permissions, [`${APP_ORIGIN}/*`]);
  const { optional_host_permissions: _optional, ...shown } = manifest;
  assert.equal(JSON.stringify(shown).includes('app.financial-hub'), false);
  assert.equal(fhScript.all_frames, undefined);
  // The import page announces itself once, when it mounts: a script loaded later would miss it.
  assert.equal(fhScript.run_at, 'document_start');
  assert.deepEqual(manifest.permissions, ['storage', 'activeTab', 'scripting']);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
});

test('financial-hub.js relays fh-bridge requests over same-origin postMessage and ignores foreign responses', async () => {
  const vm = await import('node:vm');
  const script = new vm.Script(readFileSync(new URL('../src/financial-hub.js', import.meta.url), 'utf8'));
  const windowListeners = new Set();
  const posted = [];
  const later = [];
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
    setTimeout: (run, ms) => later.push({ run, ms }),
    clearTimeout: () => {},
    chrome: {
      runtime: {
        getManifest: () => ({ version: '0.4.0' }),
        onMessage: { addListener: (fn) => (runtimeListener = fn) },
        sendMessage: async () => ({}),
      },
    },
  });

  const replyPromise = new Promise((resolve) => {
    // The tab moved to another site after it was chosen: nothing of the request reaches that page.
    let refused = null;
    for (const origin of [APP_ORIGIN, undefined]) {
      const kept = runtimeListener({ type: 'fh-bridge', origin, action: 'upload-import', payload: { bundle: valid } }, null, (answer) => (refused = answer));
      assert.equal(kept, false);
      assert.equal(refused.ok, false);
    }
    assert.equal(posted.length, 0);
    const keptOpen = runtimeListener({ type: 'fh-bridge', origin: DEFAULT_ORIGIN, action: 'status', payload: { broker: 'myinvestor' } }, null, resolve);
    assert.equal(keptOpen, true);
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].targetOrigin, DEFAULT_ORIGIN);
  assert.equal(posted[0].data.type, 'financial-hub:ext-request');
  assert.equal(posted[0].data.action, 'status');
  assert.equal(posted[0].data.version, '0.4.0');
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

  // The page was still starting and missed it: the question about the session, which writes nothing,
  // is asked again and given up before the popup looks stuck; an upload is never sent twice.
  posted.length = later.length = 0;
  let answer = null;
  runtimeListener({ type: 'fh-bridge', origin: DEFAULT_ORIGIN, action: 'status', payload: {} }, null, (value) => (answer = value));
  const [giveUp, ...again] = later;
  assert.ok(giveUp.ms <= 15_000 && again.length > 0 && again.every(({ ms }) => ms < giveUp.ms));
  for (const { run } of again) run();
  assert.equal(new Set(posted.map(({ data }) => data.requestId)).size, 1);
  assert.equal(posted.length, 1 + again.length);
  giveUp.run();
  assert.equal(answer.ok, false);
  posted.length = later.length = 0;
  runtimeListener({ type: 'fh-bridge', origin: DEFAULT_ORIGIN, action: 'upload-import', payload: {} }, null, () => {});
  assert.deepEqual([posted.length, later.length], [1, 1]);
  // Financial Hub asks for the outcome for up to 75 seconds, plus its last reads.
  later.length = 0;
  runtimeListener({ type: 'fh-bridge', origin: DEFAULT_ORIGIN, action: 'apply-import', payload: {} }, null, (value) => (answer = value));
  assert.ok(later[0].ms > 130_000);
  later[0].run();
  assert.equal(answer.silent, true);
});

// Two sites, one of them not public yet: a read must never end in the one the user did not start from.
const appImport = `${APP_ORIGIN}/carteras/importar?broker=myinvestor`;
const appTab = () => ({ id: FH_TAB_ID, url: appImport, active: true, windowId: 1 });
/** The import page of a tab asks for a read, as its content script does when it opens. */
const announce = (tab, broker = 'myinvestor') =>
  send({ type: 'take-bundle', broker }, { tab: { id: tab.id }, frameId: 0, origin: new URL(tab.url).origin, url: tab.url });
const destination = async () => (await send({ type: 'fh-status', broker: 'myinvestor' }, popup)).origin;

test('a read goes to financial-hub.es unless the user comes from the import page of app.financial-hub.es', async () => {
  env.access = true;
  const app = appTab();
  env.fhTabs = [app];
  // Having the app open is not starting there, nor is a page that asks for another broker.
  assert.equal(await destination(), DEFAULT_ORIGIN);
  await announce(app, 'other');
  assert.equal(await destination(), DEFAULT_ORIGIN);
  await deliver();
  assert.equal(env.created.at(-1), `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`);
  await collect();

  // The user opens the import page there: the next read is its own, up to the review.
  await announce(app);
  assert.equal(await destination(), APP_ORIGIN);
  // It left the import page, or was closed: back to the default.
  app.url = `${APP_ORIGIN}/carteras`;
  assert.equal(await destination(), DEFAULT_ORIGIN);
  app.url = appImport;
  env.fhTabs = [];
  assert.equal(await destination(), DEFAULT_ORIGIN);

  // The last import page opened wins.
  const web = { id: 50, url: `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor`, active: false, windowId: 1 };
  env.fhTabs = [app, web];
  await announce(app);
  await announce(web);
  assert.equal(await destination(), DEFAULT_ORIGIN);
});

test('a read started from app.financial-hub.es stays there, whatever is opened meanwhile', async () => {
  env.access = true;
  const web = { id: 50, url: `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`, active: true, windowId: 1 };
  const app = appTab();
  env.fhTabs = [web, app];
  await announce(app);
  env.tabAnswer = { ok: true };
  const { run } = await send(
    { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'new', from: '2026-08-10', to: '2026-11-07' },
    popup,
  );
  assert.equal(run.origin, APP_ORIGIN);
  await announce(web);
  assert.equal(await destination(), DEFAULT_ORIGIN);
  await send({ type: 'collected', runId: run.id, ok: true, bundle: valid }, brokerTab);
  await openHeld();
  assert.deepEqual(env.created, [`${appImport}&modo=nueva`]);
  const own = await deliveryPage();
  // The same page of the other site, even in the read's own tab, gets nothing.
  assert.deepEqual(await takeBundle({ ...own, origin: DEFAULT_ORIGIN, url: own.url.replace(APP_ORIGIN, DEFAULT_ORIGIN) }), {});
  assert.deepEqual(await takeBundle({ ...own, tab: { id: web.id }, origin: DEFAULT_ORIGIN, url: web.url }), {});
  assert.equal((await collect(own)).bundle, valid);
  assert.equal((await readState()).status, 'delivered');
});

test('the review and the confirmation of a read started from app.financial-hub.es happen there', async () => {
  env.access = true;
  const web = { id: 50, url: `${DEFAULT_ORIGIN}/carteras`, active: true, windowId: 1 };
  const other = { id: 51, url: `${APP_ORIGIN}/carteras`, active: true, windowId: 1 };
  const app = appTab();
  env.fhTabs = [web, other, app];
  await announce(app);
  const calls = [];
  let applied = null;
  env.bridgeResponder = (message, tabId) => {
    calls.push([message.action, message.origin, tabId]);
    if (message.action === 'apply-import') applied = message.payload;
    if (message.action === 'status') return { ok: true, data: { signedIn: true, portfolios: [] } };
    if (message.action === 'apply-import') return { ok: true, data: { portfolioUrl: '/carteras/pf_1' } };
    return { ok: true, data: { applyReady: true, blockingCount: 0, sessionId: '7', compilationHash: 'h', portfolioId: PORTFOLIO_A, portfolioName: 'Cuenta A', counts: { create: 1 } } };
  };
  await deliver('update', PORTFOLIO_A);
  assert.equal((await readState()).status, 'preview');
  const answer = await send({ type: 'confirm-apply', broker: 'myinvestor' }, popup);
  assert.equal(answer.run.status, 'applied');
  // The confirmation names what the popup showed: Financial Hub refuses anything else.
  assert.deepEqual(applied, { sessionId: '7', compilationHash: 'h', portfolioId: PORTFOLIO_A });
  assert.deepEqual(calls, ['status', 'upload-import', 'apply-import'].map((action) => [action, APP_ORIGIN, FH_TAB_ID]));
});

/** A tab loads another address: Chrome reports the start and the end of that navigation. */
function navigate(tab, ...urls) {
  for (const url of urls) {
    tab.url = url;
    env.tabUpdated(tab.id, { status: 'loading' }, { ...seen(tab) });
  }
  env.tabUpdated(tab.id, { status: 'complete' }, { ...seen(tab) });
}

test('the tab the extension opens to connect counts for the site where that same opening ends, and no later one', async () => {
  env.access = true;
  const open = async (...urls) => {
    env.session.data.clear();
    env.fhTabs = [];
    await send({ type: 'open-fh' }, popup);
    assert.equal(env.created.at(-1), `${DEFAULT_ORIGIN}/carteras`);
    navigate(env.fhTabs[0], ...urls);
    return env.fhTabs[0];
  };
  // Redirected by Financial Hub while it opened.
  const redirected = await open(`${APP_ORIGIN}/carteras`);
  assert.equal(await destination(), APP_ORIGIN);
  navigate(redirected, `${APP_ORIGIN}/acciones`);
  assert.equal(await destination(), APP_ORIGIN);
  // The user leaves: coming back by hand is not starting there.
  navigate(redirected, 'https://example.org/');
  navigate(redirected, `${APP_ORIGIN}/carteras`);
  assert.equal(await destination(), DEFAULT_ORIGIN);

  // It opened on financial-hub.es and the user goes to the app later, in the same tab.
  const stayed = await open(`${DEFAULT_ORIGIN}/carteras`);
  navigate(stayed, `${APP_ORIGIN}/carteras`);
  assert.equal(await destination(), DEFAULT_ORIGIN);

  await open('https://app.financial-hub.es.evil.example/carteras');
  assert.equal(await destination(), DEFAULT_ORIGIN);
});

// «It could not be imported» makes people import again; the server may still be writing.
test('a confirmation nobody answered is never a failure, and the popup is not blocked meanwhile', async () => {
  const own = { id: 50, url: `${DEFAULT_ORIGIN}/carteras`, active: true, windowId: 1 };
  const clean = { applyReady: true, blockingCount: 0, sessionId: '7', compilationHash: 'h', portfolioId: PORTFOLIO_A };
  let confirm = null;
  env.fhTabs = [own];
  env.bridgeResponder = (message) => {
    if (message.action === 'apply-import') return confirm();
    return { ok: true, data: message.action === 'status' ? { signedIn: true, portfolios: [] } : clean };
  };
  await deliver('update', PORTFOLIO_A);
  const press = () => send({ type: 'confirm-apply', broker: 'myinvestor' }, popup);

  // While it goes on, the popup opens, says so, and nothing else can be done with that read.
  let end = null;
  confirm = () => new Promise((resolve, reject) => (end = { resolve, reject }));
  const pending = press();
  const during = await readState();
  assert.ok(during.preview.confirmingAt);
  assert.match((await press()).error, /Ya se está confirmando/);
  assert.equal((await send({ type: 'cancel', broker: 'myinvestor', runId: during.id }, popup)).run.status, 'preview');
  const start = { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'new', from: '2026-08-10', to: '2026-11-07' };
  assert.equal((await send(start, popup)).busy, true);
  // Its tab is closed: whether it was written is not known.
  end.reject(new Error('The message channel closed before a response was received.'));
  const closed = await pending;
  assert.deepEqual([closed.ok, closed.unknown, closed.error, closed.run.preview.unknown], [false, true, null, true]);

  // Nor when it takes too long, or when the page itself cannot tell.
  for (const answer of [{ ok: false, silent: true, error: 'x' }, { ok: false, errorCode: 'OUTCOME_UNKNOWN', error: 'x' }, undefined]) {
    confirm = () => answer;
    assert.equal((await press()).unknown, true);
  }
  // A «no» of the page is one, and leaves nothing in doubt.
  confirm = () => ({ ok: false, error: 'La vista previa ha cambiado.' });
  const refused = await press();
  assert.deepEqual([refused.unknown, refused.error, refused.run.preview.unknown], [false, 'La vista previa ha cambiado.', false]);
  confirm = () => ({ ok: true, data: { portfolioUrl: '/carteras/pf_1' } });
  assert.equal((await press()).run.status, 'applied');
});

test('without its permission the app is never seen, named or used, even with its import page open', async () => {
  const app = appTab();
  env.fhTabs = [app];
  assert.deepEqual(await send({ type: 'fh-status', broker: 'myinvestor' }, popup), { connected: false, origin: DEFAULT_ORIGIN, sentToApp: false });
  // Not even a popup or a page that names it gets there.
  env.tabAnswer = { ok: true };
  const start = { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'new', from: '2026-08-10', to: '2026-11-07', origin: APP_ORIGIN };
  const { run } = await send(start, popup);
  assert.equal(run.origin, DEFAULT_ORIGIN);
  await send({ type: 'collected', runId: run.id, ok: true, bundle: valid }, brokerTab);
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
  assert.equal(app.url, appImport);
  assert.deepEqual([env.scripts, env.injected], [[], []]);
});

test('its permission starts the script in the open page, which is where the user comes from; taking it away stops it', async () => {
  const settled = () => send({ type: 'status', broker: 'myinvestor' }, popup); // after what is queued
  const app = appTab();
  env.fhTabs = [app];
  env.access = true;
  env.accessGiven();
  await settled();
  assert.deepEqual(env.scripts.map(({ matches, js, runAt }) => [matches, js, runAt]), [[[`${APP_ORIGIN}/*`], ['src/financial-hub.js'], 'document_start']]);
  assert.deepEqual(env.injected, [app.id]);
  assert.equal(await destination(), APP_ORIGIN);

  // An update drops registered scripts: they come back, once.
  env.scripts = [];
  await env.installed();
  await env.installed();
  await settled();
  assert.equal(env.scripts.length, 1);

  // Taken away while reading: the bundle is kept and nothing goes elsewhere.
  env.tabAnswer = { ok: true };
  const { run } = await send(
    { type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'new', from: '2026-08-10', to: '2026-11-07' },
    popup,
  );
  assert.equal(run.origin, APP_ORIGIN);
  env.access = false;
  env.accessTaken();
  await send({ type: 'collected', runId: run.id, ok: true, bundle: valid }, brokerTab);
  assert.deepEqual(env.scripts, []);
  const kept = await readState();
  assert.deepEqual([kept.status, kept.hold, kept.bundle, env.created, env.updated], ['waiting', 'access', valid, [], []]);
  assert.deepEqual(await send({ type: 'open-delivery', broker: 'myinvestor' }, popup), { ok: false, access: false });
  assert.deepEqual(env.created, []);

  env.access = true;
  await send({ type: 'open-delivery', broker: 'myinvestor' }, popup);
  assert.equal((await collect()).bundle, valid);
});

test('the popup offers the app only once Financial Hub itself takes there the tab it opened', async () => {
  const offline = globalThis.fetch;
  const status = () => send({ type: 'fh-status', broker: 'myinvestor' }, popup);
  let redirects = false;
  globalThis.fetch = async (url, init) =>
    init?.redirect === 'manual' ? { type: redirects ? 'opaqueredirect' : 'basic' } : offline(url, init);
  // The user went there by hand: the site does not redirect yet.
  await send({ type: 'open-fh' }, popup);
  navigate(env.fhTabs[0], `${APP_ORIGIN}/carteras`);
  assert.equal((await status()).sentToApp, false);
  redirects = true;
  assert.equal((await status()).sentToApp, true);
  env.access = true;
  env.accessGiven();
  await status();
  assert.equal(await destination(), APP_ORIGIN);
  globalThis.fetch = offline;
});

// The same site can be open twice, with another person's session or another task: a read belongs to
// the tab it was started from.
test('a read is uploaded and confirmed only in its own tab; if it is gone nothing takes its place', async () => {
  const own = { id: 50, url: `${DEFAULT_ORIGIN}/carteras`, active: false, windowId: 1 };
  const other = { id: 51, url: `${DEFAULT_ORIGIN}/carteras/pf_1`, active: true, windowId: 1 };
  const clean = { applyReady: true, blockingCount: 0, sessionId: '7', compilationHash: 'h', portfolioId: PORTFOLIO_A, reviewUrl: '/carteras/importar?sesion=7' };
  const calls = [];
  env.bridgeResponder = (message, tabId) => {
    calls.push([message.action, tabId]);
    return { ok: true, data: message.action === 'status' ? { signedIn: true, portfolios: [] } : clean };
  };
  env.tabAnswer = { ok: true };
  const start = async () => {
    env.session.data.clear();
    env.created.length = env.updated.length = calls.length = 0;
    env.fhTabs = [own, other];
    const { run } = await send(
      { type: 'start', broker: 'myinvestor', tabId: TAB, fhTabId: own.id, origin: DEFAULT_ORIGIN, purpose: 'sync', mode: 'update', from: '2026-08-10', to: '2026-11-07', portfolioId: PORTFOLIO_A },
      popup,
    );
    return () => send({ type: 'collected', runId: run.id, ok: true, bundle: valid }, brokerTab);
  };

  // Closed while reading, while it says who is signed in, or while it uploads: whatever failed,
  // nothing is opened and no other tab gets the bundle until the user says so.
  const close = () => (env.fhTabs = [other]);
  const answered = env.bridgeResponder;
  for (const moment of ['reading', 'status', 'upload-import']) {
    const finish = await start();
    if (moment === 'reading') close();
    env.bridgeResponder = (message, tabId) => {
      const answer = answered(message, tabId);
      if (message.action !== moment) return answer;
      close();
      throw new Error('The message port closed before a response was received.');
    };
    await finish();
    const run = await readState();
    assert.deepEqual([run.status, run.hold, run.bundle], ['waiting', 'closed', valid], moment);
    assert.match(run.lines.at(-1), /donde empezaste se ha cerrado/);
    assert.deepEqual([env.created, env.updated], [[], []], moment);
    assert.equal(calls.some(([, tabId]) => tabId !== own.id), false, moment);
    assert.deepEqual(await takeBundle({ tab: { id: other.id }, frameId: 0, origin: DEFAULT_ORIGIN, url: importUrlOf(PORTFOLIO_A) }), {});
    await send({ type: 'open-delivery', broker: 'myinvestor' }, popup);
    assert.deepEqual([env.created, env.updated], [[importUrlOf(PORTFOLIO_A)], []], moment);
    assert.equal((await collect()).bundle, valid);
  }

  // Closed just as its import page was about to load in it.
  let finish = await start();
  env.bridgeResponder = () => ({ ok: true, data: { signedIn: false, portfolios: [] } });
  const { update } = chrome.tabs;
  chrome.tabs.update = async () => {
    close();
    throw new Error('No tab with id');
  };
  await finish();
  chrome.tabs.update = update;
  assert.deepEqual([(await readState()).hold, env.created], ['closed', []]);

  // Still there after a failure: its own tab takes it, and only that one.
  finish = await start();
  await finish();
  assert.deepEqual([env.created, env.updated.map(({ tabId, url }) => [tabId, url])], [[], [[own.id, importUrlOf(PORTFOLIO_A)]]]);
  assert.deepEqual(await takeBundle({ tab: { id: other.id }, frameId: 0, origin: DEFAULT_ORIGIN, url: importUrlOf(PORTFOLIO_A) }), {});
  assert.equal((await collect()).bundle, valid);
  own.url = `${DEFAULT_ORIGIN}/carteras`;
  env.bridgeResponder = answered;

  // Closed with the preview on screen: it is not confirmed elsewhere, and the review opens apart.
  finish = await start();
  await finish();
  assert.deepEqual(calls, [['status', own.id], ['upload-import', own.id]]);
  env.fhTabs = [other];
  const refused = await send({ type: 'confirm-apply', broker: 'myinvestor' }, popup);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /donde empezaste se ha cerrado/);
  assert.equal(calls.length, 2);
  const run = await readState();
  assert.equal(run.status, 'preview');
  await send({ type: 'open-run', broker: 'myinvestor', runId: run.id }, popup);
  assert.deepEqual([env.created, env.updated], [[`${DEFAULT_ORIGIN}/carteras/importar?sesion=7`], []]);
  // A preview can be dropped: until then the popup keeps to its portfolio.
  assert.equal((await send({ type: 'cancel', broker: 'myinvestor', runId: run.id }, popup)).run.status, 'cancelled');
});

test('an answer that does not say nothing blocks the import is never confirmed from the popup', async () => {
  env.fhTabs = [{ id: FH_TAB_ID, url: `${DEFAULT_ORIGIN}/carteras`, active: true, windowId: 1 }];
  const clean = { applyReady: true, blockingCount: 0, sessionId: '7', compilationHash: 'h', portfolioId: PORTFOLIO_A };
  for (const [data, status] of [
    [clean, 'preview'],
    [{ ...clean, blockingCount: undefined }, 'delivered'],
    [{ ...clean, applyReady: 'yes' }, 'delivered'],
    [{ ...clean, compilationHash: { a: 1 } }, 'delivered'],
    [{ ...clean, portfolioId: PORTFOLIO_B }, 'delivered'], // not the one the user chose
    [{ ...clean, portfolioId: undefined }, 'delivered'],
    [{ ...clean, sessionId: 7 }, 'waiting'], // no review to open: the import page takes the bundle
  ]) {
    env.session.data.clear();
    env.bridgeResponder = (message) =>
      message.action === 'status' ? { ok: true, data: { signedIn: true, portfolios: [] } } : { ok: true, data };
    await deliver('update', PORTFOLIO_A);
    assert.equal((await readState()).status, status, JSON.stringify(data));
  }
});

const PORTFOLIO_A = 'pf_0123456789abcdef0123456789abcdef';
const PORTFOLIO_B = 'pf_fedcba9876543210fedcba9876543210';
const importUrlOf = (id) => `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=actualizar&cartera=${id}`;

/**
 * The real content script in a page that listens like the import page. `queue` holds the posted
 * messages until `flush` dispatches them, as the browser does; `answers` resolves each
 * `take-bundle` when the test says so.
 */
async function handoffPage(url = importUrlOf(PORTFOLIO_A)) {
  const vm = await import('node:vm');
  const script = new vm.Script(readFileSync(new URL('../src/financial-hub.js', import.meta.url), 'utf8'));
  const page = { listeners: [], queue: [], received: [], confirmed: [], answers: [] };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 2));
  const fakeWindow = {
    get location() {
      return new URL(page.url);
    },
    addEventListener: (_type, fn) => page.listeners.push(fn),
    removeEventListener: (_type, fn) => page.listeners.splice(page.listeners.indexOf(fn), 1),
    postMessage: (data) => page.queue.push(data),
  };
  const dispatch = (data) => {
    let stopped = false;
    const event = { source: fakeWindow, origin: DEFAULT_ORIGIN, data, stopImmediatePropagation: () => (stopped = true) };
    for (const fn of [...page.listeners]) if (!stopped) fn(event);
  };
  page.url = url;
  script.runInNewContext({
    window: fakeWindow,
    URL,
    crypto: globalThis.crypto,
    setTimeout: () => 0,
    clearTimeout: () => {},
    chrome: {
      runtime: {
        getManifest: () => ({ version: '0.4.0' }),
        onMessage: { addListener() {} },
        sendMessage(message) {
          if (message.type === 'take-bundle') return new Promise((resolve) => page.answers.push(resolve));
          page.confirmed.push(`${message.type}:${message.runId}`);
          return Promise.resolve({});
        },
      },
    },
  });
  // The page's own listener comes after the script's, injected before the page runs.
  page.listeners.push(({ data }) => data.type === 'financial-hub:myinvestor-api-bundle' && page.received.push(data.bundle));
  page.ask = async () => {
    dispatch({ type: 'financial-hub:import-ready', broker: 'myinvestor' });
    await settle();
  };
  page.answer = async () => {
    page.answers.shift()({
      bundle: valid, bundleMessage: 'financial-hub:myinvestor-api-bundle', runId: 'r1', url: importUrlOf(PORTFOLIO_A),
    });
    await settle();
  };
  page.flush = async () => {
    for (const data of page.queue.splice(0)) dispatch(data);
    await settle();
  };
  return page;
}

test('financial-hub.js confirms a read only after its page received it, and hands it once', async () => {
  const page = await handoffPage();
  await page.ask();
  await page.answer();
  assert.deepEqual([page.received, page.confirmed], [[], []]); // posted, not dispatched yet
  await page.flush();
  assert.deepEqual([page.received, page.confirmed], [[valid], ['bundle-handed:r1']]);
  // The confirmation was lost and the page asks again: it is confirmed again, not handed again.
  await page.ask();
  await page.answer();
  await page.flush();
  assert.deepEqual([page.received, page.confirmed], [[valid], ['bundle-handed:r1', 'bundle-handed:r1']]);
});

test('financial-hub.js never confirms a read that is still on its way', async () => {
  const page = await handoffPage();
  await page.ask();
  await page.ask();
  await page.answer();
  await page.answer();
  // Two requests answered before the first message is dispatched: a reload now would lose it.
  assert.deepEqual([page.received, page.confirmed], [[], []]);
  await page.flush();
  assert.deepEqual([page.received, page.confirmed], [[valid], ['bundle-handed:r1']]);

  // The page moves once the message is posted: it is stopped there, not confirmed, and not lost.
  const moved = await handoffPage();
  await moved.ask();
  await moved.answer();
  moved.url = importUrlOf(PORTFOLIO_B);
  await moved.flush();
  assert.deepEqual([moved.received, moved.confirmed], [[], []]);
  moved.url = importUrlOf(PORTFOLIO_A);
  await moved.ask();
  await moved.answer();
  await moved.flush();
  assert.deepEqual([moved.received, moved.confirmed], [[valid], ['bundle-handed:r1']]);
});

test('financial-hub.js posts nothing if the page moved to another destination before the answer', async () => {
  for (const elsewhere of [
    importUrlOf(PORTFOLIO_B),
    `${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`,
    `${DEFAULT_ORIGIN}/carteras/importar?sesion=12`,
    `${DEFAULT_ORIGIN}/carteras`,
    importUrlOf(PORTFOLIO_A).replace(DEFAULT_ORIGIN, APP_ORIGIN),
  ]) {
    const page = await handoffPage();
    await page.ask();
    page.url = elsewhere;
    await page.answer();
    await page.flush();
    assert.deepEqual([page.received, page.confirmed], [[], []], elsewhere);
    // Back on its portfolio, the read is still there to be handed.
    page.url = importUrlOf(PORTFOLIO_A);
    await page.ask();
    await page.answer();
    await page.flush();
    assert.deepEqual([page.received, page.confirmed], [[valid], ['bundle-handed:r1']], elsewhere);
  }
});

test('bridge upload with blocking issues reuses FH tab at reviewUrl without keeping the bundle', async () => {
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
  const run = await readState();
  assert.equal(run.status, 'delivered');
  assert.equal(run.bundle, undefined);
});
