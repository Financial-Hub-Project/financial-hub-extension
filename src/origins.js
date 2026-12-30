// Where the extension hands a bundle over: one of Financial Hub's two sites, written out in full, or
// a developer's local server (CONTRIBUTING.md). A read goes to financial-hub.es unless it was
// started from app.financial-hub.es (background.js). The `origin` setting in local storage only
// chooses a local server; anything else is ignored, so a bad or tampered setting can never send
// account data to another site. The allowed origins match the `host_permissions` and the import
// content script of manifest.json (`http://localhost/*` covers every port), except the app's, which is
// an optional permission (access.js).

export const DEFAULT_ORIGIN = 'https://financial-hub.es';
export const APP_ORIGIN = 'https://app.financial-hub.es';
/** Financial Hub's own sites. */
export const FH_ORIGINS = [DEFAULT_ORIGIN, APP_ORIGIN];
export const IMPORT_PATH = '/carteras/importar';

const parsed = (value) => {
  try {
    return typeof value === 'string' ? new URL(value) : null;
  } catch {
    return null;
  }
};

/** Whether an origin is `http://localhost` on any port, written exactly as such. */
export function localOrigin(value) {
  const url = parsed(value);
  return Boolean(url && url.origin === value && url.protocol === 'http:' && url.hostname === 'localhost');
}

/** Whether an origin is one of Financial Hub's or a local one, written exactly as such. */
export const allowedOrigin = (value) => FH_ORIGINS.includes(value) || localOrigin(value);

/** A stored origin when it is allowed, otherwise financial-hub.es. */
export const importOrigin = (stored) => (allowedOrigin(stored) ? stored : DEFAULT_ORIGIN);

/** How the user is told which site a read goes to: only app.financial-hub.es needs its address. */
export const siteName = (origin) => (origin === APP_ORIGIN ? 'app.financial-hub.es' : 'Financial Hub');

/** Chrome tabs.query match pattern for an allowed origin (Chrome forbids ports in match patterns). */
export function originMatchPattern(origin) {
  const url = parsed(origin);
  if (!url || !allowedOrigin(origin)) return `${DEFAULT_ORIGIN}/*`;
  return `${url.protocol}//${url.hostname}/*`;
}

/** Whether a URL belongs to the exact allowed origin (including port on localhost). */
export function sameOrigin(urlString, origin) {
  const url = parsed(urlString);
  return Boolean(url && url.origin === origin);
}

/** Resolves a path or URL on `origin`; rejects anything that would navigate away from `origin`. */
export function originUrl(origin, path = '/carteras') {
  try {
    const candidate = new URL(typeof path === 'string' && path ? path : '/carteras', origin);
    if (candidate.origin === origin) return candidate.href;
  } catch {
    // Fall back to /carteras on the configured origin.
  }
  return new URL('/carteras', origin).href;
}

/** Whether an address is the import page at that origin. */
export function isImportUrl(value, origin) {
  const url = parsed(value);
  if (!url || url.origin !== origin) return false;
  return url.pathname === IMPORT_PATH || url.pathname.startsWith(`${IMPORT_PATH}/`);
}

/** Whether a message comes from the top frame of the import page at that origin. */
export function fromImportPage(sender, origin) {
  if (!sender?.tab || sender.frameId !== 0) return false;
  return (sender.origin === undefined || sender.origin === origin) && isImportUrl(sender.url, origin);
}
