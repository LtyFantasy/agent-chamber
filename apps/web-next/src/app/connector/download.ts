import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { version } from '../../../../../package.json';
import lock from '../../../../../scripts/connector-release.json';
import { createConnectorCache } from '../../../../../scripts/connector-sync.mjs';

/** AGENT-CODE-HOOK | docs/integrations/oss-dual-repo.md §16–17 (RH-34).
 * Read local releases first. Only a missing, explicitly marked release asset
 * may use the separate cache. The request never supplies an upstream URL. */
const cachedAsset = createConnectorCache(lock, version);
const headers = {
  'Cache-Control': 'no-store, no-transform',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/** Match the stable three-part version accepted by remote-connector/scripts/native-release.cjs. */
function isExecutable(asset: string, windows: boolean) {
  if (windows && !asset.endsWith('.exe')) return false;
  const stem = windows ? asset.slice(0, -4) : asset;
  const match = /^chamber-connector-(\d{1,16})\.(\d{1,16})\.(\d{1,16})$/.exec(stem);
  return match?.slice(1).every((v) => String(Number(v)) === v && Number.isSafeInteger(Number(v)));
}

function missing() {
  return new Response(null, { status: 404, headers });
}

function downloadHeaders(asset: string, size: number, manifest: boolean) {
  return {
    ...headers,
    'Content-Length': String(size),
    'Content-Type': manifest ? 'application/json' : 'application/octet-stream',
    ...(!manifest && { 'Content-Disposition': `attachment; filename="${asset}"` }),
  };
}

/** Read from the verified handle with backpressure. Never send extra bytes if the file grows. */
function download(file: FileHandle, size: number, signal: AbortSignal) {
  let offset = 0;
  let closing: Promise<void> | undefined;
  let abort: () => void;
  function close() {
    signal.removeEventListener('abort', abort);
    return (closing ??= file.close().catch(() => {}));
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        controller.error(new DOMException('Download cancelled', 'AbortError'));
        void close();
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(controller) {
      try {
        const chunk = new Uint8Array(Math.min(64 * 1024, size - offset));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
        if (closing) return;
        if (!bytesRead) throw new Error('Unexpected end of file');
        offset += bytesRead;
        controller.enqueue(chunk.subarray(0, bytesRead));
        if (offset === size) {
          controller.close();
          await close();
        }
      } catch {
        controller.error(new Error('Download interrupted'));
        await close();
      }
    },
    cancel: close,
  });
}

export async function downloadConnector(
  request: Request,
  asset: string,
  channel: 'windows-x64' | 'linux-x64' | 'macos-arm64',
) {
  const windows = channel === 'windows-x64';
  // Keep Node pollers on their original manifest, separate from Rust installations.
  const manifest = asset === 'release.json' || asset === 'rust-release.json';
  // The signed Connector pins this digest. No arbitrary archive or SDK
  // version from a query string may select a file outside the channel.
  const sdk = /^claude-sdk-[0-9a-f]{64}\.zst$/.test(asset);
  const directory = {
    'windows-x64': process.env.CHAMBER_CONNECTOR_DIR,
    'linux-x64': process.env.CHAMBER_LINUX_CONNECTOR_DIR,
    'macos-arm64': process.env.CHAMBER_MACOS_CONNECTOR_DIR,
  }[channel];
  if (!directory || !isAbsolute(directory) || (!manifest && !sdk && !isExecutable(asset, windows)))
    return missing();

  let file: FileHandle | undefined;
  try {
    // Exclude linked directories, junctions and file aliases. Recheck identity on the open
    // handle so a concurrent release cannot substitute another file between stat and open.
    const root = resolve(/* turbopackIgnore: true */ directory);
    if (relative(root, await realpath(/* turbopackIgnore: true */ root))) return missing();
    const head = request.method === 'HEAD';
    let path = join(/* turbopackIgnore: true */ root, asset);
    let before = await lstat(/* turbopackIgnore: true */ path, { bigint: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!before) {
      const cache = process.env.CHAMBER_CONNECTOR_CACHE;
      if (manifest || !cache || (!head && request.method !== 'GET')) return missing();
      try {
        const entry = await cachedAsset(channel, root, cache, asset, head);
        if (!entry) return missing();
        // Report the known length on a cold HEAD without downloading a single byte.
        if (head)
          return new Response(null, { headers: downloadHeaders(asset, entry.bytes, false) });
        path = entry.path;
        before = await lstat(/* turbopackIgnore: true */ path, { bigint: true });
      } catch {
        // Do not expose a local path or a signed CDN redirect to unauthenticated clients.
        return new Response(null, { status: 503, headers });
      }
    }
    if (!before.isFile() || !before.ino || before.nlink !== 1n) return missing();
    file = await open(
      /* turbopackIgnore: true */ path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await file.stat({ bigint: true });
    const size = Number(stat.size);
    const limit = manifest ? 16 * 1024 : (sdk ? 64 : 150) * 1024 * 1024;
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      !size ||
      size > limit ||
      relative(path, await realpath(/* turbopackIgnore: true */ path)) !== ''
    ) {
      await file.close();
      return missing();
    }
    // Next also dispatches HEAD to GET and omits the body without consuming it.
    if (head) await file.close();
    return new Response(head ? null : download(file, size, request.signal), {
      headers: downloadHeaders(asset, size, manifest),
    });
  } catch {
    await file?.close().catch(() => {});
    return missing();
  }
}
