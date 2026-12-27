/**
 * AGENT-CODE-HOOK | docs/integrations/oss-dual-repo.md §7, §16–17 (RH-34)
 * The checked-out release pins three Ed25519 publishers and SDK digests.
 * Keep site manifests compatible with rust/src/dist/release.rs (six fields).
 * No path or host comes from the network or from a manifest.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import {
  link,
  lstat,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const platforms = {
  'windows-x64': 'win32-x64',
  'linux-x64': 'linux-x64',
  'macos-arm64': 'darwin-arm64',
};
const MiB = 1024 ** 2;

function requireValid(ok, message) {
  if (!ok) throw new Error(message);
}

function fields(record, keys) {
  requireValid(
    record &&
      typeof record === 'object' &&
      !Array.isArray(record) &&
      Object.keys(record).length === keys.length &&
      keys.every((key) => Object.hasOwn(record, key)),
    'Unexpected release fields',
  );
}

function versionParts(version) {
  requireValid(
    typeof version === 'string' &&
      version.length <= 50 &&
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
      version.split('.').every((v) => Number.isSafeInteger(Number(v))),
    'Invalid release version',
  );
  return version.split('.').map(Number);
}

function checkAsset(record, max) {
  requireValid(
    Number.isInteger(record.bytes) &&
      record.bytes > 0 &&
      record.bytes <= max &&
      typeof record.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(record.sha256),
    'Invalid asset size or SHA-256',
  );
}

/** Verify both new and previously published releases against the same pinned identity. */
function signedManifest(manifest, channel, key) {
  fields(manifest, ['schema', 'platform', 'version', 'bytes', 'sha256', 'signature']);
  const { schema, platform, version, bytes, sha256, signature } = manifest;
  requireValid(schema === 1 && platform === platforms[channel], 'Incorrect platform or schema');
  versionParts(version);
  checkAsset(manifest, 150 * MiB);
  const payload = Buffer.from(JSON.stringify([schema, platform, version, bytes, sha256]));
  requireValid(
    typeof signature === 'string' &&
      /^[A-Za-z0-9+/]{85}[AQgw]==$/.test(signature) &&
      verify(null, payload, key, Buffer.from(signature, 'base64')),
    'Untrusted Connector signature',
  );
  return JSON.stringify({ schema, platform, version, bytes, sha256, signature }) + '\n';
}

/** Fail before any download or write, including when one channel is operator-managed. */
export function checkRelease(lock, packageVersion, tag) {
  fields(lock, ['version', 'channels']);
  const { version, channels } = lock;
  versionParts(version);
  requireValid(
    [version, version + '-dev'].includes(packageVersion) &&
      (!tag || tag === 'main' || tag === 'v' + version),
    'Release tag, lock and package version must agree',
  );
  fields(channels, Object.keys(platforms));
  const releases = new Map();
  for (const channel of Object.keys(platforms)) {
    const release = channels[channel];
    fields(release, ['publicKey', 'manifest', 'sdk']);
    const { publicKey, manifest, sdk } = release;
    requireValid(
      typeof publicKey === 'string' && publicKey.length === 60,
      'Missing release publisher',
    );
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    requireValid(
      key.asymmetricKeyType === 'ed25519' &&
        key.export({ format: 'der', type: 'spki' }).toString('base64') === publicKey,
      'Invalid release publisher',
    );
    const body = signedManifest(manifest, channel, key);
    // A platform can receive its own signed fix. The site tag locates the
    // release assets, while the signed version names each immutable program.
    fields(sdk, ['bytes', 'sha256']);
    checkAsset(sdk, 64 * MiB);
    const exe = 'chamber-connector-' + manifest.version;
    const suffix = channel === 'windows-x64' ? '.exe' : '';
    releases.set(channel, {
      key,
      body,
      version,
      connectorVersion: manifest.version,
      assets: [
        { name: exe + suffix, source: exe + '-' + channel + suffix, expected: manifest },
        {
          name: 'claude-sdk-' + sdk.sha256 + '.zst',
          source: 'claude-sdk-' + channel + '-' + sdk.sha256 + '.zst',
          expected: sdk,
        },
      ],
    });
  }
  return releases;
}

/** Only an absent file can be repaired. Never follow aliases or rewrite conflicting bytes. */
async function regular(path, max, optional = false, recover) {
  const stat = await lstat(path).catch((error) => {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (recover && stat.isFile() && stat.nlink === 2) {
    await recover();
    return regular(path, max);
  }
  requireValid(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size > 0 &&
      stat.size <= max &&
      (await realpath(path)) === path,
    'Unsafe file or unexpected length',
  );
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await file.stat();
    requireValid(
      actual.isFile() &&
        actual.nlink === 1 &&
        actual.dev === stat.dev &&
        actual.ino === stat.ino &&
        actual.size === stat.size,
      'File changed during inspection',
    );
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readText(path, max, optional) {
  const file = await regular(path, max, optional);
  if (!file) return null;
  try {
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

/** The public release URL is fixed. Only HTTPS GitHub release CDNs may follow it. */
async function fromGitHub(name, version) {
  let url = new URL(
    'https://github.com/LtyFantasy/agent-chamber/releases/download/v' + version + '/' + name,
  );
  const signal = AbortSignal.timeout(300_000);
  for (let i = 0; i < 4; i++) {
    const response = await fetch(url, {
      redirect: 'manual',
      signal,
      headers: { 'Accept-Encoding': 'identity' },
    });
    if (response.status === 200 && response.body) return response.body;
    await response.body?.cancel();
    requireValid(
      [301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location'),
      'GitHub release asset unavailable (HTTP ' + response.status + ')',
    );
    url = new URL(response.headers.get('location'), url);
    requireValid(
      url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.port &&
        [
          'github.com',
          'release-assets.githubusercontent.com',
          'objects.githubusercontent.com',
        ].includes(url.hostname),
      'Unexpected release redirect',
    );
  }
  throw new Error('Too many release redirects');
}

/** Stream once to a private staging path. The same byte limits apply to cache hits and offline copies. */
async function verifyStream(stream, expected, destination) {
  const hash = createHash('sha256');
  let bytes = 0;
  const output = destination && (await open(destination, 'wx', 0o644));
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      requireValid(bytes <= expected.bytes, 'Oversized asset');
      hash.update(chunk);
      if (output) await output.writeFile(chunk);
    }
    requireValid(
      bytes === expected.bytes && hash.digest('hex') === expected.sha256,
      'Asset integrity check failed',
    );
  } finally {
    await output?.close();
  }
}

/** A crash between link and unlink can leave precisely one staging name.
 * Only unlink our matching staging entry, never the published name or a foreign alias. */
async function recoverStagingLink(directory, name, expected) {
  const dest = join(directory, name);
  const original = await lstat(dest, { bigint: true });
  if (!original.isFile() || original.nlink !== 2n || !original.ino) return;
  const matches = (stat) => stat.isFile() && stat.nlink === 2n &&
    stat.dev === original.dev && stat.ino === original.ino;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.connector-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const stage = join(directory, entry.name, name);
    try {
      if (!matches(await lstat(stage, { bigint: true })) || await realpath(stage) !== stage) continue;
      const file = await open(dest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!matches(await file.stat({ bigint: true }))) return;
        await verifyStream(file.createReadStream({ autoClose: false }), expected);
      } finally {
        await file.close();
      }
      if (matches(await lstat(stage, { bigint: true })) && matches(await lstat(dest, { bigint: true }))) {
        await unlink(stage);
      }
      return;
    } catch (error) {
      // Two concurrent unlinks can report EPERM on Windows. Only the re-opened,
      // single-link destination with the signed digest can complete the retry.
      if (error.code === 'EPERM' && process.platform === 'win32') return;
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function publishFiles(directory, release, offline, onDemand = false) {
  let tmp;
  try {
    for (const { source, name, expected } of release.assets) {
      const dest = join(directory, name);
      const existing = await regular(dest, expected.bytes, true, () =>
        recoverStagingLink(directory, name, expected),
      );
      if (existing) {
        await verifyStream(existing.createReadStream(), expected);
        continue;
      }
      // Metadata-only installs verify local files. Cache hits need no staging directory.
      if (onDemand) continue;
      tmp ??= await mkdtemp(join(directory, '.connector-'));
      const input = offline
        ? (await regular(join(offline, source), expected.bytes)).createReadStream()
        : await fromGitHub(source, release.version);
      const stage = join(tmp, name);
      await verifyStream(input, expected, stage);
      // link fails on an existing destination. Drop the staging name immediately
      // so the Web route sees a single-link regular file, including after retry.
      await link(stage, dest);
      await unlink(stage).catch(async (error) => {
        if (error.code !== 'ENOENT' && !(error.code === 'EPERM' && process.platform === 'win32')) throw error;
        // A concurrent retry already removed this name. Verify what it left.
        const published = await regular(dest, expected.bytes);
        await verifyStream(published.createReadStream(), expected);
      });
    }
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}

// Only the installer can opt a read-only channel into lazy delivery. Bind the
// marker to the signed program, so a different release never inherits it.
function demandMarker(directory, digest) {
  return join(directory, '.on-demand-' + digest);
}

/** The Web server and the installer share the same publisher checks and atomic
 * file writer. Cache filenames come from the lock and already include the OS.
 * An interrupted client must not cancel another device's download. */
export function createConnectorCache(lock, packageVersion) {
  const releases = checkRelease(lock, packageVersion);
  const pending = new Map();
  return async function lookup(channel, directory, cache, name, head) {
    const release = releases.get(channel);
    const asset = release?.assets.find((entry) => entry.name === name);
    if (!asset || !cache || !isAbsolute(cache)) return null;
    const marker = await lstat(demandMarker(directory, release.assets[0].expected.sha256)).catch(
      () => null,
    );
    if (!marker?.isFile() || marker.nlink !== 1 || marker.size !== 0) return null;
    if ((await readText(join(directory, 'rust-release.json'), 16384, true)) !== release.body)
      return null;
    requireValid(
      (await lstat(cache)).isDirectory() && (await realpath(cache)) === cache,
      'Unsafe download cache',
    );
    const path = join(cache, asset.source);
    if (!head) {
      let work = pending.get(path);
      if (!work) {
        // One immutable file per request. The SDK is independent of the program.
        work = publishFiles(cache, {
          version: release.version,
          assets: [{ ...asset, name: asset.source }],
        }).finally(() => pending.delete(path));
        pending.set(path, work);
      }
      await work;
    }
    return { path, bytes: asset.expected.bytes };
  };
}

/** Compose mounts only installer-owned volumes. Automatic installs publish
 * signed metadata only. Explicit prefetch and offline imports verify all
 * selected files before switching any manifest. */
export async function syncConnectors({
  lock,
  packageVersion,
  tag,
  root,
  channels,
  offline,
  onDemand = false,
}) {
  const releases = checkRelease(lock, packageVersion, tag);
  requireValid(
    channels.length &&
      channels.length === new Set(channels).size &&
      channels.every((channel) => releases.has(channel)),
    'Invalid target channels',
  );
  const updates = [];
  for (const channel of channels) {
    const release = releases.get(channel);
    const dir = join(root, channel);
    requireValid(
      (await lstat(dir)).isDirectory() && (await realpath(dir)) === dir,
      'Unsafe release directory',
    );
    const path = join(dir, 'rust-release.json');
    const previous = await readText(path, 16384, true);
    if (previous !== null) {
      const old = JSON.parse(previous);
      const canonical = signedManifest(old, channel, release.key);
      const nextParts = versionParts(release.connectorVersion);
      const difference = versionParts(old.version)
        .map((v, i) => v - nextParts[i])
        .find((n) => n !== 0);
      requireValid(
        difference < 0 || canonical === release.body,
        'Refusing downgrade or same-version replacement',
      );
    }
    updates.push({ channel, dir, path, previous, release });
  }
  const lazy = onDemand && !offline;
  for (const { dir, release } of updates) await publishFiles(dir, release, offline, lazy);
  for (const { dir, path, previous, release } of updates) {
    const tmp = await mkdtemp(join(dir, '.manifest-'));
    try {
      const marker = demandMarker(dir, release.assets[0].expected.sha256);
      if (lazy) {
        const stagedMarker = join(tmp, 'on-demand');
        await writeFile(stagedMarker, '', { flag: 'wx', mode: 0o644 });
        await rename(stagedMarker, marker);
      } else {
        await rm(marker, { force: true });
      }
      if (previous === release.body) continue;
      const staged = join(tmp, 'rust-release.json');
      await writeFile(staged, release.body, { flag: 'wx', mode: 0o644 });
      requireValid((await readText(path, 16384, true)) === previous, 'Concurrent release change');
      await rename(staged, path);
      if (previous) {
        const prior = demandMarker(dir, JSON.parse(previous).sha256);
        if (prior !== marker) await rm(prior, { force: true });
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}

// Only the isolated Compose runner executes this entry point. Web imports
// the same module without a CLI side effect.
async function runInstaller() {
  const [, , tag, mode, ...channels] = process.argv;
  try {
    requireValid(['online', 'offline', 'on-demand'].includes(mode), 'Invalid delivery mode');
    const lock = JSON.parse(await readText('/input/connector-release.json', 65536));
    const pkg = JSON.parse(await readText('/input/package.json', MiB));
    await syncConnectors({
      lock,
      packageVersion: pkg.version,
      tag,
      channels,
      root: '/store',
      offline: mode === 'offline' ? '/offline' : null,
      onDemand: mode === 'on-demand',
    });
    const action = mode === 'on-demand' ? ' 已启用按需下载 ' : ' 已核验并装载 ';
    console.log('[connector] ' + lock.version + action + channels.join(', '));
  } catch (error) {
    // Avoid echoing signed CDN URLs, local paths and malformed JSON from the volume.
    const reason = error instanceof SyntaxError ? 'Invalid JSON' : error.code || error.message;
    console.error('[connector] ' + reason);
    process.exitCode = 1;
  }
}

if (process.argv[1] === '/input/connector-sync.mjs') void runInstaller();
