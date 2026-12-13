// Static checks without dependencies: every script parses, every file the manifest names exists,
// and every broker in the registry has its adapter folder and content scripts.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BROKERS } from '../src/brokers.js';

const problems = [];
const scripts = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? scripts(path) : path.endsWith('.js') ? [path] : [];
  });
const transpiler = new Bun.Transpiler({ loader: 'js' });
for (const file of scripts('src')) {
  try {
    transpiler.transformSync(readFileSync(file, 'utf8'));
  } catch (error) {
    const loc = error.position ? `:${error.position.line}:${error.position.column}` : '';
    problems.push(`${file}${loc}: ${error.message ?? String(error)}`);
  }
}
const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
const named = [
  manifest.action.default_popup,
  manifest.background.service_worker,
  ...manifest.content_scripts.flatMap((entry) => entry.js),
];
for (const file of named) if (!existsSync(file)) problems.push(`manifest names a missing file: ${file}`);
for (const broker of BROKERS) {
  if (!existsSync(`src/brokers/${broker.id}/content.js`))
    problems.push(`broker ${broker.id} has no src/brokers/${broker.id}/content.js`);
  for (const page of broker.pages) {
    const pattern = `${page}*`;
    if (!manifest.content_scripts.some((entry) => entry.matches.includes(pattern)))
      problems.push(`broker ${broker.id}: no content script matches ${pattern}`);
    if (!manifest.host_permissions.includes(pattern))
      problems.push(`broker ${broker.id}: host permission ${pattern} is missing`);
  }
}
if (problems.length) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  process.exit(1);
}
console.log(`✓ ${named.length} manifest files, ${BROKERS.length} broker(s)`);
