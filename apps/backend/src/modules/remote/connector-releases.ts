/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.37
 * RH-34: docs/integrations/oss-dual-repo.md §16–17. An installer-marked
 * release can be served on demand; scans never download a file.
 * The station publishes immutable files, then atomically replaces rust-release.json.
 * Watch the three local channels once per server, never once per WebSocket.
 * A hint cannot change the worker's trusted key, source, or downgrade policy.
 */
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { connectorManifestSchema, type ConnectorChannel } from '@agent-chamber/remote-protocol';

const releases = {
  'windows-x64': ['CHAMBER_CONNECTOR_DIR', 'win32-x64'],
  'linux-x64': ['CHAMBER_LINUX_CONNECTOR_DIR', 'linux-x64'],
  'macos-arm64': ['CHAMBER_MACOS_CONNECTOR_DIR', 'darwin-arm64'],
} as const;

/** Match the Web route's file boundaries. Actual Ed25519 verification stays on the device. */
export async function publishedVersion(channel: ConnectorChannel): Promise<string | undefined> {
  const [variable, platform] = releases[channel];
  const configured = process.env[variable];
  if (!configured || !isAbsolute(configured)) return;
  try {
    const root = resolve(configured);
    if ((await realpath(root)) !== root) return;
    const path = join(root, 'rust-release.json');
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !before.ino) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const meta = await file.stat({ bigint: true });
      if (
        !meta.isFile() ||
        meta.nlink !== 1n ||
        meta.dev !== before.dev ||
        meta.ino !== before.ino ||
        meta.size < 1n ||
        meta.size > 16384n
      )
        return;
      const buf = Buffer.alloc(Number(meta.size) + 1);
      const { bytesRead } = await file.read(buf);
      if (bytesRead !== Number(meta.size)) return;
      const manifest = connectorManifestSchema.parse(
        JSON.parse(buf.toString('utf8', 0, bytesRead)),
      );
      if (manifest.platform !== platform) return;
      const suffix = channel === 'windows-x64' ? '.exe' : '';
      const binary = await lstat(
        join(root, 'chamber-connector-' + manifest.version + suffix),
      ).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (binary) {
        if (binary.isFile() && binary.nlink === 1 && binary.size === manifest.bytes)
          return manifest.version;
        return;
      }
      const marker = await lstat(join(root, '.on-demand-' + manifest.sha256));
      if (marker.isFile() && marker.nlink === 1 && marker.size === 0) return manifest.version;
    } finally {
      await file.close();
    }
  } catch {
    // An unconfigured site, a withdrawn release or a replacement race must not affect sessions.
    return;
  }
}

/** Bounded, non-overlapping scans also catch atomic renames and changes in read-only mounts. */
export class ConnectorReleases {
  private timer?: NodeJS.Timeout;
  private scanning = false;
  private readonly versions = new Map<ConnectorChannel, string>();

  constructor(private readonly changed: (channel: ConnectorChannel, version?: string) => void) {}

  latest(channel: ConnectorChannel): string | undefined {
    return this.versions.get(channel);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.scan(), 10_000);
    this.timer.unref();
    void this.scan();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async scan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      for (const channel of Object.keys(releases) as ConnectorChannel[]) {
        const version = await publishedVersion(channel);
        if (!this.timer) return;
        if (version === this.versions.get(channel)) continue;
        if (version) this.versions.set(channel, version);
        else this.versions.delete(channel);
        this.changed(channel, version);
      }
    } finally {
      this.scanning = false;
    }
  }
}
