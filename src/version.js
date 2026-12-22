// Version check against Financial Hub's lightweight public manifest (`/extension/version.json`).
// Runs over the existing host permission for Financial Hub (no extra permissions) and fails open
// on network errors so offline or degraded environments never lock the user out.

export const VERSION_PATH = '/extension/version.json';
export const VERSION_CACHE_MS = 30 * 60 * 1000;
const VERSION_TIMEOUT_MS = 5000;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const ALLOWED_DOWNLOAD_PREFIXES = [
  'https://github.com/Financial-Hub-Project/financial-hub-extension',
  'https://financial-hub.es/',
];
export const DEFAULT_DOWNLOAD_URL = 'https://github.com/Financial-Hub-Project/financial-hub-extension/archive/refs/heads/main.zip';

/** Parses a strict `major.minor.patch` version string, or returns null. */
export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compares two semver strings: -1 if a < b, 0 if equal, 1 if a > b, null if either is invalid. */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** Sanitizes a download URL to known Financial Hub / extension GitHub release destinations. */
export function safeDownloadUrl(url) {
  if (typeof url !== 'string') return DEFAULT_DOWNLOAD_URL;
  const trimmed = url.trim();
  if (ALLOWED_DOWNLOAD_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return trimmed;
  return DEFAULT_DOWNLOAD_URL;
}

/** Evaluates `currentVersion` against a parsed version manifest payload. */
export function evaluateVersion(currentVersion, remote) {
  if (!parseSemver(currentVersion) || !remote || typeof remote !== 'object') {
    return { status: 'unknown', currentVersion: String(currentVersion ?? '') };
  }
  const latestVersion = typeof remote.latestVersion === 'string' ? remote.latestVersion.trim() : '';
  const minSupportedVersion =
    typeof remote.minSupportedVersion === 'string' ? remote.minSupportedVersion.trim() : '';
  if (!parseSemver(latestVersion) || !parseSemver(minSupportedVersion)) {
    return { status: 'unknown', currentVersion };
  }
  const downloadUrl = safeDownloadUrl(remote.downloadUrl);
  const changelog =
    typeof remote.changelog === 'string' ? remote.changelog.trim().slice(0, 240) : '';

  const vsMin = compareSemver(currentVersion, minSupportedVersion);
  const vsLatest = compareSemver(currentVersion, latestVersion);
  const status = vsMin < 0 ? 'unsupported' : vsLatest < 0 ? 'update-available' : 'ok';

  return {
    status,
    currentVersion,
    latestVersion,
    minSupportedVersion,
    downloadUrl,
    changelog,
  };
}

/** Fetches and evaluates `/extension/version.json` on the configured origin, failing open on errors. */
export async function fetchVersionStatus({ origin, currentVersion, fetchImpl = fetch }) {
  if (!origin || !parseSemver(currentVersion)) {
    return { status: 'unknown', currentVersion: String(currentVersion ?? '') };
  }
  try {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(VERSION_TIMEOUT_MS) : undefined;
    const response = await fetchImpl(`${origin}${VERSION_PATH}`, { cache: 'no-store', signal });
    if (!response?.ok) return { status: 'unknown', currentVersion };
    const payload = await response.json();
    return evaluateVersion(currentVersion, payload);
  } catch {
    return { status: 'unknown', currentVersion };
  }
}
