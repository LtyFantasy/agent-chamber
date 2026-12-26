/**
 * AGENT-CODE-HOOK | Remote Harness §12.10（plans/remote-harness-sessions-prototype.md）
 * 只取已核准线程的只读投影。游标、图片引用和延迟输出的定位信息只留在本机。
 * 回归 codex-history.test.cjs：活动头、倒序翻页、重复游标、断线和单项大小。
 */
import { randomUUID } from 'node:crypto';
import type { CodexRpc } from './codex-rpc';
import type { Thread, Turn } from './codex-session';

type Page<T> = { data: T[]; nextCursor?: string | null };
type Entry = {
  turnId: string;
  item: Turn['items'][number];
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  outputDeferred?: boolean;
};
export interface NativeHistory {
  initialTurnsPage?: Page<Turn> | null;
  turnsBackwardsCursor?: string | null;
}

/** 不接受网页指定的原生游标。令牌只在本次附着和对应消息边界有效。 */
export interface HistoryPosition {
  token: string;
  heads: Turn[];
  turns?: string;
  items?: string;
}
export interface HistoryBatch {
  turns: Turn[];
  next?: HistoryPosition;
}

export class HistoryError extends Error {
  constructor(
    readonly reason: 'history_too_large' | 'history_unavailable' = 'history_unavailable',
  ) {
    super(reason);
  }
}

// 不向 resume 索要任何正文，尤其不能让活跃轮次的一张图撑满整个响应。
export const headRequest = { limit: 8, sortDirection: 'desc', itemsView: 'notLoaded' } as const;
const itemLimit = 16;
const pageBudget = 4 * 1024 * 1024;
const callsPerBatch = 6;

function cursor(value: unknown, previous?: string) {
  if (value == null) return;
  if (typeof value !== 'string' || !value || value === previous) throw new HistoryError();
  return value;
}

function headers(page: Page<Turn>) {
  if (
    !Array.isArray(page?.data) ||
    page.data.length > headRequest.limit ||
    page.data.some((t) => !t?.id || !t.status) ||
    new Set(page.data.map((t) => t.id)).size !== page.data.length
  )
    throw new HistoryError();
  return page.data.map((turn) => ({ ...turn, items: [], itemsView: undefined }));
}

/** 局部不可变续点。旧请求在失效或出错前不能消耗下一页。 */
export async function historyBatch(
  rpc: Pick<CodexRpc, 'read'>,
  thread: Pick<Thread, 'id' | 'status'>,
  source: NativeHistory | HistoryPosition,
  current: () => boolean,
): Promise<HistoryBatch> {
  const first = !('token' in source);
  const seed = first ? source.initialTurnsPage : undefined;
  let heads = !first ? [...source.heads] : seed ? headers(seed) : [];
  let turns = !first ? source.turns : cursor(seed ? seed.nextCursor : source.turnsBackwardsCursor);
  let items = !first ? source.items : undefined;
  const output: Turn[] = [];
  let bytes = 0;
  // 首次没有续点时，从最新一轮开始。
  let needHeads = first && !seed;
  const seen = new Set<string>();
  for (let calls = 0; calls < callsPerBatch && bytes < pageBudget; calls++) {
    if (!current()) throw new HistoryError();
    if (!heads.length) {
      if (!turns && !needHeads) break;
      const page = await rpc.read<Page<Turn>>('thread/turns/list', {
        threadId: thread.id,
        ...headRequest,
        cursor: turns,
        deferImages: true,
      });
      heads = headers(page);
      turns = cursor(page.nextCursor, turns);
      needHeads = false;
      if (!heads.length && turns) throw new HistoryError();
      if (!heads.length) break;
      continue;
    }
    const head = heads[0];
    const checkpoint = JSON.stringify([head.id, items]);
    if (seen.has(checkpoint)) throw new HistoryError();
    seen.add(checkpoint);
    const page = await rpc.read<Page<Entry>>('thread/items/list', {
      threadId: thread.id,
      turnId: head.id,
      sortDirection: 'desc',
      cursor: items,
      limit: itemLimit,
      deferImages: true,
      deferOutput: { commandExecution: true, mcpToolCall: true },
    });
    if (!Array.isArray(page?.data) || page.data.length > itemLimit) throw new HistoryError();
    const next = cursor(page.nextCursor, items);
    if (!page.data.length && next) throw new HistoryError();
    const rows = page.data.map((row) => {
      if (row?.turnId !== head.id || !row.item?.id) throw new HistoryError();
      const { item } = row;
      return {
        ...item,
        startedAtMs: row.startedAtMs ?? item.startedAtMs,
        completedAtMs: row.completedAtMs === undefined ? item.completedAtMs : row.completedAtMs,
        outputDeferred: row.outputDeferred,
      };
    });
    // 只保留会投影到用户消息流的条目，忽略工具内部协议与隐藏内容。
    bytes += Buffer.byteLength(JSON.stringify(rows));
    const visible = rows.filter((row) =>
      [
        'agentMessage',
        'userMessage',
        'imageGeneration',
        'plan',
        'commandExecution',
        'fileChange',
      ].includes(row.type),
    );
    const batch = output.at(-1);
    if (!batch || batch.id !== head.id) output.push({ ...head, items: visible.reverse() });
    else batch.items.unshift(...visible.reverse());
    items = next;
    if (!items) heads.shift();
  }
  if (!current()) throw new HistoryError();
  return {
    turns: output.reverse(),
    next: heads.length || turns ? { token: randomUUID(), heads, turns, items } : undefined,
  };
}
