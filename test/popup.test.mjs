// FH-380: the real popup threw before either action reached the worker.
// Run the manifest entry in a clean browser. Only the extension APIs are simulated.
import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

function exercisePopup(scenario) {
  const blocked = scenario === 'blocked';
  const button = (id) => document.getElementById(id);
  const fail = (error) => { document.documentElement.dataset.failure ??= String(error); };
  addEventListener('error', (event) => fail(event.message));
  addEventListener('unhandledrejection', (event) => fail(event.reason));
  // Recent, so the range itself needs no signature.
  const opened = Date.now();
  const daysAgo = (days) => new Date(opened - days * 86_400_000).toISOString().slice(0, 10);
  const starts = [];
  const calls = [];
  let respond;
  let access = false;
  Object.assign(window.chrome, {
    tabs: { query: async () => [{ id: 7, url: scenario === 'app' ? 'https://app.financial-hub.es/carteras/importar?broker=myinvestor' : 'https://newapp.myinvestor.es/' }], sendMessage: async () => ({}) },
    storage: { onChanged: { addListener() {} } },
    action: { setBadgeText: async () => {} },
    permissions: { contains: async () => access, request: async (asked) => { calls.push(asked); return (access = ['preview', 'unsure'].includes(scenario) || calls.length > 1); } },
    scripting: { executeScript: async () => [] },
    runtime: {
      async sendMessage(message) {
        if (message.type === 'version-status') return { status: blocked ? 'unsupported' : 'current' };
        if (message.type === 'fh-status') return { connected: true, signedIn: true, portfolios: [{ id: 'demo', name: 'Cuenta A',
          coverage: scenario === 'unknown' ? null : { marginDays: 7,
          families: ['cash', 'funds'].map((family) => ({ family, importedThrough: daysAgo(10) })) } }, { id: 'other', name: 'Cuenta B', coverage: null }] };
        if (message.type === 'status' && scenario === 'waiting') return { run: { id: 'r1', broker: 'myinvestor',
          status: 'waiting', startedAt: Date.now(), updatedAt: Date.now(), lines: ['A la espera'], bundle: '{}' } };
        if (message.type === 'status' && (scenario === 'preview' || scenario === 'gone' || scenario === 'unsure')) return { run: { id: 'r1', broker: 'myinvestor',
          status: 'preview', origin: 'https://app.financial-hub.es', startedAt: Date.now(), updatedAt: Date.now(), lines: [],
          preview: { counts: { create: 1 }, portfolioName: scenario === 'gone' ? 'Cuenta C' : 'Cuenta B',
            portfolioId: scenario === 'gone' ? 'gone' : 'other', unknown: scenario === 'unsure' } } };
        if (['open-delivery', 'cancel', 'open-run', 'open-fh'].includes(message.type)) {
          calls.push(message);
          return message.type === 'cancel' ? { run: { id: 'r1', broker: 'myinvestor', status: 'cancelled', startedAt: Date.now(), lines: [] } } : {};
        }
        if (message.type === 'start') {
          starts.push(message);
          return new Promise((resolve) => { respond = resolve; });
        }
        return {};
      },
    },
  });
  const check = (condition, reason) => { if (!condition) throw new Error(reason); };
  addEventListener('load', async () => {
    const sync = button('sync'), download = button('download');
    if (scenario === 'app') {
      // On the app itself: it is offered, a «no» says what to do, and a later «yes» goes on.
      check(!button('app-access').hidden && !button('allow-app').hidden, 'the permission is not offered');
      button('allow-app').click();
      await scheduler.yield();
      check(calls[0]?.origins.join() === 'https://app.financial-hub.es/*', 'asks for something else');
      check(button('notice').textContent.includes('importar en financial-hub.es'), 'a refusal says nothing');
      check(!button('allow-app').hidden, 'it cannot be given later');
      button('allow-app').click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      check(button('allow-app').hidden && button('notice').hidden, 'given, but still asked');
      document.documentElement.dataset.passed = 'yes';
      return;
    }
    // Nobody hears of the app before being on it (a read started there says so by itself).
    check(['preview', 'gone', 'unsure'].includes(scenario) || !document.body.innerText.includes('app.financial-hub'), 'the app is named');
    check(!button('controls').hidden && !sync.hidden, 'MyInvestor controls missing');
    check(sync.disabled === blocked && !download.disabled, 'incorrect initial version gate');
    if (scenario === 'unsure') {
      await scheduler.yield();
      check(button('preview-outcome').textContent.includes('No sabemos si se ha importado') && !button('see-portfolio').hidden, 'an unknown outcome is not told');
      check(!button('confirm-apply').disabled && button('confirm-apply').textContent === 'Volver a confirmar', 'it cannot be confirmed again');
      button('see-portfolio').click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      check(calls.at(-1).type === 'open-run' && calls.at(-1).portfolio === true, 'the portfolio is not opened');
      document.documentElement.dataset.passed = 'yes';
      return;
    }
    if (scenario === 'gone') {
      // The portfolio of the preview is no longer listed. Once discarded, what is shown is what is sent.
      await scheduler.yield();
      const select = button('portfolio');
      check(select.value === 'gone' && select.selectedOptions[0].textContent === 'Cuenta C', 'the held portfolio is not shown');
      sync.click();
      check(starts.length === 0, 'reads for another portfolio than the one shown');
      button('discard-preview').click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      sync.click();
      const shown = select.selectedOptions[0]?.textContent ?? '';
      check(starts.length === 0, `shows «${shown}» and reads for ${starts[0]?.portfolioId}`);
      check(!button('notice').hidden && button('notice').textContent.includes('Elige la cartera'), 'does not ask to choose');
      select.value = 'demo';
      select.dispatchEvent(new Event('change'));
      sync.click();
      check(starts[0]?.portfolioId === 'demo', 'cannot start with the one chosen');
      document.documentElement.dataset.passed = 'yes';
      return;
    }
    if (scenario === 'preview') {
      await scheduler.yield();
      // The header offers financial-hub.es for the next read; this one is confirmed where it was started.
      check(!button('fh-status-text').textContent.includes('app.'), 'the header is not about the next read');
      check(button('preview-site').textContent.includes('app.financial-hub.es'), 'the pending preview does not say its site');
      check(button('review-link').textContent.includes('app.financial-hub.es'), 'the review does not say its site');
      // Reopened, the selector would offer the first portfolio: it stays on the one being confirmed.
      check(button('preview-site').textContent.includes('Cuenta B'), 'the preview does not say its portfolio');
      check(button('portfolio').value === 'other' && button('portfolio').disabled, 'the selector shows another portfolio');
      button('review-link').click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      check(calls[0]?.origins && calls[1]?.type === 'open-run' && calls[1].runId === 'r1', 'the review opens somewhere else');
      button('discard-preview').click();
      check(calls[2]?.type === 'cancel' && calls[2].runId === 'r1', 'a preview cannot be discarded');
      document.documentElement.dataset.passed = 'yes';
      return;
    }
    if (scenario === 'waiting') {
      await scheduler.yield();
      check(!button('delivered-card').hidden && !button('discard').hidden, 'waiting read not shown');
      check(button('run-title').textContent.startsWith('Esperando a Financial Hub'), 'waiting read announced as sent');
      button('open-delivered').click();
      button('discard').click();
      check(calls[0]?.type === 'open-delivery' && calls[1]?.type === 'cancel' && calls[1].runId === 'r1', 'waiting actions');
      document.documentElement.dataset.passed = 'yes';
      return;
    }
    if (scenario === 'unknown') {
      sync.click();
      check(starts.length === 0 && !button('notice').hidden, 'an update without a known start must not read');
      button('use-manual-date').click();
      button('manual-date').value = '2026-02-15';
      sync.click();
      check(starts[0]?.from === '2026-02-01', 'a picked day must work without coverage');
      document.documentElement.dataset.passed = 'yes';
      return;
    }
    if (blocked) sync.click();
    else {
      check(button('range-note').textContent.includes('acciones'), 'a kind never imported is not mentioned');
      check(/no se comprueba/i.test(button('range-note').textContent), 'what is not looked for is not told');
      check(!button('range-badge').textContent.includes('Sin firma'), 'promises no signature before looking');
      sync.click();
      check(sync.disabled && download.disabled, 'actions still enabled while starting');
      download.click();
      const request = starts[0];
      check(starts.length === 1 && request.purpose === 'sync' && request.portfolioId === 'demo'
        && request.from === daysAgo(17) && request.history?.families.join() === 'stocks' && request.mode === 'update' && request.tabId === 7 && request.broker === 'myinvestor', 'invalid update');
      respond({ ok: false, error: 'offline' });
      await scheduler.yield();
      check(!sync.disabled && !download.disabled && !button('notice').hidden, 'cannot retry a rejected start');
      sync.click();
      respond({ ok: true, run: { broker: 'myinvestor', status: 'preview', origin: 'https://financial-hub.es', startedAt: Date.now(),
        lines: [], preview: { counts: { create: 2, noop: 1 }, portfolioId: 'demo', portfolioName: 'Cuenta A' } } });
      await scheduler.yield();
      check(starts[1]?.purpose === 'sync' && !button('preview-card').hidden &&
        !button('confirm-apply').disabled, 'missing preview after retry');
      check(button('tab-new').disabled, 'another target can be chosen with a preview pending');
      button('discard-preview').click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      check(!button('portfolio').disabled && !button('tab-new').disabled, 'still held once discarded');
      button('tab-new').click();
    }
    download.click();
    const request = starts.at(-1);
    check(starts.length === (blocked ? 1 : 3) && request.purpose === 'download', 'invalid download');
    if (!blocked) check(request.mode === 'new' && request.portfolioId === null, 'wrong target for new account');
    respond({ ok: true, run: { broker: 'myinvestor', status: 'running', startedAt: Date.now(), lines: [] } });
    await scheduler.yield();
    check(sync.disabled && download.disabled && !button('progress-wrap').hidden, 'missing reading state');
    document.documentElement.dataset.passed = 'yes';
  });
}

test('MyInvestor popup starts sync and download, respects version blocks and unknown starts, and recovers from errors', async () => {
  const chrome = process.env.CHROME_BIN || Bun.which('google-chrome') || Bun.which('chromium');
  if (!chrome) throw new Error('Set CHROME_BIN to a Chrome or Chromium executable');
  const root = resolve(process.env.EXTENSION_ROOT || import.meta.dir + '/..');
  const { action } = await Bun.file(root + '/manifest.json').json();
  const popup = await Bun.file(root + '/' + action.default_popup).text();
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/' + action.default_popup) {
        const setup = '<script>(' + exercisePopup.toString() + ')(' + JSON.stringify(url.searchParams.get('scenario')) + ')</script>';
        return new Response(popup.replace('</head>', setup + '</head>'), {
          headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'" },
        });
      }
      if (/^\/src\/[\w/-]+\.js$/.test(url.pathname)) return new Response(Bun.file(root + url.pathname));
      return new Response(null, { status: 404 });
    },
  });
  mkdirSync('.scratch', { recursive: true });
  const profile = mkdtempSync(resolve('.scratch/popup-'));
  try {
    for (const suffix of ['', '?scenario=blocked', '?scenario=unknown', '?scenario=waiting', '?scenario=preview', '?scenario=gone', '?scenario=unsure', '?scenario=app']) {
      const result = await Bun.$`${chrome} --headless --disable-background-networking --no-first-run --user-data-dir=${profile} --virtual-time-budget=3000 --dump-dom ${new URL(action.default_popup + suffix, server.url)}`.quiet();
      const tag = result.text().match(/<html[^>]*>/)?.[0];
      expect(tag).not.toContain('data-failure');
      expect(tag).toContain('data-passed="yes"');
    }
  } finally {
    server.stop(true);
    rmSync(profile, { recursive: true, force: true });
  }
}, 30000);
