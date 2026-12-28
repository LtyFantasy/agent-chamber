/**
 * AGENT-CODE-HOOK | Remote Harness §3.6、§4.2、§10.4、§12.16
 * KAP 1.0 同机服务。显式接续仅在能确认同产品服务缺席时才允许唤起，见 §12.29。
 * 原生 token 不经过 Chamber、不进设备日志，HTTP 和 WS 都不跟随重定向。
 */
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import { MAX_ATTACHMENT_BYTES } from '@agent-chamber/remote-protocol';
import { directory } from './pairing';

export type KapRecord = Record<string, unknown>;
export function record(value: unknown): KapRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid KAP object');
  return value as KapRecord;
}
export function rows(value: unknown) {
  if (!Array.isArray(value)) throw new Error('Invalid KAP list');
  return value.map(record);
}

/** A business conflict can arrive with HTTP 200. Never infer acceptance from HTTP status. */
export class KapRejection extends Error {
  constructor(readonly code: number) {
    super('KAP request rejected');
  }
}

const MAX_PAYLOAD = 16 * 1024 * 1024;
const instanceName = /^[A-Za-z0-9_-]{1,128}\.json$/;

/** Opaque, local-only KAP identifiers. Never accept paths, URL escapes or dot segments. */
export function isKapFileId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(value);
}

/** Bound actual decoded bytes even for compressed and chunked responses. */
async function readBytes(response: Awaited<ReturnType<typeof fetch>>, limit: number) {
  if (!response.body) throw new Error('Missing KAP response');
  const stream = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  for (;;) {
    const part = await stream.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > limit) {
      await stream.cancel();
      throw new Error('KAP response too large');
    }
    chunks.push(Buffer.from(part.value));
  }
  return Buffer.concat(chunks, length);
}

async function envelope(response: Awaited<ReturnType<typeof fetch>>, limit: number) {
  const result = record(JSON.parse((await readBytes(response, limit)).toString('utf8')));
  if (typeof result.code === 'number' && result.code > 0 && response.status < 500)
    throw new KapRejection(result.code);
  if (!response.ok || result.code !== 0) throw new Error('Invalid KAP envelope');
  return record(result.data);
}

type Instance = {
  origin: string;
  serverId: string;
  version: string;
  product: string;
  pid: number;
  home: string;
};

/** 仅此错误允许显式接续启动服务。冲突、旧版、鉴权失败和半写注册表均不能触发。 */
export class KapAbsent extends Error {}

async function registry(home: string, product: string): Promise<Instance> {
  if (resolve(await realpath(home)) !== resolve(home)) throw new Error('Kimi profile moved');
  const dir = join(home, 'server', 'instances');
  const candidates: Instance[] = [];
  let names: string[];
  try {
    directory(dir);
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new KapAbsent('No Kimi registry');
    throw error;
  }
  let occupied = 0;
  for (const name of names) {
    if (!instanceName.test(name)) continue;
    try {
      const file = join(dir, name);
      const st = await lstat(file);
      if (!st.isFile() || st.nlink !== 1 || st.size > 65536)
        throw new Error('Invalid Kimi registry');
      const info = record(JSON.parse(await readFile(file, 'utf8')));
      const { port, pid, host, server_id, host_version } = info;
      if (typeof info.product !== 'string') throw new Error('Unknown Kimi registration');
      if (info.product !== product) continue;
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)
        throw new Error('Invalid Kimi PID');
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
        throw error;
      }
      occupied++;
      if (
        typeof server_id !== 'string' ||
        name !== server_id + '.json' ||
        typeof port !== 'number' ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        typeof host_version !== 'string' ||
        (!/^2\.10\.\d+$/.test(host_version) &&
          !(product === 'kimi-code-desktop' && /^2\.11\.[01]$/.test(host_version)))
      )
        continue;
      const loopback =
        host === '127.0.0.1' || host === '0.0.0.0' || host === 'localhost'
          ? '127.0.0.1'
          : host === '::' || host === '::1'
            ? '[::1]'
            : undefined;
      if (!loopback) continue;
      candidates.push({
        home,
        product,
        version: host_version,
        pid,
        serverId: server_id,
        origin: 'http://' + loopback + ':' + port,
      });
    } catch {
      occupied++;
    }
  }
  if (!occupied) throw new KapAbsent('Kimi host absent');
  if (occupied !== 1 || candidates.length !== 1) throw new Error('No unique Kimi host');
  return candidates[0];
}

export class KapHost {
  private readonly abort = new AbortController();
  private files = false;
  get supportsFiles() {
    return this.files && !this.abort.signal.aborted;
  }
  private constructor(
    private readonly instance: Instance,
    private readonly token: string,
  ) {}
  static async connect(home: string, harness: string) {
    const product =
      harness === 'kimi-desktop'
        ? 'kimi-code-desktop'
        : harness === 'kimi-web'
          ? 'kimi-code-cli'
          : '';
    if (!product) throw new Error('Unknown Kimi harness');
    const info = await registry(home, product);
    const token = (await readFile(join(home, 'server.token'), 'utf8')).trim();
    if (!token || token.length > 4096 || /\s/.test(token))
      throw new Error('Invalid local Kimi authorization');
    const host = new KapHost(info, token);
    try {
      await host.verify();
      return host;
    } catch (error) {
      host.close();
      throw error;
    }
  }

  async verify() {
    const info = this.instance;
    const found = await registry(info.home, info.product);
    if (found.serverId !== info.serverId || found.pid !== info.pid || found.origin !== info.origin)
      throw new Error('Kimi host changed');
    const meta = await this.api('meta');
    if (
      meta.server_id !== info.serverId ||
      meta.product !== info.product ||
      meta.server_version !== info.version ||
      meta.kimi_agent_protocol_version !== '1.0.0' ||
      meta.dangerous_bypass_auth !== false ||
      record(meta.capabilities).websocket !== true ||
      typeof meta.home_dir !== 'string' ||
      resolve(meta.home_dir) !== resolve(info.home)
    )
      throw new Error('Unverified Kimi host');
    this.files = record(meta.capabilities).file_upload === true;
  }

  /** Bound decoded bytes as well as time. A malformed response is an uncertain write, not a retry. */
  async api(route: string, body?: unknown) {
    const response = await fetch(this.instance.origin + '/api/v1/' + route, {
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(5000)]),
      redirect: 'error',
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return envelope(response, MAX_PAYLOAD);
  }

  /** The upload receipt is staging metadata only. It never implies delivery of a prompt. */
  async uploadFile(name: string, mime: string, bytes: Buffer, signal: AbortSignal) {
    if (!this.supportsFiles || !bytes.length || bytes.length > MAX_ATTACHMENT_BYTES)
      throw new Error('KAP upload unavailable');
    const body = new FormData();
    body.set('file', new Blob([new Uint8Array(bytes)], { type: mime }), name);
    const response = await fetch(this.instance.origin + '/api/v1/files', {
      signal: AbortSignal.any([this.abort.signal, signal, AbortSignal.timeout(20000)]),
      redirect: 'error',
      method: 'POST',
      headers: { Authorization: 'Bearer ' + this.token },
      body,
    });
    const data = await envelope(response, 64 * 1024);
    if (
      !isKapFileId(data.id) ||
      data.size !== bytes.length ||
      typeof data.name !== 'string' ||
      !data.name ||
      typeof data.media_type !== 'string' ||
      !/^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(data.media_type) ||
      data.media_type.length > 128
    )
      throw new Error('Invalid KAP upload receipt');
    return { id: data.id, size: data.size, media_type: data.media_type };
  }

  /** Even when a file also exists in /files, only this thread's native media route is eligible. */
  async downloadFile(sessionId: string, fileId: string, signal: AbortSignal) {
    if (
      !this.supportsFiles ||
      !/^session_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sessionId) ||
      !isKapFileId(fileId)
    )
      throw new Error('Invalid KAP media target');
    const response = await fetch(
      this.instance.origin + '/api/v1/sessions/' + sessionId + '/media/' + fileId,
      {
        signal: AbortSignal.any([this.abort.signal, signal, AbortSignal.timeout(20000)]),
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + this.token },
      },
    );
    if (
      response.status !== 200 ||
      Number(response.headers.get('content-length')) > MAX_ATTACHMENT_BYTES
    ) {
      await response.body?.cancel();
      throw new Error('KAP media unavailable');
    }
    return readBytes(response, MAX_ATTACHMENT_BYTES);
  }

  subscribe() {
    return new WebSocket(this.instance.origin.replace(/^http:/, 'ws:') + '/api/v1/ws', {
      headers: { Authorization: 'Bearer ' + this.token },
      followRedirects: false,
      handshakeTimeout: 5000,
      maxPayload: MAX_PAYLOAD,
      perMessageDeflate: false,
    });
  }
  close() {
    this.abort.abort();
  }
}
