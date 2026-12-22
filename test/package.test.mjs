import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPackage } from '../scripts/package.mjs';

test('the store package carries only the extension, without localhost, and is reproducible', () => {
  const { archive } = buildPackage();
  expect(buildPackage().archive.equals(archive)).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), 'fh-package-'));
  try {
    const zip = join(dir, 'package.zip');
    writeFileSync(zip, archive);
    execFileSync('unzip', ['-q', zip, '-d', join(dir, 'out')]);
    const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n');
    expect(names.filter((name) => !/^(manifest\.json|LICENSE|src\/.*)$/.test(name))).toEqual([]);

    const manifest = JSON.parse(readFileSync(join(dir, 'out/manifest.json'), 'utf8'));
    expect(JSON.stringify(manifest)).not.toContain('localhost');
    expect(manifest.host_permissions).toContain('https://financial-hub.es/*');
    const named = [
      ...Object.values(manifest.icons),
      manifest.action.default_popup,
      manifest.background.service_worker,
      ...manifest.content_scripts.flatMap((entry) => entry.js),
    ];
    expect(named.filter((name) => !names.includes(name))).toEqual([]);
    expect(manifest.content_scripts.every((entry) => entry.matches.length > 0)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
