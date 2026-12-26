import { unixExecutable } from './platform/unix';
import { HistoryError } from './codex-history';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, delimiter, isAbsolute, join } from 'node:path';
import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import WebSocket from 'ws';
import type { RemoteApproval } from '@agent-chamber/remote-protocol';

/** 探测和订阅是两次握手，实际订阅前必须再核对档案。 */
export type CodexTransport = (
  | { url: string; token: string; managed?: boolean }
  | { proxy: string }
) & {
  expectedHome?: string;
};
export interface NativeRequest {
  id?: number | string;
  method: string;
  params: Record<string, unknown>;
}

/** 只有原生错误响应才可确认调用被拒，超时及断线一律视作结果未知。 */
export class NativeRejection extends Error {}

/** 只读信息按字段探测。可写实验协议限已验收的发布系列，新系列必须单独提供证据。 */
export function nativeFeatures(userAgent = '') {
  const match = /\/0\.(\d+)\.\d+(?:[-+][\w.-]+)?(?:\s|$)/.exec(userAgent);
  const minor = Number(match?.[1]);
  return {
    legacyItemIds: minor === 159,
    controls: minor === 159 || minor === 179,
    // 支持基本 v2 输入、原生图片与只读的 model/list 探测，独立于实验控制。
    media: minor >= 159,
    // 0.179 支持按轮次和条目读取，旧版仍按原生完整结构接入。
    history: minor >= 179,
    native: minor >= 179,
  };
}

const executable = process.platform === 'win32' ? 'codex.exe' : 'codex';
function cliLocations() {
  if (process.platform !== 'win32') {
    // A systemd login often has a different PATH than the pairing terminal.
    // Only use verified install locations. Other installs can pin --proxy.
    const bin = unixExecutable('codex');
    return { path: [], installed: bin ? [dirname(bin)] : [] };
  }
  const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const installed = process.env.LOCALAPPDATA
    ? [join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin')]
    : [];
  return { path, installed };
}

/** 后台只查本机常用安装位和 PATH 首个 CLI，不能为试错依次运行同名的所有程序。 */
export async function proxyCandidates(): Promise<string[]> {
  const { path, installed } = cliLocations();
  const candidates = new Set<string>();
  const local = (name: string) => process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(name);
  for (const group of [installed, path]) {
    for (const dir of group) {
      if (!local(dir)) continue;
      try {
        const file = await realpath(join(dir, executable));
        if (!local(file) || !(await stat(file)).isFile()) continue;
        candidates.add(file);
        break;
      } catch {
        // 允许存在失效的旧版本目录。
      }
    }
  }
  return [...candidates];
}

export function discoverProxy(): string {
  const { path, installed } = cliLocations();
  for (const dir of [...path, ...installed]) {
    const file = join(dir, executable);
    if (existsSync(file)) return file;
  }
  throw new Error('Codex executable not found');
}

export function localServer(address: string, token: string): URL {
  const url = new URL(address);
  if (
    !['ws:', 'wss:'].includes(url.protocol) ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[\x21-\x7e]{1,4096}$/.test(token)
  ) {
    throw new Error('An authenticated local Codex connection is required');
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

function connect(transport: CodexTransport) {
  const options = { handshakeTimeout: 5000, maxPayload: 32 << 20, perMessageDeflate: false };
  if ('url' in transport) {
    return new WebSocket(localServer(transport.url, transport.token), {
      ...options,
      headers: { Authorization: 'Bearer ' + transport.token },
    });
  }
  if (!isAbsolute(transport.proxy)) throw new Error('Expected absolute Codex path');
  // proxy 是原生 WebSocket 字节流。只管理本次启动的代理，不管理共享 App Server 生命周期。
  const child = spawn(realpathSync.native(transport.proxy), ['app-server', 'proxy'], {
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(CHAMBER_|CODEX_APP_SERVER_WS_|CODEX_THREAD_ID$)/i.test(key),
      ),
    ),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const socket = new WebSocket('ws://localhost/', {
    ...options,
    createConnection: () => pipe as Socket,
  });
  const fail = () => socket.terminate();
  child.on('error', fail);
  pipe.on('error', fail);
  child.stdin.on('error', fail);
  socket.once('close', () => {
    pipe.destroy();
    if (child.exitCode === null) child.kill();
  });
  return socket;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 双向 JSON RPC。请求 ID 在两个方向可能相等，优先判别 method。 */
export class CodexRpc {
  private readonly socket: WebSocket;
  legacyItemIds = false;
  sessionMedia = false;
  sessionControls = false;
  paginated = false;
  sessionNative = false;
  private nextId = 0;
  private pending = new Map<number, Pending>();

  constructor(
    transport: CodexTransport,
    private readonly onEvent: (event: NativeRequest) => void,
    onDisconnect: () => void,
  ) {
    this.socket = connect(transport);
    this.socket.on('message', (data) => {
      try {
        const message = JSON.parse(data.toString());
        if (typeof message.method === 'string') {
          this.onEvent(message);
          return;
        }
        const waiting = this.pending.get(message.id);
        if (!waiting) return;
        this.pending.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new NativeRejection());
        else waiting.resolve(message.result);
      } catch {
        this.close();
      }
    });
    this.socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
        for (const call of this.pending.values()) {
          clearTimeout(call.timer);
          call.reject(new HistoryError('history_too_large'));
        }
        this.pending.clear();
      }
      this.close();
    });
    this.socket.once('close', () => {
      for (const call of this.pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error('Codex disconnected'));
      }
      this.pending.clear();
      onDisconnect();
    });
  }

  async initialize(): Promise<string> {
    await once(this.socket, 'open');
    const result = await this.call<{ codexHome: string; userAgent?: string }>('initialize', {
      clientInfo: { name: 'agent_chamber_connector', version: '1' },
      // 0.159.2 和 0.179 仅向主动订阅实验协议的连接发送 thread/settings/updated。
      capabilities: { experimentalApi: true },
    });
    if (!result || typeof result.codexHome !== 'string' || !isAbsolute(result.codexHome)) {
      throw new Error('Codex profile not identified');
    }
    const features = nativeFeatures(result.userAgent);
    this.legacyItemIds = features.legacyItemIds;
    this.sessionControls = features.controls;
    this.sessionMedia = features.media;
    this.paginated = features.history;
    this.sessionNative = features.native;
    this.send({ method: 'initialized' });
    return realpathSync.native(result.codexHome);
  }

  private send(value: unknown): void {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error('Codex unavailable');
    this.socket.send(JSON.stringify(value));
  }

  /** 历史读取没有写副作用。迟到的结果按请求号丢弃，不为补页中断实时订阅。 */
  read<T>(
    method:
      | 'thread/goal/get'
      | 'thread/turns/list'
      | 'thread/items/list'
      | 'thread/images/read'
      | 'thread/items/read',
    params: object,
  ): Promise<T> {
    return this.request<T>(method, params, true);
  }

  call<T>(method: string, params: object): Promise<T> {
    return this.request<T>(method, params, false);
  }

  private request<T>(method: string, params: object, history: boolean): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.send({ id, method, params });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(history ? new HistoryError() : new Error('Codex timed out'));
        if (!history) this.close();
      }, 15000);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
    });
  }

  decide(id: string | number, decision: RemoteApproval['decisions'][number]): void {
    this.send({ id, result: { decision } });
  }

  close(): void {
    this.socket.terminate();
  }
}
