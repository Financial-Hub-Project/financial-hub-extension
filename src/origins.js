// Where the extension hands a bundle over: Financial Hub itself, or a developer's local server
// (CONTRIBUTING.md). The `origin` setting in local storage only chooses between those; anything
// else falls back to Financial Hub, so a bad or tampered setting can never send account data to
// another site. The allowed origins match the `host_permissions` and the import content script of
// manifest.json (`http://localhost/*` covers every port).

export const DEFAULT_ORIGIN = 'https://financial-hub.es';
export const IMPORT_PATH = '/carteras/importar';

const parsed = (value) => {
  try {
    return typeof value === 'string' ? new URL(value) : null;
  } catch {
    return null;
  }
};

/** Whether an origin is Financial Hub or `http://localhost` on any port, written exactly as such. */
export function allowedOrigin(value) {
  const url = parsed(value);
  if (!url || url.origin !== value) return false;
  return value === DEFAULT_ORIGIN || (url.protocol === 'http:' && url.hostname === 'localhost');
}

/** The import origin for a stored setting: the setting when it is allowed, otherwise Financial Hub. */
export const importOrigin = (setting) => (allowedOrigin(setting) ? setting : DEFAULT_ORIGIN);

/** Whether a message comes from the top frame of the import page at that origin. */
export function fromImportPage(sender, origin) {
  if (!sender?.tab || sender.frameId !== 0) return false;
  const url = parsed(sender.url);
  if (!url || url.origin !== origin || (sender.origin !== undefined && sender.origin !== origin)) return false;
  return url.pathname === IMPORT_PATH || url.pathname.startsWith(`${IMPORT_PATH}/`);
}
