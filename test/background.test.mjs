import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { DEFAULT_ORIGIN, allowedOrigin, fromImportPage, importOrigin } from '../src/origins.js';

// The service worker runs here against an in-memory `chrome`: its message listener is the one it
// registers on load, so these tests drive the real handlers. Security: a bundle only ever leaves
// for Financial Hub's import page (or a developer's localhost), and only once.

const EXTENSION = 'extension-id';
const TAB = 7;
const BROKER_URL = 'https://newapp.myinvestor.es/app/home';
const valid = JSON.stringify({
  format: 'financial-hub/myinvestor-api',
  version: 1,
  capturedAt: '2026-11-07T10:00:00.000Z',
  range: { from: '2026-08-10', to: '2026-11-07' },
  fundOrders: [],
  stockOrders: [],
  cash: [],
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

const env = { listener: null, session: area(), local: area(), created: [], tabAnswer: null, createFails: false };
globalThis.chrome = {
  runtime: { id: EXTENSION, getManifest: () => ({ version: '0.1.0' }), onMessage: { addListener: (listener) => (env.listener = listener) } },
  storage: { session: env.session, local: env.local },
  tabs: {
    onUpdated: { addListener() {} },
    async sendMessage(_tabId, message) {
      return message.type === 'collect' ? env.tabAnswer : null;
    },
    async create({ url }) {
      if (env.createFails) throw new Error('no tab');
      env.created.push(url);
    },
  },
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
async function deliver() {
  env.tabAnswer = { ok: true };
  const started = await send({ type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'sync', mode: 'new', from: '2026-08-10', to: '2026-11-07' }, popup);
  assert.equal(started.run.status, 'running');
  assert.deepEqual(await send({ type: 'collected', runId: started.run.id, ok: true, bundle: valid }, brokerTab), { ok: true });
}

beforeEach(() => {
  env.session.data.clear();
  env.local.data.clear();
  env.created.length = 0;
  env.createFails = false;
});

test('a delivered bundle is handed to the import page once and records its last day', async () => {
  await deliver();
  assert.deepEqual(env.created, [`${DEFAULT_ORIGIN}/carteras/importar?broker=myinvestor&modo=nueva`]);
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
  assert.equal(await send({ type: 'toString' }, popup), undefined);
  assert.equal(await send(null, popup), undefined);
});

test('a tab without the adapter fails the read with advice to reload it', async () => {
  env.tabAnswer = null;
  const started = await send({ type: 'start', broker: 'myinvestor', tabId: TAB, purpose: 'download', mode: 'update', from: '2026-08-10', to: '2026-11-07' }, popup);
  assert.equal(started.run.status, 'failed');
  assert.match(started.run.error, /Recarga la pestaña de MyInvestor/);
});

test('only Financial Hub and localhost are allowed import origins', () => {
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
  assert.equal(fromImportPage(importPage(DEFAULT_ORIGIN, '/carteras/importar/'), DEFAULT_ORIGIN), true);
  assert.equal(fromImportPage(importPage(DEFAULT_ORIGIN, '/carteras/importarx'), DEFAULT_ORIGIN), false);
});

// Distribution: `http://localhost/*` stays in the published manifest for contributors, and is
// exactly the developer origin allowed above; no other plain-HTTP or extra Financial Hub origin.
test('the manifest grants Financial Hub only on its own origin and localhost', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const importScript = manifest.content_scripts.find((entry) => entry.js.includes('src/financial-hub.js'));
  assert.deepEqual(importScript.matches, [`${DEFAULT_ORIGIN}/carteras/importar*`, 'http://localhost/carteras/importar*']);
  assert.equal(importScript.all_frames, undefined);
  const plain = manifest.host_permissions.filter((pattern) => pattern.startsWith('http:'));
  assert.deepEqual(plain, ['http://localhost/*']);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
});
