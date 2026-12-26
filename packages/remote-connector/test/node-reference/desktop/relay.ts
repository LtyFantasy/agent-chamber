/**
 * AGENT-CODE-HOOK | Remote Harness §12.24、§12.27
 * 正常流量原样转发。只保留握手参数、请求编号、原生资源和已订阅线程 ID，不记录正文或重放业务操作。
 */
import { WebSocket, type RawData } from 'ws';
import type { Engine } from './engine';
import { initialize, requestOn } from './readiness';

type Id = string | number;
type Pending = { method: string; threadId?: string; handle?: string };

/** 双向 RPC 可使用同一 ID。桌面审批、工具请求与来自客户端的命令分别对账。 */
export class Activity {
  private readonly requests = new Map<Id, Pending>();
  private readonly prompts = new Set<Id>();
  private readonly processes = new Set<string>();
  private readonly active = new Set<string>();
  private readonly realtime = new Set<string>();
  private readonly unsaved = new Set<string>();
  private readonly ephemeral = new Set<string>();
  readonly subscriptions = new Set<string>();
  hello?: object;
  private unknown = false;

  get idle() {
    return (
      !!this.hello &&
      !this.unknown &&
      !this.requests.size &&
      !this.prompts.size &&
      !this.processes.size &&
      !this.active.size &&
      !this.realtime.size &&
      !this.unsaved.size &&
      !this.ephemeral.size
    );
  }

  observe(fromClient: boolean, data: RawData) {
    try {
      const { method, params, id, result, error } = JSON.parse(data.toString());
      if (method && fromClient) {
        if (method === 'initialize' && params?.clientInfo)
          this.hello = { clientInfo: params.clientInfo, capabilities: params.capabilities };
        if (id != null) {
          if (this.requests.has(id)) this.unknown = true;
          const handle = method === 'process/spawn' ? params?.processHandle : undefined;
          if (handle) this.processes.add(handle);
          this.requests.set(id, { method, threadId: params?.threadId, handle });
        }
      } else if (method) {
        if (id != null) this.prompts.add(id);
        const key = params?.threadId;
        if (method === 'serverRequest/resolved') this.prompts.delete(params.requestId);
        if (method === 'process/exited') this.processes.delete(params.processHandle);
        if (method === 'thread/realtime/started') this.realtime.add(key);
        if (method === 'thread/realtime/closed') this.realtime.delete(key);
        if (method === 'thread/status/changed') {
          if (params.status.type === 'idle') {
            if (this.active.delete(key)) this.unsaved.delete(key);
          } else if (params.status.type === 'active') this.active.add(key);
        }
        if (method === 'turn/completed') this.unsaved.delete(key);
        if (method === 'thread/closed' || method === 'thread/archived') this.detach(key);
      } else if (fromClient) this.prompts.delete(id);
      else {
        const req = this.requests.get(id);
        this.requests.delete(id);
        if (!req) return;
        if (error) {
          if (req.handle) this.processes.delete(req.handle);
          if (req.method === 'initialize') this.unknown = true;
          return;
        }
        if (req.method === 'thread/unsubscribe' && req.threadId) this.detach(req.threadId);
        if (['thread/start', 'thread/resume', 'thread/fork'].includes(req.method)) {
          const thread = result?.thread;
          if (typeof thread?.id !== 'string') this.unknown = true;
          else {
            this.subscriptions.add(thread.id);
            // 未落盘的空白线程及临时线程没有可恢复的写入目标。
            if (thread.ephemeral) this.ephemeral.add(thread.id);
            else if (req.method === 'thread/start' || !thread.path) this.unsaved.add(thread.id);
          }
        }
      }
    } catch {
      // 遇到未知格式仍可原样通信；在该连接结束以前不能自作主张切换。
      this.unknown = true;
    }
  }

  private detach(id: string) {
    this.subscriptions.delete(id);
    this.active.delete(id);
    this.realtime.delete(id);
    this.unsaved.delete(id);
    this.ephemeral.delete(id);
  }
}

function forward(to: WebSocket, from: WebSocket, data: RawData, binary: boolean) {
  if (to.readyState !== WebSocket.OPEN) return from.terminate();
  // 大附件遇到慢端时使用原生 TCP 背压。不能把待发送的对话堆在桥进程里。
  if (to.bufferedAmount > 1024 * 1024) {
    from.pause();
    to.send(data, { binary }, () => from.resume());
  } else to.send(data, { binary });
}

export class Relay {
  private readonly activity = new Activity();
  private switching = false;
  private readonly downstream = (data: RawData, binary: boolean) => {
    this.changed();
    this.activity.observe(false, data);
    forward(this.client, this.upstream, data, binary);
  };
  private readonly lost = () => this.client.terminate();

  constructor(
    private readonly client: WebSocket,
    private upstream: WebSocket,
    readonly desktop: boolean,
    private readonly changed: () => void,
  ) {
    client.on('error', () => client.terminate());
    client.once('close', () => this.upstream.terminate());
    client.on('message', (data, binary) => {
      this.changed();
      this.activity.observe(true, data);
      forward(this.upstream, this.client, data, binary);
    });
    this.attach();
  }

  private attach() {
    this.upstream.once('close', this.lost);
    this.upstream.on('message', this.downstream);
  }

  get idle() {
    return (
      this.activity.idle &&
      !this.switching &&
      [this.client, this.upstream].every(
        (ws) => ws.readyState === WebSocket.OPEN && !ws.bufferedAmount && !ws.isPaused,
      )
    );
  }

  /** 新连接只预热 initialize。旧代仍可正常处理请求，直到最终复核通过。 */
  async prepare(engine: Engine, home: string) {
    const staged = await engine.connection();
    try {
      if (!this.activity.hello || (await initialize(staged, this.activity.hello)) !== home)
        throw new Error('Unexpected desktop profile.');
      return staged;
    } catch (error) {
      staged.terminate();
      throw error;
    }
  }

  /** 提交点同步暂停收包，保留桌面前端。worker 必须重建适配器与运行代，不能继承旧回执。 */
  freeze() {
    this.switching = true;
    this.client.pause();
    this.upstream.off('close', this.lost);
    this.upstream.off('message', this.downstream);
    this.upstream.terminate();
    if (!this.desktop) this.client.terminate();
  }

  /** 必须等旧写入者退出。只重新订阅此连接自己打开过的线程，不带路径、权限或模型覆盖。 */
  async resume(staged: WebSocket) {
    this.upstream = staged;
    try {
      const call = requestOn(staged);
      for (const threadId of this.activity.subscriptions) {
        if (this.client.readyState !== WebSocket.OPEN) throw new Error('Client disconnected.');
        const result = await call<{ thread: { id: string } }>('thread/resume', {
          threadId,
          excludeTurns: true,
        });
        if (result.thread.id !== threadId) throw new Error('Wrong desktop thread.');
      }
      if (staged.readyState !== WebSocket.OPEN || this.client.readyState !== WebSocket.OPEN)
        throw new Error('Desktop disconnected during handoff.');
      this.attach();
      this.switching = false;
      this.client.resume();
    } catch (error) {
      staged.terminate();
      this.client.terminate();
      throw error;
    }
  }
}
