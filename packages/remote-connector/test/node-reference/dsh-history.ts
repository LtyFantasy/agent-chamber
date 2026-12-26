/**
 * AGENT-CODE-HOOK | Remote Harness §12.23、§12.26、§12.28、§12.29
 * Read the stock DSH JSONL store. The original writer alone owns session.lock,
 * migration, recovery and repair. Nothing from a log selects an executable.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  type BigIntStats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setImmediate as yieldThread } from 'node:timers/promises';
import { directory } from './pairing';
import type { EventView, Summary } from './dsh-pipe';

// The bundle uses Node 26 while the project still uses @types/node 20.
// A runtime without Zstandard can continue using a live Host.
const zstd: {
  zstdDecompressSync?: (
    data: Buffer,
    options: { maxOutputLength: number; params: Record<number, number> },
  ) => Buffer;
  constants: { ZSTD_d_windowLogMax: number };
} = require('node:zlib');

export const dshSessionId = /^session-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const logName = 'session.v4.jsonl.zstd';
const headerBytes = 65536;
const maxFrame = 32 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
export interface DshLog extends Summary {
  path: string;
  revision: string;
  createdAt: number;
}

function safe(st: BigIntStats) {
  return (
    !!st.ino && (!process.getuid || (st.uid === BigInt(process.getuid()) && !(st.mode & 0o022n)))
  );
}

function folder(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || !safe(stat)) throw Error('Invalid DSH directory');
}

function revision(st: BigIntStats) {
  if (!st.isFile() || st.nlink !== 1n || !safe(st)) throw Error('Invalid DSH log');
  return [st.dev, st.ino, st.birthtimeNs, st.size, st.mtimeNs, st.ctimeNs].join(':');
}

// Open read-only and compare the same file before and after processing. Windows
// has no O_NOFOLLOW. directory() also rejects junctions in any parent.
function reader(path: string, expected: string) {
  directory(dirname(path));
  if (revision(lstatSync(path, { bigint: true })) !== expected) throw Error('Stale DSH log');
  const flags = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, constants.O_RDONLY | flags);
  try {
    if (revision(fstatSync(fd, { bigint: true })) === expected) return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  closeSync(fd);
  throw Error('Stale DSH log');
}

function json(path: string) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return;
  const expected = revision(st);
  if (st.size > 4n * 1024n * 1024n) throw Error('Oversized DSH metadata');
  const fd = reader(path, expected);
  try {
    const buf = Buffer.alloc(Number(st.size));
    if (readSync(fd, buf) !== buf.length || revision(fstatSync(fd, { bigint: true })) !== expected)
      throw Error('Unstable DSH metadata');
    return JSON.parse(decoder.decode(buf));
  } finally {
    closeSync(fd);
  }
}

function archives(home: string): Set<string> {
  const doc = json(join(home, '.dsh', 'storages', 'workspace.json'));
  if (doc === undefined) return new Set();
  const ids = doc?.global?.archivedSessionIds;
  if (
    doc?.unit?.name !== 'workspace' ||
    doc.unit.version !== 2 ||
    !Array.isArray(ids) ||
    ids.some((id) => typeof id !== 'string') ||
    doc.global.pendingMutation
  )
    throw Error('Unknown DSH workspace registry');
  return new Set(ids);
}

// DSH writes one independent frame for the header, then one per event batch.
// Node 22 stops at the first frame, even on a truncated block. Determine each
// complete boundary from the Zstandard header and 3-byte block sizes first.
function boundary(buf: Buffer) {
  if (buf.length < 5) return;
  const flags = buf[4];
  if (buf.readUInt32LE(0) !== 0xfd2fb528 || flags & 0x18) throw Error('Invalid DSH frame');
  const single = !!(flags & 32),
    size = flags >>> 6,
    dict = flags & 3;
  let offset = 5 + Number(!single) + (dict === 3 ? 4 : dict) + (size ? 1 << size : Number(single));
  while (offset + 3 <= buf.length) {
    const block = buf.readUIntLE(offset, 3);
    const kind = (block >>> 1) & 3;
    if (kind === 3) throw Error('Invalid DSH block');
    offset += 3 + (kind === 1 ? 1 : block >>> 3);
    if (block & 1) {
      if (flags & 4) offset += 4;
      return offset <= buf.length ? offset : undefined;
    }
  }
}

function decode(buf: Buffer, limit: number) {
  if (!zstd.zstdDecompressSync) throw Error('Zstandard unavailable');
  const raw = zstd.zstdDecompressSync(buf, {
    maxOutputLength: limit,
    params: { [zstd.constants.ZSTD_d_windowLogMax]: 25 },
  });
  if (raw.at(-1) !== 10) throw Error('Incomplete DSH record');
  return decoder.decode(raw.subarray(0, raw.length - 1));
}

function header(buf: Buffer, sessionId: string, project: string) {
  const end = boundary(buf);
  if (!end || end > headerBytes) throw Error('Invalid DSH header');
  const h = JSON.parse(decode(buf.subarray(0, end), headerBytes));
  if (
    h?.type !== 'session' ||
    h.version !== 4 ||
    h.id !== sessionId ||
    typeof h.cwd !== 'string' ||
    !h.cwd ||
    !Number.isSafeInteger(h.createdAt) ||
    h.createdAt < 0 ||
    h.origin !== undefined ||
    h.parentSession !== undefined ||
    h.delegationDepth !== 0 ||
    h.isSeeded !== false
  )
    throw Error('Not a primary DSH session');
  // Native projectKey is deliberately lossy. It is an additional consistency
  // check only, never used instead of the actual workspace grant.
  const encoded = h.cwd
    .replace(/[\\/:]+/g, '-')
    .replace(
      /[^a-zA-Z0-9._-]/g,
      (ch: string) => '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'),
    );
  if (project !== '--' + (encoded.replace(/^-+/, '') || 'root').slice(0, 251) + '--')
    throw Error('Wrong DSH project directory');
  return { cwd: h.cwd as string, createdAt: h.createdAt as number, end };
}

/** Each generation is a complete replacement, never another append segment.
 * A future generation, mixed encodings and pending migration all fail closed. */
function inspect(dir: string) {
  folder(dir);
  const names = readdirSync(dir);
  let latest = 0;
  for (const name of names) {
    const match = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/.exec(name);
    if (!match) continue;
    if (!match[2]) throw Error('Mixed DSH log formats');
    latest = Math.max(latest, Number(match[1] ?? 0));
  }
  if (latest !== 4) throw Error('Unsupported DSH generation');
  const path = join(dir, logName);
  const st = lstatSync(path, { bigint: true });
  return { path, revision: revision(st), updatedAt: Number(st.mtimeMs) };
}

function summary(
  home: string,
  file: ReturnType<typeof inspect>,
  sessionId: string,
  project: string,
): DshLog {
  const fd = reader(file.path, file.revision);
  let first;
  try {
    const buf = Buffer.alloc(headerBytes);
    first = header(buf.subarray(0, readSync(fd, buf)), sessionId, project);
  } finally {
    closeSync(fd);
  }
  const { cwd, createdAt } = first;
  const row: DshLog = { ...file, sessionId, cwd, createdAt };
  // An optional checkpoint belongs to one immutable lifecycle. Only use the
  // title, active directory and last prompt timestamp. Do not project prompts.
  const cache = json(
    join(home, '.dsh', 'storages', 'session_projcache', 'sessions', sessionId + '.json'),
  );
  const id = cache?.record?.identity;
  if (
    cache?.version === 7 &&
    id?.formatVersion === 4 &&
    id.createdAt === createdAt &&
    id.cwd === cwd &&
    id.isSeeded === false
  ) {
    const rows = cache.record.rows;
    const work = rows?.workingDirectory?.val;
    if (work !== undefined && work !== cwd) throw Error('Changed DSH directory');
    if (typeof rows?.title?.val === 'string') row.title = rows.title.val.slice(0, 512);
    const time = rows?.sessionListMetadata?.val?.lastPromptAt;
    if (Number.isSafeInteger(time) && time >= createdAt) row.lastPromptAt = row.updatedAt = time;
  }
  return row;
}

/** Only immediate, user-owned session directories. Duplicate native IDs have
 * no unambiguous source. Keep metadata in memory, never cache decoded bodies. */
export class DshIndex {
  private files = new Map<string, DshLog>();
  constructor(private readonly home = homedir()) {}

  async scan(active: () => boolean) {
    const rows = new Map<string, DshLog>();
    const seen = new Set<string>();
    const root = join(this.home, '.dsh', 'sessions');
    try {
      if (!zstd.zstdDecompressSync) return [];
      directory(root);
      folder(dirname(root));
      folder(root);
      const archived = archives(this.home);
      for (const project of readdirSync(root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const base = join(root, project.name);
        try {
          folder(base);
          for (const session of readdirSync(base, { withFileTypes: true })) {
            if (!active()) return [];
            const id = session.name;
            if (!dshSessionId.test(id) || archived.has(id) || !session.isDirectory()) continue;
            if (seen.has(id)) {
              rows.delete(id);
              continue;
            }
            seen.add(id);
            if (seen.size % 32 === 0) await yieldThread();
            try {
              const file = inspect(join(base, id));
              const cached = this.files.get(id);
              rows.set(
                id,
                cached?.path === file.path && cached.revision === file.revision
                  ? cached
                  : summary(this.home, file, id, project.name),
              );
            } catch {
              // Deleted, incomplete, incompatible or redirected native session.
            }
          }
        } catch {
          // One unreadable project cannot hide the others.
        }
      }
    } catch {
      rows.clear();
    }
    this.files = rows;
    return [...rows.values()];
  }

  current(log: DshLog) {
    try {
      const session = dirname(log.path);
      directory(session);
      const project = dirname(session),
        root = dirname(project);
      folder(project);
      folder(root);
      folder(dirname(root));
      // A new duplicate since the last scan makes the native ID ambiguous.
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === basename(project)) continue;
        if (
          lstatSync(join(root, entry.name, log.sessionId), { throwIfNoEntry: false })?.isDirectory()
        )
          return false;
      }
      return !archives(this.home).has(log.sessionId) && inspect(session).revision === log.revision;
    } catch {
      return false;
    }
  }
}

function visible(parts: unknown) {
  if (!Array.isArray(parts)) return '';
  return parts
    .flatMap((p) => {
      if (p?.type === 'text' && typeof p.text === 'string') return [p.text];
      if (p?.type === 'image') return ['[图片]'];
      if (p?.type === 'file') return ['[文件]'];
      return [];
    })
    .join('\n')
    .slice(0, 32769);
}

/** Stream complete batches on demand, holding at most one page of visible
 * messages. Never write a repaired tail or fall back to an older generation. */
export async function dshPage(log: DshLog, before: number | undefined, active: () => boolean) {
  const fd = reader(log.path, log.revision);
  const events: EventView[] = [];
  let more = false,
    seq = 0,
    turn: number | null = null,
    title = log.title;
  let buf = Buffer.alloc(headerBytes),
    start = 0,
    used = 0;
  try {
    const fill = () => {
      if (start) {
        buf.copyWithin(0, start, used);
        used -= start;
        start = 0;
      }
      if (used === buf.length) {
        if (used >= maxFrame) throw Error('Oversized DSH frame');
        buf = Buffer.concat([buf, Buffer.alloc(used)]);
      }
      const n = readSync(fd, buf, used, buf.length - used, null);
      used += n;
      return n;
    };
    fill();
    const h = header(buf.subarray(0, used), log.sessionId, basename(dirname(dirname(log.path))));
    if (h.cwd !== log.cwd || h.createdAt !== log.createdAt) throw Error('Changed DSH identity');
    start = h.end;
    let nextYield = performance.now() + 10;
    while (start < used || fill()) {
      let end = boundary(buf.subarray(start, used));
      while (end === undefined) {
        if (!fill()) throw Error('Torn DSH frame');
        end = boundary(buf.subarray(start, used));
      }
      const text = decode(buf.subarray(start, start + end), maxFrame);
      start += end;
      for (let pos = 0; pos < text.length; ) {
        const endOfLine = text.indexOf('\n', pos);
        const line = endOfLine === -1 ? text.slice(pos) : text.slice(pos, endOfLine);
        pos = endOfLine === -1 ? text.length : endOfLine + 1;
        if (performance.now() >= nextYield) {
          await yieldThread();
          if (!active()) throw Error('DSH read cancelled');
          nextYield = performance.now() + 10;
        }
        const ev = JSON.parse(line);
        if (
          ev?.seq !== seq++ ||
          !Number.isSafeInteger(ev.time) ||
          ev.time < 0 ||
          typeof ev.type !== 'string' ||
          !Number.isFinite(new Date(ev.time).getTime())
        )
          throw Error('Invalid DSH event');
        const { type, data } = ev;
        if (type === 'workspace-root/change' || type === 'working-directory/change')
          throw Error('Changed DSH directory');
        if (type === 'turn/start' || type === 'step/start') turn = data.turn;
        if (type === 'turn/end') turn = null;
        if (type === 'session/title' && typeof data?.title === 'string')
          title = data.title.slice(0, 512);
        if (before !== undefined && ev.seq >= before) continue;
        const user = type === 'user/message' && data?.source?.kind === 'user';
        if (!user && type !== 'assistant/message' && type !== 'assistant/attempt') continue;
        const current = data.turn ?? turn;
        if (
          (current !== null && (!Number.isSafeInteger(current) || current < 0)) ||
          (!user && (current === null || !Number.isSafeInteger(data.step) || data.step < 0))
        )
          throw Error('Invalid DSH turn');
        const body = visible(user ? data.content : data.message?.content);
        if (!body) continue;
        events.push({
          type,
          time: ev.time,
          seq: ev.seq,
          turn: current,
          step: data.step,
          text: body,
        });
        if (events.length > 64) {
          events.shift();
          more = true;
        }
      }
    }
    if (revision(fstatSync(fd, { bigint: true })) !== log.revision) throw Error('DSH log changed');
    return { events, title, before: more ? events[0].seq : undefined };
  } finally {
    closeSync(fd);
  }
}
