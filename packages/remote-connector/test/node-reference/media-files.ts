/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Windows 会话文件
 * [代码职责] 限定本机文件引用与发送副本的落盘范围。
 * [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§9.3
 * [关键不变量] 解析链接不读盘。仅点击时打开工作区内普通文件，禁止外部跳转和覆盖。
 * [修改检查]
 *   □ 已读权威文档并核对工作区边界
 *   □ 核对链接、别名、同名文件及目录替换
 *   □ 合同、行为或归属变化同步文档侧 AGENT-DOC-HOOK
 *   □ 核实失败原因并回归 media.test.cjs
 * =============================================================================
 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ATTACHMENT_BYTES, type RemoteAttachment } from '@agent-chamber/remote-protocol';
import { allows, type WorkspaceGrant } from './pairing';

/** UUIDv5 的命名空间属于远程媒体，只摘要会话与消息位置，历史回放沿用同一 ID。 */
export function mediaId(...parts: (string | number)[]) {
  const data = createHash('sha1')
    .update(Buffer.from('15922c02992843d995dc609f0164f12c', 'hex'))
    .update(JSON.stringify(parts))
    .digest();
  data[6] = (data[6] & 15) | 80;
  data[8] = (data[8] & 63) | 128;
  const hex = data.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/** Both adapters verify native image bytes rather than trusting an extension. */
export function imageMime(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
}

export function safeName(value: string) {
  const name = basename(value)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .slice(0, 160)
    .replace(/[\ud800-\udbff]$/, '')
    .replace(/[. ]+$/, '');
  if (!name || /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(name))
    return 'attachment';
  return name;
}

function inside(root: string, path: string) {
  const sub = relative(root, path);
  return !!sub && sub !== '..' && !sub.startsWith('..' + sep) && !isAbsolute(sub);
}

function local(path: string) {
  return (
    !/[\x00-\x1f]/.test(path) &&
    !/^[\\/]{2}/.test(path) &&
    !path.replace(/^[A-Za-z]:[\\/]/, '').includes(':')
  );
}

/** 仅承认消息中的 Markdown 目标。绝不在目录枚举或建立历史快照时 stat 或打开链接。 */
export function localReference(root: string, raw: string) {
  const line = /(?:#L|:)(\d+)(?:(?:-L?|:)\d+)?$/i.exec(raw);
  const value = line ? raw.slice(0, line.index) : raw;
  try {
    let path = /^file:\/{3}/i.test(value) ? fileURLToPath(value) : decodeURIComponent(value);
    if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
    if (!local(path) || !path || path.includes('?') || path.startsWith('#')) return;
    path = resolve(root, path);
    if (!inside(root, path)) return;
    const index = Number(line?.[1]);
    return { path, ...(Number.isSafeInteger(index) && index > 0 ? { line: index } : {}) };
  } catch {
    return;
  }
}

/** 仅原生的显式图片输入可在授权项目外取原图，且需在上行前验图。普通链接一律限定根目录。 */
export async function readMedia(
  grant: WorkspaceGrant,
  path: string,
  nativeImage = false,
  copyFolder?: string,
) {
  const check = async () => {
    if (
      !allows(grant, grant.cwd) ||
      !isAbsolute(path) ||
      !local(path) ||
      (!nativeImage && !inside(grant.cwd, path))
    )
      throw new Error('Outside workspace');
    const actual = await realpath(path);
    if (!local(actual) || (!nativeImage && !inside(grant.cwd, actual)))
      throw new Error('Outside workspace');
    // 禁止通过普通 Markdown、目录别名或原生图片重新读取其他会话的隔离副本。
    if (
      actual.split(sep).some((segment) => segment.toLowerCase() === '.chamber-attachments') &&
      !(copyFolder && inside(copyFolder, actual))
    )
      throw new Error('Private attachment directory');
    const info = await stat(actual, { bigint: true });
    if (!info.isFile() || info.size > MAX_ATTACHMENT_BYTES || info.nlink !== 1n)
      throw new Error('Invalid file');
    return { actual, info };
  };
  const { actual, info } = await check();
  const file = await open(actual, 'r');
  try {
    const handle = await file.stat({ bigint: true });
    const latest = await check();
    if (
      handle.ino !== info.ino ||
      handle.dev !== info.dev ||
      latest.info.ino !== info.ino ||
      latest.info.dev !== info.dev ||
      latest.actual !== actual ||
      !handle.isFile() ||
      handle.size !== info.size ||
      handle.nlink !== 1n
    )
      throw new Error('File changed');
    const buffer = Buffer.alloc(Number(handle.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) throw new Error('Incomplete file');
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (after.mtimeNs !== handle.mtimeNs || after.size !== handle.size)
      throw new Error('File changed');
    return buffer;
  } finally {
    await file.close();
  }
}

async function directDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)) !== path)
    throw new Error('Attachment directory replaced');
}

/** 只复用先前已经完整落盘且身份、长度、时间均未变化的副本。 */
export async function copyStamp(grant: WorkspaceGrant, path: string) {
  if (!allows(grant, grant.cwd) || !inside(grant.cwd, path) || (await realpath(path)) !== path)
    throw new Error('Invalid attachment target');
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > MAX_ATTACHMENT_BYTES)
    throw new Error('Invalid attachment');
  return [path, info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':');
}

/** 单级创建并逐级检查，绝不递归穿过已有 junction。命令重试只接受相同的完整副本。 */
export async function saveCopy(
  grant: WorkspaceGrant,
  folder: string,
  part: RemoteAttachment,
  bytes: Buffer,
) {
  if (!allows(grant, grant.cwd) || !inside(grant.cwd, folder) || !/^[0-9a-f-]{36}$/i.test(part.id))
    throw new Error('Invalid attachment target');
  let path = grant.cwd;
  for (const directory of [...relative(grant.cwd, folder).split(sep), part.id]) {
    path = join(path, directory);
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await directDirectory(path);
    if (path === folder) {
      // Scope the ignore rule to this Connector-owned directory. A normal git add of the
      // workspace must not publish conversation copies or change the project's ignore file.
      try {
        await writeFile(join(folder, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }
  const dest = join(path, safeName(part.name));
  if (!allows(grant, grant.cwd)) throw new Error('Workspace changed');
  try {
    const output = await open(dest, 'wx', 0o600);
    try {
      await directDirectory(path);
      await output.writeFile(bytes);
    } finally {
      await output.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const current = await lstat(dest);
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    !(await readMedia(grant, dest, false, folder)).equals(bytes)
  )
    throw new Error('Attachment conflict');
  return dest;
}
