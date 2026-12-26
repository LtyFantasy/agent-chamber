/**
 * =============================================================================
 * AGENT-CODE-HOOK | Remote Harness · Codex 离线历史
 * [功能概念] 只读可见消息，分页令牌不携带本机路径或原生游标。
 * [代码职责] 核实文件与 session_meta，流式读取原生用户和助手可见项。
 * [权威文档] Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §12.10、§12.29
 * [关键不变量] 不直接展示 response_item，其中包含伪装成用户输入的运行环境。
 * [修改检查]
 *   □ 先对照原生 item_completed 与在线消息 ID。
 *   □ 核对 codex-index、codex-session、codex-offline。
 *   □ 归属或协议变化同步专题。
 *   □ 验证截断、换文件、跨项目及 zstd。
 * =============================================================================
 */
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { Readable, Transform } from 'node:stream';
import { MAX_FRAME_BYTES, type RemoteMessage } from '@agent-chamber/remote-protocol';
import { HistoryError } from './codex-history';
import { fileIdentity, rolloutStamp, type CodexEntry } from './codex-index';
import { bounded } from './codex-session';
import { allows, type WorkspaceGrant } from './pairing';

export interface OfflinePage {
  token: string;
  version: string;
  before: number;
}

const lineLimit = 8 * 1024 * 1024;
const readLimit = 512 * 1024 * 1024;
const pageLimit = 48;
const key = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9_.:-]{1,128}$/i.test(value);

async function* lines(stream: Readable, current: () => boolean) {
  let chunks: Buffer[] = [];
  let size = 0;
  let bytes = 0;
  for await (const part of stream) {
    if (!current()) throw new HistoryError();
    const chunk = part as Buffer;
    bytes += chunk.length;
    if (bytes > readLimit) throw new HistoryError('history_too_large');
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += piece.length;
      // 巨型图片和工具记录不能占满内存。标记历史不完整，继续读取其他可见项。
      if (size <= lineLimit) chunks.push(piece);
      if (end < 0) break;
      if (size) yield size > lineLimit ? undefined : Buffer.concat(chunks, size).toString('utf8');
      chunks = [];
      size = 0;
      start = end + 1;
    }
  }
  if (size) yield size > lineLimit ? undefined : Buffer.concat(chunks, size).toString('utf8');
}

function visibleText(parts: unknown) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => (p?.type === 'text' || p?.type === 'Text') && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
}

/** 有界尾页。补页重读同一稳定版本，不落盘展开压缩内容，不缓存整段对话。 */
export async function readRollout(
  entry: CodexEntry,
  grant: WorkspaceGrant,
  current: () => boolean,
  previous?: OfflinePage,
) {
  const version = rolloutStamp(entry.rollout);
  if (!current() || (previous && previous.version !== version)) throw new HistoryError();
  const file = await open(entry.rollout, 'r');
  let reader: Readable | undefined;
  let stream: Readable | undefined;
  try {
    if (
      fileIdentity(await file.stat({ bigint: true })) !== version ||
      rolloutStamp(entry.rollout) !== version
    )
      throw new HistoryError();
    reader = file.createReadStream({ autoClose: false });
    if (entry.rollout.endsWith('.zst')) {
      const zstd = require('node:zlib') as { createZstdDecompress?: () => Transform };
      if (!zstd.createZstdDecompress) throw new HistoryError();
      stream = reader.pipe(zstd.createZstdDecompress());
      reader.on('error', (error) => stream?.destroy(error));
    } else stream = reader;
    let verified = false;
    let legacy = false;
    let incomplete = false;
    let turn: string | undefined;
    let count = 0;
    let bytes = 0;
    let order = 0;
    const ordinal = { user: 0, assistant: 0 };
    const rows: { message: RemoteMessage & { historyOrderAt?: string }; size: number }[] = [];
    for await (const line of lines(stream, current)) {
      if (!line) {
        if (!verified) throw new HistoryError('history_too_large');
        incomplete = true;
        continue;
      }
      const { type, payload: p, timestamp } = JSON.parse(line);
      if (!verified) {
        if (
          type !== 'session_meta' ||
          p?.id !== entry.id ||
          !allows(grant, p.cwd) ||
          p.parent_thread_id ||
          p.ephemeral ||
          p.archived ||
          p.agent_role ||
          p.agent_nickname ||
          (p.source != null && !['cli', 'appServer', 'app_server', 'vscode'].includes(p.source))
        )
          throw new HistoryError();
        verified = true;
        legacy = /^0\.159\./.test(p.cli_version ?? '');
        continue;
      }
      if (type === 'session_meta') throw new HistoryError();
      if (type !== 'event_msg' || !p) continue;
      if (p.thread_id != null && p.thread_id !== entry.id) throw new HistoryError();
      // 遇到未知重写语义时不显示可能已被原生撤销的输入。
      if (p.type === 'thread_rolled_back') throw new HistoryError();
      if (p.type === 'task_started') {
        turn = key(p.turn_id) ? p.turn_id : undefined;
        ordinal.user = ordinal.assistant = 0;
      }
      if (p.type === 'task_complete' || p.type === 'turn_aborted') turn = undefined;
      let role: 'user' | 'assistant', text: string, messageId: string;
      const turnId = p.turn_id ?? turn;
      if (!key(turnId)) continue;
      if (p.type === 'item_completed' && p.item) {
        const item = p.item;
        if (item.type === 'UserMessage') role = 'user';
        else if (item.type === 'AgentMessage') role = 'assistant';
        else continue;
        text = visibleText(item.content);
        if (!key(item.id)) throw new HistoryError();
        messageId = item.id;
      } else if (legacy && (p.type === 'user_message' || p.type === 'agent_message')) {
        role = p.type === 'user_message' ? 'user' : 'assistant';
        text = typeof p.message === 'string' ? p.message : '';
        messageId = '';
      } else continue;
      if (!text) {
        incomplete = true;
        continue;
      }
      if (legacy) messageId = turnId + ':' + role + ':' + ++ordinal[role];
      if (previous && count >= previous.before) continue;
      const time = p.started_at_ms ?? Date.parse(timestamp);
      if (typeof time !== 'number' || !(time > 0 && time < 253402300800000))
        throw new HistoryError();
      const at = new Date(time).toISOString();
      order = Math.max(order + 1, time);
      const message = {
        role,
        messageId,
        turnId,
        at,
        status: 'completed' as const,
        ...(order !== time && { historyOrderAt: new Date(order).toISOString() }),
        ...bounded(text),
      };
      const size = Buffer.byteLength(JSON.stringify(message)) + 1;
      count++;
      bytes += size;
      rows.push({ message, size });
      while (bytes > MAX_FRAME_BYTES - 8192 || rows.length > pageLimit) bytes -= rows.shift()!.size;
    }
    if (
      !verified ||
      !current() ||
      (previous && previous.before !== count) ||
      rolloutStamp(entry.rollout) !== version ||
      fileIdentity(await file.stat({ bigint: true })) !== version
    )
      throw new HistoryError();
    const before = count - rows.length;
    return {
      messages: rows.map((r) => r.message),
      next: before ? { token: randomUUID(), version, before } : undefined,
      version,
      incomplete: incomplete || !rows.length,
    };
  } finally {
    stream?.destroy();
    reader?.destroy();
    await file.close();
  }
}
