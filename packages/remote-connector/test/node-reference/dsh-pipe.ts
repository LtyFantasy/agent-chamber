/**
 * AGENT-CODE-HOOK | Remote Harness §10.4、§12.23
 * One connection per Desktop lifetime. An ambiguous reply is never retried.
 */
import { ipcAddress } from './platform/ipc';
import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import type { NativeSessionTools, RemoteControls } from '@agent-chamber/remote-protocol';

export interface Summary {
  sessionId: string;
  cwd: string;
  directory?: string;
  title?: string;
  updatedAt: number;
  createdAt?: number;
  lastPromptAt?: number;
  parentSessionId?: string;
  formatStatus?: string;
  running?: boolean;
}
export interface Info {
  /** Only sent after native:1 negotiation. Null explicitly clears previously available tools. */
  native?: NativeSessionTools | null;
  /** Last observed native selection sequence. Omitted by read-only hosts. */
  revision?: number;
  models?: RemoteControls['models'];
  model?: string;
  effort?: string;
  approval?: string;
  used?: number;
  limit?: number;
  sandbox?: string;
}
export interface EventView extends Info {
  type: string;
  seq: number;
  time: number;
  turn: number | null;
  step?: number;
  title?: string;
  reason?: string;
  text?: string;
}
interface Attempt {
  turn: number;
  step: number;
  id: string;
  text?: string;
}
export type DshFrame =
  | {
      kind: 'snapshot';
      events: EventView[];
      info: Info;
      more: boolean;
      turn: number | null;
      createdAt?: number;
      origin?: boolean;
      partial?: Attempt;
    }
  | { kind: 'event'; event: EventView }
  | { kind: 'origin'; turn: number; receipt: unknown }
  | { kind: 'info'; info: Info }
  | ({ kind: 'start' } & Attempt)
  | { kind: 'text'; text: string; id: string }
  | { kind: 'interrupted'; id: string }
  | { kind: 'ended' };
export interface LiveState {
  native?: NativeSessionTools | null;
  running: boolean;
  pending: string | null;
  turn: number | null;
  synced: boolean;
}
type Receive = (id: string, stream: string, data: DshFrame) => void;
export class HostRejection extends Error {}

export class DshPipe {
  private readonly socket: Socket;
  private ready = false;
  /** A failed RPC after authentication does not mean that DSH has stopped. */
  get authenticated() {
    return this.ready;
  }
  private pending = '';
  private readonly calls = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(
    readonly host: string,
    key: string,
    receive: Receive,
    lost: () => void,
  ) {
    const address = ipcAddress('dsh', host);
    const socket = (this.socket = createConnection(address));
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      for (const call of this.calls.values()) call.reject(Error('Desktop offline'));
      this.calls.clear();
      lost();
    });
    socket.on('data', (chunk) => {
      try {
        this.pending += chunk;
        if (this.pending.length > 16 * 1024 * 1024) throw Error('Oversize frame');
        let end;
        while ((end = this.pending.indexOf('\n')) >= 0) {
          const frame = JSON.parse(this.pending.slice(0, end));
          this.pending = this.pending.slice(end + 1);
          if (!this.ready) {
            if (frame.ready !== true) throw Error('Desktop not ready');
            this.ready = true;
            socket.setTimeout(0);
          } else if (frame.id) {
            const call = this.calls.get(frame.id);
            if (!call) continue;
            this.calls.delete(frame.id);
            if (frame.reason) call.reject(new HostRejection(frame.reason));
            else call.resolve(frame.result);
          } else receive(frame.session, frame.stream, frame.data);
        }
      } catch {
        socket.destroy();
      }
    });
    socket.write(JSON.stringify({ key }) + '\n');
  }

  call<T>(method: string, args: object = {}): Promise<T> {
    if (this.socket.destroyed) return Promise.reject(Error('Desktop offline'));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(Error('Desktop timeout'));
        this.close();
      }, 15000);
      this.calls.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.socket.write(JSON.stringify({ ...args, method, id }) + '\n');
    });
  }

  close() {
    this.socket.destroy();
  }
}
