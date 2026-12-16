import { describe, expect, test } from 'bun:test';
import { compareSemver, evaluateVersion, fetchVersionStatus, parseSemver, safeDownloadUrl } from '../src/version.js';

describe('extension version check', () => {
  test('parses and compares strict major.minor.patch versions', () => {
    expect(parseSemver('0.2.0')).toEqual([0, 2, 0]);
    expect(parseSemver('0.2')).toBeNull();
    expect(compareSemver('0.1.9', '0.2.0')).toBe(-1);
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0);
    expect(compareSemver('0.10.0', '0.2.0')).toBe(1);
  });

  test('flags unsupported, update-available and up-to-date states accurately', () => {
    const manifest = {
      latestVersion: '0.3.0',
      minSupportedVersion: '0.2.0',
      downloadUrl: 'https://github.com/Financial-Hub-Project/financial-hub-extension/archive/refs/heads/main.zip',
      changelog: 'Mejoras MyInvestor',
    };
    expect(evaluateVersion('0.1.0', manifest)).toMatchObject({
      status: 'unsupported',
      currentVersion: '0.1.0',
      latestVersion: '0.3.0',
      minSupportedVersion: '0.2.0',
    });
    expect(evaluateVersion('0.2.0', manifest)).toMatchObject({
      status: 'update-available',
      latestVersion: '0.3.0',
    });
    expect(evaluateVersion('0.3.0', manifest)).toMatchObject({
      status: 'ok',
    });
  });

  test('restricts downloadUrl to Financial Hub or extension GitHub releases', () => {
    expect(safeDownloadUrl('https://evil.example/ext.zip')).toBe(
      'https://github.com/Financial-Hub-Project/financial-hub-extension/archive/refs/heads/main.zip',
    );
    expect(safeDownloadUrl('https://financial-hub.es/extension')).toBe('https://financial-hub.es/extension');
  });

  test('fails open when the version manifest cannot be reached or is malformed', async () => {
    const offline = await fetchVersionStatus({
      origin: 'https://financial-hub.es',
      currentVersion: '0.2.0',
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    expect(offline).toEqual({ status: 'unknown', currentVersion: '0.2.0' });

    const ok = await fetchVersionStatus({
      origin: 'https://financial-hub.es',
      currentVersion: '0.2.0',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ latestVersion: '0.2.1', minSupportedVersion: '0.2.0' }),
      }),
    });
    expect(ok).toMatchObject({ status: 'update-available', latestVersion: '0.2.1' });
  });
});
