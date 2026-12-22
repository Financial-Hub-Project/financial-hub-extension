// Writes the Chrome Web Store zip to dist/ from a commit (HEAD, or the ref given):
//   bun run package [ref]
// `git archive` reads the commit, not the checkout, and stores the files uncompressed with the
// commit's date, so the same commit always gives the same bytes. The only difference from the
// repository is the manifest: the store build cannot reach a Financial Hub on localhost.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

const git = (...args) =>
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args], {
    // Zip dates are local time: without a fixed zone the bytes would depend on the machine.
    env: { ...process.env, TZ: 'UTC' },
    maxBuffer: 64 * 1024 * 1024,
  });

/** The manifest without the origins that only serve development. */
export function storeManifest(manifest) {
  const published = (patterns) => patterns.filter((pattern) => !pattern.startsWith('http://localhost/'));
  return {
    ...manifest,
    host_permissions: published(manifest.host_permissions),
    content_scripts: manifest.content_scripts.map((entry) => ({ ...entry, matches: published(entry.matches) })),
  };
}

export function buildPackage(ref = 'HEAD') {
  const manifest = storeManifest(JSON.parse(git('show', `${ref}:manifest.json`)));
  const archive = git(
    'archive', '--format=zip', '-0',
    `--add-virtual-file=manifest.json:${JSON.stringify(manifest, null, 2)}\n`,
    ref, 'LICENSE', 'src',
  );
  return { archive, version: manifest.version };
}

if (import.meta.main) {
  const { archive, version } = buildPackage(process.argv[2]);
  const file = `dist/financial-hub-extension-${version}.zip`;
  mkdirSync('dist', { recursive: true });
  writeFileSync(file, archive);
  console.log(`✓ ${file}\n  SHA-256 ${createHash('sha256').update(archive).digest('hex')}`);
}
