// The state of one read of a broker account, kept by the service worker in session storage so the
// popup can close and reopen at any moment. Pure transitions; background.js stores them.
//
//   running ──▶ preview ──▶ applied       (sync via FH bridge: inline confirm & apply)
//      │   ├──▶ delivered                 (sync via FH review page)
//      │   ├──▶ waiting ──▶ delivered     (sync via the import page, once the bundle reached it)
//      │   ├──▶ ready ──▶ saved           (download: the popup saved the bundle)
//      │   ├──▶ cancelled                 (user cancelled the read, or discarded it later)
//      └──────▶ failed                    (with a failure report without values)
//
// Only a bundle that passed `validateBundle` is ever kept: in `ready` until the popup saves it, and
// in `waiting` until it reaches the import page or the user discards it.

import { siteName } from './origins.js';
import { validateBundle } from './validate.js';

const MAX_LINES = 40;
const MAX_TEXT = 300;

/** Starts a read unless one is already running (the caller checks first that it is still alive) or
 * Financial Hub has not collected the last one, which a new read would replace. */
export function begin(current, { id, broker, tabId, purpose, mode, range, origin, fhTabId = null, portfolioId = null }, now) {
  if (current?.status === 'running' || isConfirming(current, now)) return { busy: true, run: current };
  if (current?.status === 'waiting') return { waiting: true, run: current };
  return {
    run: {
      id,
      broker,
      tabId,
      purpose,
      mode,
      range,
      /** The site the read was started for, the only one that may receive it. */
      origin,
      /** The tab of that site it was started from, or null when none was open. */
      fhTabId,
      portfolioId,
      status: 'running',
      awaitingSignature: false,
      progress: null,
      preview: null,
      portfolioUrl: null,
      reviewUrl: null,
      lines: [],
      error: null,
      report: null,
      startedAt: now,
      updatedAt: now,
    },
  };
}

/** Whether a message from a tab belongs to the read in progress. */
const owns = (run, message, tabId) =>
  run?.status === 'running' && typeof message?.runId === 'string' && message.runId === run.id && tabId === run.tabId;

const withLine = (run, line) => [...run.lines, String(line).slice(0, MAX_TEXT)].slice(-MAX_LINES);

const withReplacedLine = (run, line) =>
  run.lines.length ? [...run.lines.slice(0, -1), String(line).slice(0, MAX_TEXT)] : withLine(run, line);

/** A progress line of the adapter, or null when it is not for the read in progress. A line with
 * `signature` says the broker waits for the user to approve a signature in its app; any other
 * line means that step is over. */
export function progressed(run, message, tabId, now) {
  if (!owns(run, message, tabId) || typeof message.line !== 'string') return null;
  const phase = typeof message.phase === 'string' ? message.phase : null;
  const replace = message.replace === true && phase && run.progress?.phase === phase && run.lines.length > 0;
  const progress = {
    phase,
    current: Number.isFinite(message.current) ? message.current : null,
    total: Number.isFinite(message.total) ? message.total : null,
    label: String(message.line).slice(0, MAX_TEXT),
  };
  return {
    ...run,
    awaitingSignature: message.signature === true,
    progress,
    lines: replace ? withReplacedLine(run, message.line) : withLine(run, message.line),
    updatedAt: now,
  };
}

/** What the popup says while the read waits for the user to approve a
 * signature in the broker's app, or null. The broker does not always notify the phone, so the
 * user has to be told to open the app. The adapter gives up after 5 minutes (content.js). */
export function signaturePrompt(run, name) {
  if (run?.status !== 'running' || run.awaitingSignature !== true) return null;
  return {
    title: `Aprueba la firma en la app de ${name}`,
    text: `Abre la app de ${name} en tu móvil y aprueba la solicitud de firma: ${name} no siempre avisa con una notificación. Tienes 5 minutos; después la lectura se cancela.`,
  };
}

export function failed(run, error, now) {
  const { bundle, preview, ...rest } = run;
  return { ...rest, status: 'failed', awaitingSignature: false, preview: null, error: String(error).slice(0, MAX_TEXT), updatedAt: now };
}

export function cancelled(run, now) {
  const { bundle, preview, ...rest } = run;
  return {
    ...rest,
    status: 'cancelled',
    awaitingSignature: false,
    preview: null,
    error: null,
    lines: withLine(run, 'Lectura cancelada.'),
    updatedAt: now,
  };
}

/** Transitions a synced read into inline preview waiting for user confirmation in the popup. */
export function previewed(run, preview, now) {
  const { bundle, ...rest } = run;
  return {
    ...rest,
    status: 'preview',
    awaitingSignature: false,
    preview,
    reviewUrl: preview?.reviewUrl ?? null,
    lines: withLine(run, 'Vista previa lista para confirmar en la extensión.'),
    updatedAt: now,
  };
}

/** Past this, a confirmation whose outcome never came back is not waited for any longer. */
export const CONFIRM_MAX_MS = 160_000;

/** Whether a preview is being confirmed right now, so nothing else can be done with it. */
export const isConfirming = (run, now) =>
  run?.status === 'preview' && Number.isFinite(run.preview?.confirmingAt) && now - run.preview.confirmingAt < CONFIRM_MAX_MS;

/** A preview whose confirmation starts (`confirmingAt`), or ends without being applied. `unknown`: it
 * may have been, and only the portfolio tells. */
export const confirming = (run, now) => ({ ...run, preview: { ...run.preview, confirmingAt: now, unknown: false }, updatedAt: now });
export const unconfirmed = (run, unknown, now) => ({ ...run, preview: { ...run.preview, confirmingAt: null, unknown }, updatedAt: now });

/** Transitions a previewed read into applied once Financial Hub confirms the import. */
export function applied(run, { portfolioUrl = '/carteras' }, now) {
  const { bundle, ...rest } = run;
  return {
    ...rest,
    status: 'applied',
    awaitingSignature: false,
    portfolioUrl,
    lines: withLine(run, 'Cartera actualizada en Financial Hub.'),
    updatedAt: now,
  };
}

/** Transitions a synced read that was handed off to Financial Hub's review page. */
export function delivered(run, { reviewUrl = null, line = null } = {}, now) {
  const { bundle, preview, ...rest } = run;
  return {
    ...rest,
    status: 'delivered',
    awaitingSignature: false,
    preview: null,
    reviewUrl,
    lines: line ? withLine(run, line) : run.lines,
    updatedAt: now,
  };
}

/**
 * What the adapter's result means for the read in progress, or null when it is not for it:
 * `{ run }` with the next state, `deliver` with the validated bundle for Financial Hub, and
 * `failure` with what the failure report describes (an invalid bundle goes only there).
 */
export function settle(current, message, tabId, now) {
  if (!owns(current, message, tabId)) return null;
  // The result repeats every progress line, in case the last ones arrived after it.
  const lines = Array.isArray(message.lines) ? message.lines.filter((line) => typeof line === 'string') : null;
  const settled = { ...current, awaitingSignature: false };
  const run = lines ? { ...settled, lines: lines.map((line) => line.slice(0, MAX_TEXT)).slice(-MAX_LINES) } : settled;
  if (message.cancelled === true) return { run: cancelled(run, now), cancelled: true };
  if (!message.ok) {
    const error = typeof message.error === 'string' ? message.error : 'No se pudo leer la cuenta.';
    return { run: failed(run, error, now), failure: { error } };
  }
  const problems = typeof message.bundle === 'string' ? validateBundle(message.bundle) : ['bundle must be text'];
  if (problems.length) {
    const error = `El paquete no es válido: ${problems.slice(0, 3).join('; ')}`;
    return { run: failed(run, error, now), failure: { error, bundle: message.bundle } };
  }
  if (run.purpose === 'download') {
    const line = 'Paquete listo para guardar en este ordenador.';
    return { run: { ...run, status: 'ready', bundle: message.bundle, lines: withLine(run, line), updatedAt: now } };
  }
  return { run, deliver: message.bundle };
}

/** A synced read that Financial Hub's import page still has to collect: it keeps its bundle.
 * `hold`: why the user has to say where it goes: the tab it was started from is gone (`closed`) or
 * has an import open (`importing`), or the permission of that site was taken away (`access`). */
export function waiting(run, bundle, now) {
  const site = siteName(run.origin);
  const held = {
    closed: `Lectura terminada, pero la pestaña de ${site} donde empezaste se ha cerrado o ya no está allí. Sigue guardada en el navegador: abre ${site} para entregarla, o descártala.`,
    access: `Lectura terminada, pero la extensión ya no tiene permiso para ${site}. Sigue guardada en el navegador: abre ${site} y vuelve a permitirlo para entregarla, o descártala.`,
    importing: `Lectura terminada. La pestaña de ${site} donde empezaste tiene una importación abierta y no se toca: abre otra para entregar la lectura, o descártala.`,
  };
  const line =
    held[run.hold] ??
    'Lectura terminada. Falta confirmar que ha llegado a Financial Hub: inicia sesión allí si te lo pide.';
  return { ...run, status: 'waiting', bundle, lines: withLine(run, line), updatedAt: now };
}

/** The bundle of a waiting read reached the import page. The page does not say what it did with
 * it, so the user is told what to look for there. */
export function handed(run, now) {
  const target = run.mode === 'new' ? 'el nombre de la cartera nueva' : 'la cartera que actualizas';
  const line = `Lectura entregada a la página de importación. Comprueba allí el fichero y ${target}, y revisa la vista previa. Si el fichero no aparece, vuelve a leer.`;
  return delivered(run, { line }, now);
}

/** The popup saved the bundle of a finished download: it is no longer kept. */
export function saved(run, runId, now) {
  if (run?.status !== 'ready' || run.id !== runId) return null;
  const { bundle, ...rest } = run;
  const line = 'Paquete descargado en este ordenador. Contiene tus datos: no lo compartas.';
  return { ...rest, status: 'saved', lines: withLine(run, line), updatedAt: now };
}
