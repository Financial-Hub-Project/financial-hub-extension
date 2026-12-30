// The popup: shows Financial Hub connection status, picks update vs new mode (an update starts
// where Financial Hub says the portfolio was last imported, or at a picked day), tracks granular progress with
// cancel support, confirms clean imports inline without leaving the broker tab, and offers a
// guided Explore checklist for contributing new products or brokers without personal data.

import { APP_ACCESS, hasAppAccess } from './access.js';
import { BROKERS, brokerForUrl } from './brokers.js';
import { matchExploreChecklist, MYINVESTOR_EXPLORE_CHECKLIST, readRecording, startRecording } from './explorer.js';
import { DEFAULT_NEW_FROM, OVERLAP_DAYS, rangeFor, showDay, todayOf } from './modes.js';
import { APP_ORIGIN, sameOrigin, siteName } from './origins.js';
import { apiMap, failureReport } from './report.js';
import { isConfirming, signaturePrompt } from './run.js';

const $ = (id) => document.getElementById(id);
const today = todayOf();
const TITLES = {
  running: 'Lectura en curso',
  preview: 'Lista para confirmar',
  applied: 'Cartera actualizada',
  waiting: 'Esperando a Financial Hub',
  delivered: 'Enviado a Financial Hub',
  ready: 'Paquete listo',
  saved: 'Paquete descargado',
  cancelled: 'Lectura cancelada',
  failed: 'La lectura falló',
};

const manifest = chrome.runtime.getManifest?.();
if (manifest?.version) $('version').textContent = `v${manifest.version}`;

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const broker = brokerForUrl(tab?.url);
const web = /^https?:/.test(tab?.url ?? '');

/** Current UI state. */
let currentMode = 'update';
let shown = null;
let fhState = { connected: false, signedIn: false, portfolios: [] };
let versionState = { status: 'unknown' };

function line(list, text, kind) {
  const item = document.createElement('li');
  item.textContent = text;
  if (kind) item.className = kind;
  list.append(item);
}

function notice(text, kind = 'error') {
  $('notice').textContent = text ?? '';
  $('notice').className = kind;
  $('notice').hidden = !text;
}

function save(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

const listed = () => (fhState.connected && fhState.signedIn ? fhState.portfolios : []);

/** The portfolio the selector shows, which is the only one ever sent. */
const selectedPortfolio = () => listed().find((item) => String(item.id) === $('portfolio').value) ?? null;

/** Why what the selector shows cannot be read for, or null. Without portfolios to choose, nothing is
 * shown and the import page asks for one. */
function unusableChoice() {
  if (currentMode !== 'update' || selectedPortfolio() || (!listed().length && !$('portfolio').value)) return null;
  return $('portfolio').value ? 'Esa cartera ya no está en Financial Hub: elige otra.' : 'Elige la cartera que quieres actualizar.';
}

function renderFhHeader() {
  const site = siteName(fhState.origin);
  $('fh-bar').hidden = false;
  $('fh-bar').className = '';
  if (fhState.connected && fhState.signedIn) {
    $('fh-bar').className = 'connected';
    const count = fhState.portfolios.length;
    $('fh-status-text').textContent =
      count === 1
        ? `Conectado a ${site} · ${fhState.portfolios[0].name || '1 cartera detectada'}`
        : count > 1
          ? `Conectado a ${site} · ${count} carteras detectadas`
          : `Conectado a ${site} (sin carteras de MyInvestor aún)`;
    $('open-fh').hidden = true;
  } else if (fhState.connected && !fhState.signedIn) {
    $('fh-bar').className = 'warn';
    $('fh-status-text').textContent = `Inicia sesión en ${site} para actualizar en 1 clic`;
    $('open-fh').textContent = `Ir a ${site}`;
    $('open-fh').hidden = false;
  } else if (fhState.tabOpen) {
    $('fh-status-text').textContent = `La página de ${site} no responde. Recárgala y vuelve a abrir esta ventana.`;
    $('open-fh').textContent = `Ir a ${site}`;
    $('open-fh').hidden = false;
  } else {
    $('fh-status-text').textContent = `Abre ${site} para actualizar en 1 clic`;
    $('open-fh').textContent = `Abrir ${site}`;
    $('open-fh').hidden = false;
  }
}

function populatePortfolios() {
  const select = $('portfolio');
  const previous = select.value;
  select.replaceChildren();
  const list = listed();
  $('portfolio-group').hidden = list.length === 0;
  for (const portfolio of list) {
    const option = document.createElement('option');
    option.value = String(portfolio.id);
    option.textContent = portfolio.name || `Cartera ${portfolio.id}`;
    select.append(option);
  }
  if (previous && list.some((item) => String(item.id) === previous)) select.value = previous;
  else if (list.length) select.value = String(list[0].id);
  holdPortfolio(shown);
}

/** While a preview waits to be confirmed, the selector shows its portfolio and no other: what is on
 * screen is what the button writes to. Another one can be chosen once it is confirmed or discarded. */
function holdPortfolio(run) {
  const select = $('portfolio');
  const held = run?.status === 'preview' ? run.preview : null;
  select.disabled = Boolean(held);
  $('tab-new').disabled = Boolean(held);
  if (!held) {
    // The one just released may not be among them. The browser would move on to the first by itself:
    // none is left chosen, and the user picks.
    const gone = !selectedPortfolio();
    for (const option of [...select.options]) if (!listed().some((item) => String(item.id) === option.value)) option.remove();
    if (gone) select.selectedIndex = -1;
    $('portfolio-group').hidden = !listed().length;
    return;
  }
  $('portfolio-group').hidden = false;
  const id = String(held.portfolioId);
  if (![...select.options].some((option) => option.value === id)) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = held.portfolioName ?? `Cartera ${id}`;
    select.append(option);
  }
  select.value = id;
  if (currentMode === 'new') setMode('update');
}

function currentRange() {
  const manual = $('use-manual-date').checked;
  const manualValue = $('manual-date').value;
  const portfolio = selectedPortfolio();
  const unusable = unusableChoice();
  if (unusable) return { mode: currentMode, error: unusable };
  return {
    mode: currentMode,
    portfolioId: currentMode === 'update' ? (portfolio?.id ? String(portfolio.id) : null) : null,
    portfolio,
    ...rangeFor({
      mode: currentMode,
      since: currentMode === 'update' && manual,
      from: manual ? manualValue : '',
      today,
      recentDays: broker.recentDays,
      coverage: portfolio?.coverage,
      defaultNewFrom: broker.launchDate ?? DEFAULT_NEW_FROM,
    }),
  };
}

/** Why the start of an update is unknown, and what to do about it. */
function unknownStart() {
  const pick = 'o elige una fecha en «Opciones avanzadas»';
  if (!fhState.connected || !fhState.signedIn)
    return `Abre Financial Hub con tu sesión iniciada para leer desde lo último que importaste, ${pick}.`;
  if (!fhState.portfolios.length) return `Aún no tienes una cartera de ${broker.name}: usa «Importar desde cero».`;
  return `Financial Hub no ha podido decir hasta qué día llega esta cartera: vuelve a abrir esta ventana, ${pick}.`;
}

/** What only the cash movements show, so looking at the order lists cannot find it. */
const ONLY_IN_CASH = 'ventas de derechos, traspasos de valores o dividendos';
const FAMILY_NAMES = { cash: 'efectivo', funds: 'fondos', stocks: 'acciones ni ETF' };
/** «no tiene fondos ni acciones ni ETF importados» */
const missingText = (missing) => `Esta cartera no tiene ${missing.map((name) => FAMILY_NAMES[name]).join(' ni ')} importados`;

function setMode(mode) {
  currentMode = mode === 'new' ? 'new' : 'update';
  $('tab-update').setAttribute('aria-selected', String(currentMode === 'update'));
  $('tab-new').setAttribute('aria-selected', String(currentMode === 'new'));
  $('update-panel').hidden = currentMode !== 'update';
  $('new-panel').hidden = currentMode !== 'new';
  refresh();
}

function refresh() {
  if (!broker) return;
  const manual = $('use-manual-date').checked;
  $('manual-date-wrap').hidden = !manual;
  $('manual-date-hint').textContent =
    currentMode === 'update'
      ? `Se leerán ${OVERLAP_DAYS} días antes de la fecha elegida para solapar sin duplicados.`
      : 'Por defecto se lee automáticamente desde el lanzamiento de MyInvestor (01/01/2018).';

  const range = currentRange();
  $('sync').textContent = currentMode === 'new' ? 'Importar cuenta en Financial Hub' : 'Actualizar cartera';

  if (currentMode === 'update') {
    const badge = $('range-badge');
    const note = $('range-note');
    if (range.error) {
      badge.className = 'badge warn';
      badge.textContent = range.error;
      note.textContent = '';
    } else if (range.unknown) {
      badge.className = 'badge warn';
      badge.textContent = 'Falta saber desde qué día leer';
      note.textContent = unknownStart();
    } else if (!range.needsSignature && range.history) {
      badge.className = 'badge warn';
      badge.textContent = `Desde ${showDay(range.from)} · Puede pedir firma en la app`;
    } else if (!range.needsSignature) {
      badge.className = 'badge ok';
      badge.textContent = `Desde ${showDay(range.from)} · Sin firma en el móvil`;
    } else {
      badge.className = 'badge warn';
      badge.textContent = `Desde ${showDay(range.from)} · >${broker.recentDays} días · Pedirá firma en la app`;
    }
    if (!range.error && !range.unknown) {
      const missing = range.missing.length ? missingText(range.missing) : null;
      if (range.overlap.source === 'coverage') {
        note.textContent = missing
          ? `${missing}. Se buscarán órdenes ejecutadas antes de esa fecha: si hay alguna, se leerá todo el historial, con firma. No se comprueba lo que solo consta en el efectivo (${ONLY_IN_CASH}): si lo tuviste, elige una fecha anterior en «Opciones avanzadas».`
          : `Desde lo último importado (${showDay(range.overlap.edge)}), con ${range.portfolio.coverage.marginDays} días de margen. Lo ya importado no se duplica.`;
      } else if (range.overlap.source === 'missing') {
        note.textContent = `${missing}: se leerá todo el historial. Puedes elegir otra fecha en «Opciones avanzadas».`;
      } else {
        note.textContent = `Fecha manual: se leerá desde ${showDay(range.from)} (${OVERLAP_DAYS} días antes del ${showDay(range.overlap.edge)}).${missing ? ` ${missing}: lo anterior a esa fecha no se leerá.` : ''}`;
      }
    }
  } else {
    const startText = range.from ? showDay(range.from) : showDay(broker.launchDate ?? DEFAULT_NEW_FROM);
    $('new-range-text').textContent = `Leerá todo el historial automáticamente desde el ${startText} hasta hoy (${showDay(today)}).`;
  }
}

function renderVersionBanner() {
  const banner = $('version-banner');
  if (versionState.status === 'unsupported') {
    banner.hidden = false;
    banner.className = 'error';
    $('version-title').textContent = `Versión obsoleta (v${versionState.currentVersion})`;
    $('version-text').textContent =
      `Actualiza a la v${versionState.latestVersion} para poder sincronizar sin errores.`;
    $('version-update').textContent = `Descargar v${versionState.latestVersion}`;
  } else if (versionState.status === 'update-available') {
    banner.hidden = false;
    banner.className = 'warn';
    $('version-title').textContent = `Nueva versión disponible: v${versionState.latestVersion}`;
    $('version-text').textContent =
      versionState.changelog || 'Descarga la última versión para tener todas las mejoras.';
    $('version-update').textContent = 'Actualizar';
  } else {
    banner.hidden = true;
  }
}

function previewCounts(counts = {}) {
  const added =
    counts.create ?? counts.new ?? counts.inserted ?? counts.newCount ?? counts.added ?? counts.toImport ?? 0;
  const existing =
    counts.noop ?? counts.existing ?? counts.alreadyImported ?? counts.existingCount ?? counts.skipped ?? counts.duplicates ?? 0;
  return { added: Number(added) || 0, existing: Number(existing) || 0 };
}

function setReading(busy) {
  $('sync').disabled = busy || versionState.status === 'unsupported';
  $('download').disabled = busy;
}

function render(run) {
  const held = shown?.status === 'preview';
  shown = run;
  if (broker && (held || run?.status === 'preview')) {
    holdPortfolio(run);
    refresh();
  }
  const running = run?.status === 'running';
  setReading(running);
  $('run').hidden = !run;
  const name = BROKERS.find((item) => item.id === run?.broker)?.name ?? run?.broker;

  // A pending signature goes first, above everything: the read waits for the user's phone.
  const prompt = signaturePrompt(run, name);
  $('signature').hidden = !prompt;
  $('signature-title').textContent = prompt?.title ?? '';
  $('signature-text').textContent = prompt?.text ?? '';

  if (!run) return;
  const at = new Date(run.startedAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  $('run-title').textContent = `${TITLES[run.status] ?? run.status} · ${name} · ${at}`;

  // Progress bar + Cancel button while running.
  $('progress-wrap').hidden = !running;
  if (running) {
    const progress = run.progress;
    $('progress-label').textContent = progress?.label ?? run.lines.at(-1) ?? 'Iniciando lectura…';
    if (progress && Number.isFinite(progress.current) && Number.isFinite(progress.total) && progress.total > 0) {
      $('progress-bar').max = progress.total;
      $('progress-bar').value = Math.min(progress.current, progress.total);
    } else {
      $('progress-bar').removeAttribute('value');
    }
    $('cancel').disabled = false;
  }

  // The read's own site, which may not be the one the header offers for the next read.
  const site = siteName(run.origin);
  $('review-link').textContent = `Revisar en ${site}`;
  $('open-portfolio').textContent = `Ver cartera en ${site}`;
  $('open-delivered').textContent = run.hold ? `Abrir ${site}` : `Ir a ${site}`;

  // Inline preview card when clean update is ready to apply.
  const isPreview = run.status === 'preview' && Boolean(run.preview);
  $('preview-card').hidden = !isPreview;
  if (isPreview) {
    const { added, existing } = previewCounts(run.preview.counts);
    const warnings = Number(run.preview.warningCount ?? 0);
    const holder = $('preview-counts');
    holder.replaceChildren();
    const chip = (text, cls) => {
      const span = document.createElement('span');
      span.className = `badge ${cls}`;
      span.textContent = text;
      holder.append(span);
    };
    chip(`+${added} ${added === 1 ? 'nuevo' : 'nuevos'}`, 'ok');
    chip(`${existing} ya importados`, 'neutral');
    if (warnings > 0) chip(`${warnings} ${warnings === 1 ? 'aviso' : 'avisos'}`, 'warn');
    const { portfolioId, portfolioName } = run.preview;
    $('preview-site').textContent =
      `Se añade a «${portfolioName ?? `Cartera ${portfolioId}`}», en ${new URL(run.origin).host}.`;
    const busy = isConfirming(run, Date.now());
    const unknown = !busy && (run.preview.unknown || Number.isFinite(run.preview.confirmingAt));
    $('preview-outcome').hidden = !busy && !unknown;
    $('preview-outcome').textContent = busy
      ? 'Confirmando. Puede tardar más de un minuto; puedes cerrar esta ventana, pero no la pestaña de Financial Hub.'
      : 'No sabemos si se ha importado. Mira la cartera antes de repetir; si vuelves a confirmar, no se importa dos veces.';
    $('see-portfolio').hidden = !unknown;
    for (const id of ['confirm-apply', 'review-link', 'discard-preview']) $(id).disabled = busy;
    $('confirm-apply').textContent = busy ? 'Confirmando…' : unknown ? 'Volver a confirmar' : 'Confirmar y actualizar cartera';
  }

  // Applied confirmation card.
  $('applied-card').hidden = run.status !== 'applied';

  // Handed to Financial Hub: collected there for review, or still waiting for it.
  const waiting = run.status === 'waiting';
  $('delivered-card').hidden = !waiting && run.status !== 'delivered';
  $('delivered-card').className = waiting ? 'card warn' : 'card';
  $('discard').hidden = !waiting;
  if (!$('delivered-card').hidden) {
    $('delivered-text').textContent = run.lines.at(-1) ?? 'Revisa y confirma la importación en Financial Hub.';
  }

  $('log').replaceChildren();
  run.lines.forEach((text, index) =>
    line($('log'), text, prompt && index === run.lines.length - 1 ? 'signature-line' : undefined),
  );
  if (running) line($('log'), `Puedes cerrar esta ventana: la lectura sigue en la pestaña de ${name} (no la cierres).`, 'hint');
  if (run.status === 'failed') line($('log'), run.error, 'error');
  $('save').hidden = run.status !== 'ready';
  $('report').hidden = run.status !== 'failed' || !run.report;
}

/** Saves a finished download on this computer only; the service worker then drops it. */
async function saveBundle(run) {
  save(`${run.broker}-bundle-${today}.json`, run.bundle);
  await chrome.runtime.sendMessage({ type: 'saved', broker: run.broker, runId: run.id });
}

async function start(purpose) {
  notice(null);
  const range = currentRange();
  if (range.error) return notice(range.error);
  // Guessing the start could skip movements; a download is only for tests.
  if (range.unknown && purpose === 'sync') return notice(unknownStart(), 'warn');
  setReading(true);
  const answer = await chrome.runtime
    .sendMessage({
      type: 'start',
      broker: broker.id,
      tabId: tab.id,
      purpose,
      mode: range.mode,
      from: range.from,
      to: range.to,
      history: range.history,
      portfolioId: range.portfolioId,
      origin: fhState.origin,
      fhTabId: fhState.fhTabId,
    })
    .catch((error) => ({ ok: false, error: String(error.message ?? error) }));
  if (answer?.busy) notice('Ya hay una lectura en curso: espera a que termine o cancélala.', 'warn');
  else if (!answer?.ok) notice(answer?.error ?? 'No se pudo empezar la lectura.');
  render(answer?.run ?? shown);
}

// Check extension version and Financial Hub bridge status in parallel on popup open.
const [vRes, fhRes] = await Promise.all([
  chrome.runtime.sendMessage({ type: 'version-status' }).catch(() => null),
  chrome.runtime.sendMessage({ type: 'fh-status', broker: broker?.id ?? 'myinvestor' }).catch(() => null),
]);
versionState = vRes ?? { status: 'unknown' };
setReading(true);
renderVersionBanner();
fhState = fhRes ?? { connected: false, signedIn: false, portfolios: [] };
fhState.portfolios = Array.isArray(fhState.portfolios) ? fhState.portfolios : [];
renderFhHeader();

// app.financial-hub.es only appears here to someone already on it, or taken there by Financial Hub.
// Chrome asks for the permission once, on this click; if it closes this window, the service worker
// goes on (`permissions.onAdded`).
const onApp = sameOrigin(tab?.url, APP_ORIGIN);
const allowApp = () => chrome.permissions.request(APP_ACCESS).catch(() => false);
const REFUSED = 'Sin ese permiso no se puede entregar en app.financial-hub.es. Puedes importar en financial-hub.es: la cartera es la misma.';

async function renderAppAccess() {
  const access = (onApp || fhState.sentToApp) && (await hasAppAccess());
  $('app-access').hidden = !onApp && !fhState.sentToApp;
  $('allow-app').hidden = access;
  $('app-access-text').textContent = access
    ? 'La extensión puede entregar aquí. Elige MyInvestor en «Importar de un bróker», abre MyInvestor y pulsa la extensión allí.'
    : onApp
      ? 'Permite que la extensión entregue aquí tu cuenta de MyInvestor. Chrome te lo pregunta una vez.'
      : 'Financial Hub te ha llevado a app.financial-hub.es. Permite que la extensión entregue allí tu cuenta: Chrome te lo pregunta una vez.';
}
await renderAppAccess();
if (onApp) $('fh-bar').hidden = $('intro').hidden = true;

$('allow-app').addEventListener('click', async () => {
  const given = await allowApp();
  notice(given ? null : REFUSED, 'warn');
  await renderAppAccess();
  if (given && !onApp) notice('Permiso dado. Vuelve a abrir esta ventana para conectar.', 'ok');
});

/** Sends a message about a read of app.financial-hub.es only with its permission, asked again on this
 * click if it was taken away. */
async function sendAbout(run, message) {
  if (run?.origin === APP_ORIGIN && !(await allowApp())) return notice(REFUSED, 'warn');
  await chrome.runtime.sendMessage(message).catch(() => {});
}

$('version-update').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'open-update', url: versionState.downloadUrl }).catch(() => {});
});

$('open-fh').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'open-fh', origin: fhState.origin }).catch(() => {});
});

if (broker) {
  $('title').textContent = `Sincronizar ${broker.name}`;
  $('intro').hidden = true;
  $('manual-date').max = today;
  $('controls').hidden = false;
  $('sync').hidden = !broker.supported;
  populatePortfolios();
  $('tab-update').addEventListener('click', () => setMode('update'));
  $('tab-new').addEventListener('click', () => setMode('new'));
  $('portfolio').addEventListener('change', refresh);
  $('use-manual-date').addEventListener('change', refresh);
  $('manual-date').addEventListener('input', refresh);
  $('manual-date').addEventListener('change', refresh);
  $('sync').addEventListener('click', () => start('sync'));
  $('download').addEventListener('click', () => start('download'));
  refresh();

  // A tab opened before the extension was installed or reloaded has no adapter yet.
  const reachable = await chrome.tabs.sendMessage(tab.id, { type: 'collect-status' }).then(() => true, () => false);
  if (!reachable)
    notice(`Recarga la pestaña de ${broker.name}: la extensión se instaló o se actualizó después de abrirla.`, 'warn');
} else if (web) {
  $('intro').textContent =
    'Este bróker aún no está soportado. Puedes ayudar a añadirlo: explora su web y comparte el informe técnico sin datos personales.';
}

const status = (id) =>
  chrome.runtime.sendMessage({ type: 'status', broker: id }).then((answer) => answer?.run ?? null, () => null);
const runs = await Promise.all((broker ? [broker] : BROKERS).map((item) => status(item.id)));
render(runs.filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  for (const [key, { oldValue, newValue }] of Object.entries(changes)) {
    if (!key.startsWith('run:') || !newValue || (broker && newValue.broker !== broker.id)) continue;
    render(newValue);
    // A download that finishes while this window is open is saved at once.
    if (newValue.status === 'ready' && oldValue?.status === 'running' && oldValue.id === newValue.id) saveBundle(newValue);
  }
});

async function cancelShown() {
  if (!shown) return;
  notice(null);
  $('cancel').disabled = true;
  const answer = await chrome.runtime
    .sendMessage({ type: 'cancel', broker: shown.broker, runId: shown.id })
    .catch(() => null);
  if (answer?.run) render(answer.run);
}
$('cancel').addEventListener('click', cancelShown);
$('discard').addEventListener('click', cancelShown);
$('discard-preview').addEventListener('click', cancelShown);

$('confirm-apply').addEventListener('click', async () => {
  if (!shown || shown.status !== 'preview') return;
  notice(null);
  $('confirm-apply').disabled = true;
  const answer = await chrome.runtime
    .sendMessage({ type: 'confirm-apply', broker: shown.broker, runId: shown.id })
    .catch(() => null);
  // Without an answer the read itself says how it is (`storage.onChanged`, or on reopening).
  if (!answer) return;
  if (answer.error) notice(answer.error);
  if (!answer.run) return render(shown);
  render(answer.run);
});

$('see-portfolio').addEventListener('click', () => {
  sendAbout(shown, { type: 'open-run', broker: shown?.broker, runId: shown?.id, portfolio: true });
});

$('review-link').addEventListener('click', () => {
  sendAbout(shown, { type: 'open-run', broker: shown?.broker, runId: shown?.id });
});

$('open-portfolio').addEventListener('click', () => {
  sendAbout(shown, { type: 'open-run', broker: shown?.broker, runId: shown?.id });
});

$('open-delivered').addEventListener('click', () => {
  const message = shown?.reviewUrl
    ? { type: 'open-run', broker: shown.broker, runId: shown.id }
    : { type: 'open-delivery', broker: shown?.broker };
  sendAbout(shown, message);
});

$('save').addEventListener('click', () => shown?.status === 'ready' && saveBundle(shown));

// The failure report carries no values (see report.js): it can go into a public issue.
$('report').addEventListener('click', async () => {
  if (!shown?.report) return;
  await navigator.clipboard.writeText(JSON.stringify(shown.report, null, 2));
  notice('Informe copiado. Pégalo en una issue de tipo «Fallo»: no contiene tus datos.', 'ok');
});

// "Explorar / Contribuir": guided checklist + API map without personal values.
$('explore').hidden = !web;
let exploreFailure = null;

async function explore(action) {
  const log = $('explore-log');
  const buttons = [$('record'), $('copy-map'), $('map')];
  for (const button of buttons) button.disabled = true;
  log.replaceChildren();
  exploreFailure = null;
  $('explore-report').hidden = true;
  try {
    await action((text, kind) => line(log, text, kind));
  } catch (error) {
    line(log, String(error.message ?? error), 'error');
    exploreFailure = { broker: broker?.id ?? null, step: 'explore', error: error.message };
    $('explore-report').hidden = false;
  } finally {
    for (const button of buttons) button.disabled = false;
    $('record').disabled = !$('recording').hidden;
  }
}

$('explore-report').addEventListener('click', async () => {
  if (!exploreFailure) return;
  await navigator.clipboard.writeText(JSON.stringify(failureReport(exploreFailure), null, 2));
  line($('explore-log'), 'Informe copiado. Pégalo en una issue de tipo «Fallo»: no contiene tus datos.', 'ok');
});

/** The recorded calls so far in this tab (already free of values), or null when not exploring. */
async function recordedItems() {
  try {
    const [read] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: readRecording,
    });
    return Array.isArray(read?.result) ? read.result : null;
  } catch {
    return null;
  }
}

function renderChecklist(records) {
  const list = $('explore-checklist');
  const showForBroker = broker?.id === 'myinvestor' && records !== null;
  list.hidden = !showForBroker;
  if (!showForBroker) return;
  const items = matchExploreChecklist(records, MYINVESTOR_EXPLORE_CHECKLIST);
  list.replaceChildren();
  for (const item of items) {
    const li = document.createElement('li');
    if (item.done) li.className = 'done';
    const mark = document.createElement('span');
    mark.className = 'chk-mark';
    mark.textContent = item.done ? '✓' : '○';
    const body = document.createElement('div');
    body.className = 'chk-body';
    const title = document.createElement('div');
    title.className = 'chk-title';
    const label = document.createElement('span');
    label.textContent = item.label;
    const count = document.createElement('span');
    count.textContent = item.done ? `${item.matched}` : '';
    title.append(label, count);
    body.append(title);
    if (!item.done) {
      const hint = document.createElement('div');
      hint.className = 'chk-hint';
      hint.textContent = item.hint;
      body.append(hint);
    }
    li.append(mark, body);
    list.append(li);
  }
}

/** The exploration goes on in the page while this window is closed: on reopening, it says how
 * many calls it has, updates the guided checklist, and marks the tab icon with REC. */
function showRecording(records) {
  const going = records !== null;
  const count = going ? records.length : 0;
  $('recording').hidden = !going;
  $('recording').textContent = going
    ? `Explorando esta pestaña: ${count} ${count === 1 ? 'llamada grabada' : 'llamadas grabadas'}. Navega por los apartados sin recargar y vuelve aquí al acabar.`
    : '';
  $('record').textContent = going ? 'Explorando…' : 'Empezar a explorar';
  $('record').disabled = going;
  $('copy-map').hidden = !going;
  renderChecklist(records);
  chrome.action.setBadgeText({ tabId: tab.id, text: going ? 'REC' : null }).catch(() => {});
  if (going) chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#b00020' }).catch(() => {});
}

if (web) showRecording(await recordedItems());

$('record').addEventListener('click', () =>
  explore(async () => {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: startRecording,
    });
    showRecording(await recordedItems());
  }),
);

async function buildApiMap() {
  const records = await recordedItems();
  if (!records) throw new Error('Primero pulsa «Empezar a explorar» en esta pestaña.');
  if (!records.length) throw new Error('Aún no se ha grabado ninguna llamada: navega por la web.');
  const host = new URL(tab.url).host;
  return { host, map: apiMap({ host, records }) };
}

$('copy-map').addEventListener('click', () =>
  explore(async (log) => {
    const { map } = await buildApiMap();
    await navigator.clipboard.writeText(JSON.stringify(map, null, 2));
    log(`Informe técnico copiado (${map.endpoints.length} rutas, sin datos personales). Pégalo en una issue de mejora o nuevo bróker.`, 'ok');
  }),
);

$('map').addEventListener('click', () =>
  explore(async (log) => {
    const { host, map } = await buildApiMap();
    save(`mapa-api-${host}-${todayOf()}.json`, JSON.stringify(map, null, 2));
    log(`Mapa descargado: ${map.endpoints.length} rutas. No contiene tus datos; adjúntalo a una issue.`, 'ok');
  }),
);
