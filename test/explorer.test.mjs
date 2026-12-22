import { afterEach, expect, test } from 'bun:test';
import { readRecording, startRecording } from '../src/explorer.js';

const original = { fetch: globalThis.fetch, window: globalThis.window, location: globalThis.location, xhr: globalThis.XMLHttpRequest };
afterEach(() => {
  delete globalThis.__fhExplorer;
  Object.assign(globalThis, { fetch: original.fetch, window: original.window, location: original.location, XMLHttpRequest: original.xhr });
});

test('the API map keeps the shape of the calls and drops values hidden in paths, keys and query names', async () => {
  const body = { 'ana.perez@example.com': { balance: 10 }, items: [{ isin: 'ES0000000001', 'ES0000000001': 1, settlementDate: '2026-01-02' }] };
  globalThis.window = globalThis;
  globalThis.location = { href: 'https://broker.test/app' };
  globalThis.XMLHttpRequest = class {};
  globalThis.fetch = async () => Response.json(body);
  startRecording();
  await window.fetch('https://api.broker.test/v2/users/ana.perez%40example.com/cash-accounts/12345/ES0000000001/orders?ana@example.com=1&from=x');
  const [record] = readRecording();
  expect(record.path).toBe('https://api.broker.test/v2/users/{id}/cash-accounts/{id}/{isin}/orders');
  expect(record.query).toEqual(['{key}', 'from']);
  expect(record.response).toEqual({
    '{key}': { balance: 'number' },
    items: [{ isin: 'string', '{key}': 'number', settlementDate: 'date' }],
  });
});
