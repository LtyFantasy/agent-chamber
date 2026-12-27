import { link, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishedVersion } from './connector-releases';

describe('RH-32 Connector publication', () => {
  it.each([
    ['windows-x64', 'win32-x64', 'CHAMBER_CONNECTOR_DIR', '.exe'],
    ['linux-x64', 'linux-x64', 'CHAMBER_LINUX_CONNECTOR_DIR', ''],
    ['macos-arm64', 'darwin-arm64', 'CHAMBER_MACOS_CONNECTOR_DIR', ''],
  ] as const)(
    'only hints a complete downloadable %s release',
    async (channel, platform, env, suffix) => {
      const prior = process.env[env];
      const dir = await mkdtemp(join(tmpdir(), 'release-channel-'));
      const file = join(dir, 'rust-release.json');
      const binary = join(dir, 'chamber-connector-2.0.4' + suffix);
      const manifest = {
        schema: 1,
        version: '2.0.4',
        platform,
        bytes: 3,
        sha256: '0'.repeat(64),
        signature: 'A'.repeat(86) + '==',
      };
      try {
        delete process.env[env];
        await expect(publishedVersion(channel)).resolves.toBeUndefined();
        process.env[env] = dir;
        await writeFile(join(dir, 'release.json'), JSON.stringify(manifest));
        await expect(publishedVersion(channel)).resolves.toBeUndefined();
        await writeFile(file, JSON.stringify(manifest));
        await expect(publishedVersion(channel)).resolves.toBeUndefined();
        // Automatic installs announce the exact, signed version to connected
        // devices. An unrelated marker or an unsafe local file never qualifies.
        const marker = join(dir, '.on-demand-' + manifest.sha256);
        await writeFile(join(dir, '.on-demand-' + '1'.repeat(64)), '');
        await expect(publishedVersion(channel)).resolves.toBeUndefined();
        await writeFile(marker, '');
        await expect(publishedVersion(channel)).resolves.toBe('2.0.4');
        await writeFile(marker, 'unexpected');
        await expect(publishedVersion(channel)).resolves.toBeUndefined();
        await writeFile(marker, '');
        await writeFile(binary, 'bad-length');
        await expect(publishedVersion(channel)).resolves.toBeUndefined();
        await unlink(marker);
        await writeFile(binary, 'abc');
        await expect(publishedVersion(channel)).resolves.toBe('2.0.4');
        for (const path of [file, binary]) {
          const alias = join(dir, 'linked');
          await link(path, alias);
          await expect(publishedVersion(channel)).resolves.toBeUndefined();
          await unlink(alias);
        }
        for (const value of [
          JSON.stringify({ ...manifest, platform: 'unknown' }),
          JSON.stringify({ ...manifest, version: '../../bin' }),
          JSON.stringify({ ...manifest, signature: 'not-a-signature' }),
          '{',
          ' '.repeat(16384) + JSON.stringify(manifest),
        ]) {
          await writeFile(file, value);
          await expect(publishedVersion(channel)).resolves.toBeUndefined();
        }
      } finally {
        if (prior === undefined) delete process.env[env];
        else process.env[env] = prior;
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
