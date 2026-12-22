import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

test('announce writes the manifest version and the download URL, and leaves the hand-kept fields', () => {
  const web = mkdtempSync(join(tmpdir(), 'announce-'));
  try {
    const file = join(web, 'public/extension/version.json');
    mkdirSync(join(web, 'public/extension'), { recursive: true });
    writeFileSync(file, JSON.stringify({ latestVersion: '0.0.1', minSupportedVersion: '0.0.1', downloadUrl: 'x', changelog: 'Notas.' }));
    execFileSync(process.execPath, ['scripts/announce-version.mjs', web], { cwd: new URL('..', import.meta.url).pathname });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      latestVersion: manifest.version,
      minSupportedVersion: '0.0.1',
      downloadUrl: 'https://github.com/Financial-Hub-Project/financial-hub-extension/archive/refs/heads/main.zip',
      changelog: 'Notas.',
    });
  } finally {
    rmSync(web, { recursive: true, force: true });
  }
});
