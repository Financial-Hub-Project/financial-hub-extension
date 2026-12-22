// Writes what the popup's update banner announces into Financial Hub's web checkout:
//   bun run announce ../financial-hub-web
// `latestVersion` comes from manifest.json and `downloadUrl` from the extension, so run it once
// the version is on `main` (that is when the download carries it). `minSupportedVersion` and
// `changelog` are edited by hand in the web file.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_DOWNLOAD_URL } from '../src/version.js';

const [web] = process.argv.slice(2);
if (!web) {
  console.error('Usage: bun run announce <financial-hub-web checkout>');
  process.exit(2);
}
const { version } = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const file = join(web, 'public/extension/version.json');
const announced = JSON.parse(readFileSync(file, 'utf8'));
announced.latestVersion = version;
announced.downloadUrl = DEFAULT_DOWNLOAD_URL;
writeFileSync(file, `${JSON.stringify(announced, null, 2)}\n`);
console.log(`✓ ${file}: ${version}`);
