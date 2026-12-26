/**
 * AGENT-CODE-HOOK | Remote Harness §12.22 · 本机平台发行通道
 * 初装由用户信任的 Chamber 网页固定文件摘要。后续只信任初装时写入的发行公钥。
 * 清单没有下载地址或命令字段。更新不带配对凭据，也不跟随跳转。
 */
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { createReadStream, existsSync, linkSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { chamberOrigin } from './origin';
import { target as native, supportsPackage, programName } from './platform';

export interface Build {
  version: string;
  publicKey: string;
}

declare const __CHAMBER_RELEASE__: Build | null;
/** 未打包及日常开发版没有自动执行远程代码的入口。 */
export const build = typeof __CHAMBER_RELEASE__ !== 'undefined' ? __CHAMBER_RELEASE__ : null;
export interface Image {
  version: string;
  sha256: string;
}
export interface Release extends Image {
  bytes: number;
  signature: string;
}

/** 只包含公开版本指针，随安装配置一起由本机凭据模块 保护。旧包始终是可恢复的基线。 */
export interface Channel {
  origin: string;
  publicKey: string;
  manager: Image;
  base?: string;
  active?: Image;
  pending?: Image;
  trial?: { launch: string; previous?: Image };
  blocked?: string;
  previous?: Image;
}

export function validVersion(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})$/.test(value) &&
    value.split('.').every((part) => Number.isSafeInteger(Number(part)))
  );
}
export function compareVersions(left: string, right: string) {
  if (!validVersion(left) || !validVersion(right)) throw new Error('Invalid version');
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function parseRelease(value: unknown, publicKey: string): Release {
  if (!value || typeof value !== 'object') throw new Error('Invalid release');
  const { schema, platform, version, bytes, sha256, signature } = value as Record<string, unknown>;
  if (
    schema !== 1 ||
    !supportsPackage() ||
    platform !== native.platform ||
    !validVersion(version) ||
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes > 150 * 1024 * 1024 ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    typeof signature !== 'string' ||
    !/^[A-Za-z0-9+/]{86}==$/.test(signature)
  )
    throw new Error('Invalid release');
  const key = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const data = Buffer.from(JSON.stringify([schema, platform, version, bytes, sha256]));
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, data, key, Buffer.from(signature, 'base64'))
  )
    throw new Error('Unsigned release');
  return { version, bytes, sha256, signature };
}

export async function digest(path: string) {
  if (!lstatSync(path).isFile()) throw new Error('Not a regular file');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function binDir(dir: string) {
  const bin = join(dir, 'bin');
  if (!existsSync(bin)) mkdirSync(bin, { mode: 0o700 });
  if (!lstatSync(bin).isDirectory()) throw new Error('Unexpected release directory');
  return bin;
}

export function imagePath(dir: string, channel: Channel, image = channel.manager) {
  if (!/^[a-f0-9]{64}$/.test(image.sha256)) throw new Error('Invalid image');
  return join(
    binDir(dir),
    image.sha256 === channel.manager.sha256
      ? programName
      : 'worker-' + image.sha256 + native.suffix,
  );
}

/** 兼容代理的分块响应，每次写入前执行上限检查。 */
async function receive(
  origin: string,
  asset: string,
  limit: number,
  signal: AbortSignal,
  consume: (bytes: Uint8Array) => Promise<void>,
) {
  const url = new URL('/connector/' + native.channel + '/' + asset, chamberOrigin(origin));
  const res = await fetch(url, {
    signal,
    redirect: 'error',
    credentials: 'omit',
    headers: { 'cache-control': 'no-cache', 'accept-encoding': 'identity' },
  });
  const length = res.headers.get('content-length');
  if (res.status !== 200 || !res.body || (length && Number(length) > limit)) {
    await res.body?.cancel();
    throw new Error('Unavailable release');
  }
  const reader = res.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > limit) throw new Error('Excess bytes');
      await consume(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readRelease(channel: Channel, signal: AbortSignal) {
  const data: Buffer[] = [];
  await receive(
    channel.origin,
    'release.json',
    16384,
    AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    async (bytes) => {
      data.push(Buffer.from(bytes));
    },
  );
  return parseRelease(JSON.parse(Buffer.concat(data).toString('utf8')), channel.publicKey);
}

/** 暂存文件和目标同卷。发布时只新增，不覆盖任何已有的本机程序。 */
export async function download(
  dir: string,
  channel: Channel,
  release: Release,
  signal: AbortSignal,
  commit: (publish: () => void) => void = (publish) => publish(),
) {
  const expected = parseRelease(
    { ...release, schema: 1, platform: native.platform },
    channel.publicKey,
  );
  const target = imagePath(dir, channel, expected);
  if (existsSync(target)) {
    if ((await digest(target)) !== expected.sha256) throw new Error('Occupied release path');
    commit(() => {});
    return;
  }
  const part = join(dirname(target), randomUUID() + '.part');
  const output = await open(part, 'wx', 0o600);
  try {
    try {
      const bytes = await receive(
        channel.origin,
        'chamber-connector-' + expected.version + native.suffix,
        expected.bytes,
        AbortSignal.any([signal, AbortSignal.timeout(300000)]),
        async (chunk) => output.writeFile(chunk),
      );
      if (bytes !== expected.bytes) throw new Error('Truncated release');
      if (!native.suffix) await output.chmod(0o700);
      await output.sync();
    } finally {
      await output.close();
    }
    if ((await digest(part)) !== expected.sha256) throw new Error('Release digest mismatch');
    signal.throwIfAborted();
    let created = false;
    try {
      commit(() => {
        linkSync(part, target);
        created = true;
      });
    } catch (error) {
      if (created) unlinkSync(target);
      throw error;
    }
  } finally {
    await unlink(part).catch(() => {});
  }
}
