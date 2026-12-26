/**
 * AGENT-CODE-HOOK | Remote Harness §12.27
 * 仅在商店包变化时使用独立本机连接。不从云端授权列表推断引擎空闲，不读取会话历史。
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { WebSocket, type RawData } from 'ws';
import type { Engine } from './engine';

export type Request = <T>(method: string, params: object) => Promise<T>;

/** 独立控制连接或尚未接入桌面的新连接，同一时刻只有一个内部请求。 */
export function requestOn(ws: WebSocket): Request {
  return <T>(method: string, params: object) =>
    new Promise<T>((resolve, reject) => {
      const id = randomUUID();
      function end() {
        clearTimeout(timer);
        ws.off('message', read);
        ws.off('close', failed);
      }
      function failed() {
        end();
        reject(new Error('Desktop engine handoff unavailable.'));
      }
      function read(data: RawData) {
        try {
          const reply = JSON.parse(data.toString());
          if (reply.method || reply.id !== id) return;
          if (reply.error || !reply.result) return failed();
          end();
          resolve(reply.result);
        } catch {
          failed();
        }
      }
      const timer = setTimeout(failed, 5000);
      ws.on('message', read);
      ws.once('close', failed);
      if (ws.readyState !== WebSocket.OPEN) return failed();
      ws.send(JSON.stringify({ id, method, params }));
    });
}

export async function initialize(ws: WebSocket, params: object) {
  const { codexHome } = await requestOn(ws)<{ codexHome: string }>('initialize', params);
  if (!codexHome || !isAbsolute(codexHome)) throw new Error('Unknown Codex profile.');
  ws.send(JSON.stringify({ method: 'initialized' }));
  return realpathSync.native(codexHome).toLowerCase();
}

type Page = { data: unknown[]; nextCursor?: string | null };
type Diagnostics = { process: { id: number }; gauges: { name: string; value: number }[] };

/** 诊断值是整个进程的计数。原生服务在首次使用前不注册零值计数器。 */
async function idleCounters(call: Request, pid: number, loaded?: number) {
  const result = await call<Diagnostics>('server/diagnostics', {});
  const counts = new Map(result.gauges.map((g) => [g.name, g.value]));
  if (
    result.process.id !== pid ||
    counts.size !== result.gauges.length ||
    counts.get('app.requests.in_flight') !== 1 ||
    (counts.get('app.requests.queued') ?? 0) !== 0
  )
    return false;
  const live = counts.get('core.threads.live') ?? 0;
  if (loaded !== undefined && live !== loaded) return false;
  // 有加载会话但从未进入过轮次（空白草稿）也不能凭空推断可恢复。
  return counts.get('core.turns.active') === 0 || (live === 0 && !counts.has('core.turns.active'));
}

function empty(page: Page) {
  return Array.isArray(page.data) && page.data.length === 0 && page.nextCursor == null;
}

/** 不恢复、订阅或执行这些 ID。列表接口没有 count-only，只在本机看首项是否存在。 */
export async function engineIdle(call: Request, pid: number) {
  if (!(await idleCounters(call, pid))) return false;
  const ids = new Set<string>();
  let cursor: string | null | undefined;
  do {
    const page: Page = await call<Page>('thread/loaded/list', { limit: 100, cursor });
    if (
      !Array.isArray(page.data) ||
      (page.nextCursor != null &&
        (!page.data.length || typeof page.nextCursor !== 'string' || !page.nextCursor))
    )
      return false;
    for (const id of page.data) {
      if (typeof id !== 'string' || !id || ids.has(id)) return false;
      ids.add(id);
    }
    cursor = page.nextCursor;
  } while (cursor);
  for (const threadId of ids) {
    const params = { threadId, limit: 1 };
    if (
      !empty(await call<Page>('thread/queue/list', params)) ||
      !empty(await call<Page>('thread/backgroundTerminals/list', params))
    )
      return false;
  }
  return idleCounters(call, pid, ids.size);
}

/** 用目标进程自身的握手结果核对档案和 PID。异常、协议未知一律放弃本次切换。 */
export async function idleProfile(engine: Engine) {
  const ws = await engine.connection();
  try {
    const home = await initialize(ws, {
      clientInfo: { name: 'agent_chamber_bridge', version: '1' },
      capabilities: { experimentalApi: true },
    });
    return (await engineIdle(requestOn(ws), engine.pid)) ? home : undefined;
  } finally {
    ws.terminate();
  }
}
