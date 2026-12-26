/**
 * AGENT-CODE-HOOK | Remote Harness §3、§12.10、§12.25
 * One top-level transcript for the selected native ID. Project a small allowlist:
 * never forward request blobs, thinking, system prompts, hidden hooks or subagents.
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  RemoteAccess,
  RemoteControls,
  RemoteMessage,
  SessionUpdate,
} from '@agent-chamber/remote-protocol';
import { directory } from '../pairing';
import { sameDirectory } from './native';
import { uuid } from './wire';
import { nativeTime } from '../session-directory';

export interface Transcript {
  sid: string;
  path: string;
  cwd: string;
  title?: string;
  updated: number;
  lastActivityAt?: string;
}
type RecordValue = Record<string, unknown>;
export function object(x: unknown): RecordValue {
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as RecordValue) : {};
}
export function identifier(value: unknown) {
  if (typeof value === 'string' && uuid.test(value)) return value;
}
export function label(value: unknown, limit = 256) {
  if (
    typeof value === 'string' &&
    value.trim().length &&
    value.length <= limit &&
    !/[\x00-\x1f\ud800-\udfff]/u.test(value)
  )
    return value;
}

export function permission(value: unknown): RemoteAccess['claudeMode'] {
  if (
    value === 'default' ||
    value === 'auto' ||
    value === 'plan' ||
    value === 'acceptEdits' ||
    value === 'dontAsk' ||
    value === 'bypassPermissions'
  )
    return value;
}

function safe(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) throw Error('Unexpected transcript');
  return stat;
}

/** Accept projects/<one directory>/<id>.jsonl, never nested subagents or links. */
export function transcriptPath(home: string, path: unknown, sid: string) {
  if (typeof path !== 'string' || !uuid.test(sid) || basename(path) !== sid + '.jsonl') return;
  const target = resolve(path);
  if (!sameDirectory(dirname(dirname(target)), join(home, 'projects'))) return;
  if (existsSync(dirname(target))) directory(dirname(target));
  if (existsSync(target)) safe(target);
  return target;
}

export interface Slice {
  start: number;
  next: number;
  size: number;
  rows: RecordValue[];
  gap: boolean;
  identity: string;
}
const pageBytes = 1024 * 1024;

/** A command receipt is a new local fact. Use the EOF at the instant we
 * respond to a hook or write to an inbox, independently of replay backlog. */
export function receiptReader(file: string, sid: string, cwd: string) {
  // A genuinely blank --bg session creates its project directory on first
  // input. Wait for Claude to create it. readSlice revalidates before reading.
  if (existsSync(dirname(file))) directory(dirname(file));
  const before = existsSync(file) ? safe(file) : undefined;
  let identity = before && [before.dev, before.ino, before.birthtimeNs].join(':');
  let offset = Number(before?.size ?? 0);
  const stream = new Timeline();
  return () => {
    if (!identity && !existsSync(file)) return;
    const next = readSlice(file, sid, { from: offset });
    if (identity && next.identity !== identity) throw Error('Changed receipt source');
    identity = next.identity;
    offset = next.next;
    return stream.consume(next.rows, cwd);
  };
}
/** Native writes can split a UTF-8 line. Consume complete lines only. For a
 * backwards page align to the preceding page's exact boundary. */
export function readSlice(
  path: string,
  sid: string,
  range: { from?: number; before?: number; bytes?: number } = {},
): Slice {
  directory(dirname(path));
  const check = safe(path);
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.ino !== check.ino || stat.dev !== check.dev || stat.nlink !== 1n)
      throw Error('Transcript changed');
    const size = Number(stat.size);
    const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
    const bytes = range.bytes ?? pageBytes;
    const end =
      range.before ?? (range.from === undefined ? size : Math.min(size, range.from + bytes));
    const base = range.from ?? Math.max(0, end - bytes);
    if (end > size || end < base || base < 0) throw Error('Transcript truncated');
    const buf = Buffer.alloc(end - base);
    const n = readSync(fd, buf, 0, buf.length, base);
    if (n !== buf.length) throw Error('Transcript changed');
    let start = 0,
      gap = false;
    if (base > 0 && range.from === undefined) {
      const prev = Buffer.alloc(1);
      readSync(fd, prev, 0, 1, base - 1);
      if (prev[0] !== 10) {
        start = buf.indexOf(10) + 1;
        if (!start || start === n) {
          gap = true;
          start = 0;
        }
      }
    }
    let last = buf.lastIndexOf(10) + 1;
    if (!last && n >= bytes) {
      gap = true;
      last = n;
    }
    const rows: RecordValue[] = [];
    for (const line of buf.toString('utf8', start, last).split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = object(JSON.parse(line));
        if (r.sessionId !== sid || r.isSidechain) continue;
        if (
          [
            'user',
            'assistant',
            'queue-operation',
            'api-request',
            'permission-mode',
            'custom-title',
            'ai-title',
          ].includes(String(r.type)) ||
          (r.type === 'attachment' && object(r.attachment).type === 'queued_command') ||
          (r.type === 'system' && r.subtype === 'turn_duration')
        )
          rows.push(r);
      } catch {
        gap = true;
      }
    }
    return { start: base + start, next: base + last, size, rows, gap, identity };
  } finally {
    closeSync(fd);
  }
}

/** Only sample transcript metadata on catalog refresh. No directory outside
 * the native project store is traversed. Native IDs are filenames, not titles. */
export function* candidates(home: string) {
  const root = join(home, 'projects');
  if (!existsSync(root)) return;
  directory(root);
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    const project = join(root, dir.name);
    try {
      directory(project);
      for (const item of readdirSync(project, { withFileTypes: true })) {
        if (!item.isFile() || !item.name.endsWith('.jsonl')) continue;
        const sid = item.name.slice(0, -6);
        if (!uuid.test(sid)) continue;
        const path = join(project, item.name);
        try {
          const stat = safe(path);
          yield { path, sid, updated: Number(stat.mtimeMs), size: Number(stat.size) };
        } catch {
          /* Ignore a removed file. */
        }
      }
    } catch {
      /* One inaccessible directory must not hide the rest. */
    }
  }
}

export function summarize(file: Omit<Transcript, 'cwd'>): Transcript | undefined {
  const { path, sid } = file;
  const head = readSlice(path, sid, { from: 0, bytes: 65536 });
  const rows =
    head.size <= head.next
      ? head.rows
      : [...head.rows, ...readSlice(path, sid, { bytes: 65536 }).rows];
  let cwd: string | undefined, title: string | undefined;
  let lastActivityAt: string | undefined;
  for (const row of rows) {
    if ((row.type === 'user' || row.type === 'assistant') && typeof row.cwd === 'string') {
      if (cwd && !sameDirectory(cwd, row.cwd)) return;
      cwd = row.cwd;
      // mtime changes on rename/replay and process start changes on resume.
      // Only use timestamps from dated main-session conversation records.
      const at = nativeTime(row.timestamp);
      if (at && (!lastActivityAt || lastActivityAt < at)) lastActivityAt = at;
    }
    if (row.type === 'custom-title') title = label(row.customTitle, 512) ?? title;
    if (row.type === 'ai-title') title ??= label(row.aiTitle, 512);
  }
  if (cwd) return { ...file, cwd, title, lastActivityAt };
}

export function message(
  id: string,
  turnId: string | null,
  role: RemoteMessage['role'],
  text: string,
  at: string,
  status: RemoteMessage['status'] = 'completed',
): RemoteMessage {
  return {
    messageId: id,
    turnId,
    role,
    text: text.slice(0, 32768).replace(/[\0\ud800-\udfff]/gu, '\uFFFD'),
    at,
    status,
    ...(text.length > 32768 && { truncated: true }),
  };
}
function time(v: unknown) {
  if (typeof v === 'string' && Number.isFinite(Date.parse(v))) return new Date(v).toISOString();
}
function count(v: unknown) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}

function visible(blocks: unknown) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => {
      const b = object(block);
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      if (b.type === 'image') return '〔图片 · 在电脑端查看〕';
      if (b.type === 'document') return '〔文件 · 在电脑端查看〕';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Peer wrappers contain native instructions. Use the exact queued text when
 * Claude's sentAtMs identifies it; never turn arbitrary system text into a user. */
function peerText(text: string, queued?: string) {
  if (queued && text.includes(queued)) return queued;
  const intro = 'Another Claude session sent a message:\n';
  if (text.startsWith(intro))
    return text.slice(intro.length).split('\n\nThis came from another Claude session')[0];
  return text;
}
export type Decision = { toolId: string; choice: unknown; source: unknown };
type TimedMessage = SessionUpdate['messages'][number];
export class Timeline {
  prompt: string | null = null;
  request?: string;
  mode?: RemoteAccess['claudeMode'];
  controls: RemoteControls = {};
  private ordered = 0;
  // An Agent result can contain the child transcript verbatim. Preserve the
  // main tool status without transcribing it, including across live batches.
  private readonly childCalls = new Set<string>();
  private queued = new Map<number, string>();
  /** The display hook's message_id differs from both transcript UUIDs and
   * the provider ID. requestRef is stable across a live delta and replay. */
  private partial?: { id: string; index: number; message: RemoteMessage };
  private finished?: string;
  private missing?: string;

  get incomplete() {
    return !!this.missing;
  }

  interrupt() {
    const row = this.partial?.message;
    this.partial = undefined;
    return row ? [{ ...row, status: 'interrupted' as const }] : [];
  }

  display(x: RecordValue, at: string) {
    if (
      !this.request ||
      this.finished === this.request ||
      typeof x.delta !== 'string' ||
      typeof x.index !== 'number' ||
      !Number.isInteger(x.index) ||
      !identifier(x.message)
    )
      return;
    if (x.index === 0) {
      this.partial = {
        id: String(x.message),
        index: -1,
        message: message('reply:' + this.request, this.prompt, 'assistant', '', at, 'streaming'),
      };
    }
    const live = this.partial;
    if (!live || live.id !== x.message || live.index + 1 !== x.index) {
      this.missing = this.request;
      return;
    }
    live.index = x.index;
    const row = live.message;
    if (!row.truncated)
      live.message = message(
        row.messageId,
        row.turnId,
        'assistant',
        row.text + x.delta,
        row.at,
        x.final === true ? 'completed' : 'streaming',
      );
    else if (x.final === true) live.message = { ...row, status: 'completed' };
    if (x.final === true) this.partial = undefined;
    return live.message;
  }

  current() {
    return this.partial?.message;
  }
  consume(rows: RecordValue[], cwd: string) {
    const messages = new Map<string, TimedMessage>();
    const decisions: Decision[] = [];
    const enqueued: string[] = [];
    for (const r of rows) {
      if (typeof r.cwd === 'string' && !sameDirectory(r.cwd, cwd)) continue;
      const at = time(r.timestamp);
      if (r.type === 'permission-mode') {
        this.mode = permission(r.permissionMode);
        continue;
      }
      if (!at) continue;
      if (r.type === 'api-request') {
        if (r.querySource === 'repl_main_thread') this.request = identifier(r.id);
        continue;
      }
      if (r.type === 'queue-operation') {
        if (r.operation === 'enqueue' && typeof r.content === 'string') {
          enqueued.push(r.content);
          if (r.content.length <= 16000) {
            this.queued.set(Date.parse(at), r.content);
            if (this.queued.size > 64) this.queued.delete(this.queued.keys().next().value!);
          }
        }
        continue;
      }
      const id = identifier(r.uuid);
      if (!id) continue;
      const add = (
        role: RemoteMessage['role'],
        body: string,
        mid = id,
        status: RemoteMessage['status'] = 'completed',
      ) => {
        if (!body) return;
        this.ordered = Math.max(this.ordered, Date.parse(at));
        const item: TimedMessage = message(mid, this.prompt, role, body, at, status);
        if (this.ordered > Date.parse(at))
          item.historyOrderAt = new Date(this.ordered).toISOString();
        messages.set(mid, item);
      };
      if (r.type === 'attachment') {
        const a = object(r.attachment);
        if (
          a.type === 'queued_command' &&
          object(a.origin).kind === 'peer' &&
          typeof a.prompt === 'string'
        )
          add('user', a.prompt);
        continue;
      }
      const msg = object(r.message);
      const blocks: RecordValue[] = Array.isArray(msg.content) ? msg.content.map(object) : [];
      if (r.type === 'user' && msg.role === 'user') {
        const origin = object(r.origin);
        const peer = origin.kind === 'peer';
        // Claude 2.1.355 delivers an asynchronous child result again as a
        // synthetic user turn. Its output path, ID and reply are all private.
        if (origin.kind === 'task-notification') {
          const body = visible(msg.content);
          const tool = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(body)?.[1];
          if (
            (tool && this.childCalls.has(tool)) ||
            (origin.producer === 'session-task' && /<subagent_tokens>|<summary>Agent "/.test(body))
          )
            continue;
        }
        if ((r.isMeta && !peer) || r.isCompactSummary) continue;
        for (const block of blocks) {
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          const d = object(r.permissionDecision);
          const child =
            this.childCalls.has(block.tool_use_id) || !!label(object(r.toolUseResult).agentId);
          decisions.push({ toolId: block.tool_use_id, choice: d.decision, source: d.source });
          add(
            'tool',
            (!child && visible(block.content)) ||
              (block.is_error ? '工具调用已拒绝或失败' : '工具调用完成'),
            id,
            block.is_error ? 'failed' : 'completed',
          );
        }
        const body = visible(msg.content);
        if (!body) continue;
        this.prompt = identifier(r.promptId) ?? id;
        this.request = undefined;
        this.mode = permission(r.permissionMode);
        add('user', peer ? peerText(body, this.queued.get(Number(r.sentAtMs))) : body);
      }
      if (r.type !== 'assistant' || msg.role !== 'assistant') continue;
      const ref = identifier(r.requestRef);
      const body = visible(msg.content);
      if (body) {
        const mid = ref ? 'reply:' + ref : id;
        if (ref && this.partial?.message.messageId === mid) this.partial = undefined;
        if (ref && ref === this.missing) this.missing = undefined;
        if (ref) this.finished = ref;
        add('assistant', body, mid, r.isApiErrorMessage ? 'failed' : 'completed');
      }
      for (const b of blocks) {
        if (b.type === 'tool_use' && label(b.name)) {
          if ((b.name === 'Agent' || b.name === 'Task') && typeof b.id === 'string') {
            this.childCalls.add(b.id);
            if (this.childCalls.size > 256)
              this.childCalls.delete(this.childCalls.values().next().value!);
          }
          add('tool', String(b.name), id);
        }
      }
      const model = label(r.requestedModel) ?? label(msg.model);
      const effort = label(r.perTurnEffort) ?? label(r.effort);
      const u = object(msg.usage);
      const used =
        count(u.input_tokens) +
        count(u.cache_read_input_tokens) +
        count(u.cache_creation_input_tokens) +
        count(u.output_tokens);
      if (model)
        this.controls = {
          model,
          source: 'last',
          ...(effort && { effort }),
          ...(used && Number.isSafeInteger(used) && { usage: { used, at } }),
        };
    }
    return { messages: [...messages.values()], enqueued, decisions };
  }
}
