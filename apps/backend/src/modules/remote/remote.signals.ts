/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 私有 SSE 与单进程设备连接表。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4、§12.18、§12.31、§12.37、§12.41
 * [关键不变量] SSE 只发刷新提示，过期、失权或背压时停止订阅，命令不能跨租约排队。
 *   新建权限仅由当前连接和原有工作区授权共同决定，列表与派发使用同一投影。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { Injectable, OnModuleDestroy, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Response } from 'express';
import { WebSocket } from 'ws';
import {
  creationModes,
  type ConnectorChannel,
  type DeviceCommand,
  type ServerFrame,
  type RemoteObservation,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { RemoteStore, type Lease } from './remote.store';
import { ConnectorReleases } from './connector-releases';

// Proof is connection-local. Disconnect, replacement and process restart discard it.
export type Channel = Lease & {
  socket: WebSocket;
  /** Present only when the current socket opted into RH-32. */
  updateChannel?: ConnectorChannel;
  observations?: RemoteObservation[];
  collaboration?: boolean;
  idleWake?: boolean;
  /** Native session controls are private to this connection, never inferred from a saved snapshot. */
  sessionTools?: boolean;
  creation?: boolean;
  /** The catalog may contain Claude workspaces learned by a newer device on a prior lease. */
  claude?: boolean;
};
const REVOKED = 'revoked' as const;
type Hint = {
  type: 'refresh' | 'revoked';
  endpointId?: string;
  sessionId?: string;
  commandId?: string;
  scopeChanged?: boolean;
};
type Subscription = { write: (chunk: string) => void; end: () => void };

/** A slow peer must reconnect and reconcile rather than exhaust the process. */
export function writeFrame(socket: WebSocket, frame: ServerFrame): boolean {
  if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 512 * 1024) {
    socket.terminate();
    return false;
  }
  socket.send(JSON.stringify(frame));
  return true;
}

@Injectable()
export class RemoteSignals implements OnModuleInit, OnModuleDestroy {
  private readonly channels = new Map<string, Channel>();
  private readonly streams = new Map<string, Set<Subscription>>();
  private readonly releases = new ConnectorReleases((platform, version) => {
    for (const channel of this.channels.values()) {
      if (channel.updateChannel !== platform) continue;
      if (version) this.notifyRelease(channel, version);
      this.refresh(channel.ownerId, { endpointId: channel.endpointId });
    }
  });

  constructor(
    private readonly store: RemoteStore,
    private readonly jwt: JwtService,
  ) {}

  onModuleInit(): void {
    this.releases.start();
  }

  latestRelease(channel: ConnectorChannel): string | undefined {
    return this.releases.latest(channel);
  }

  /** Only the current authenticated connection may receive the hint. A slow peer reconciles on reconnect. */
  private notifyRelease(channel: Channel, version: string): void {
    if (!this.online(channel.endpointId, channel.leaseId)) return;
    try {
      writeFrame(channel.socket, { type: 'connectorRelease', version });
    } catch {
      channel.socket.terminate();
    }
  }

  /** The database issues a new fencing token for every hello, including reconnects. */
  register(channel: Channel): void {
    const old = this.channels.get(channel.endpointId);
    this.channels.set(channel.endpointId, channel);
    old?.socket.close(4409, 'Replaced');
    const latest = channel.updateChannel && this.latestRelease(channel.updateChannel);
    if (latest) this.notifyRelease(channel, latest);
    this.refresh(channel.ownerId, { endpointId: channel.endpointId });
  }

  disconnect(channel: Channel): void {
    if (this.channels.get(channel.endpointId) !== channel) return;
    this.channels.delete(channel.endpointId);
    this.refresh(channel.ownerId, { endpointId: channel.endpointId });
  }

  online(id: string, leaseId: string | null): boolean {
    const current = this.channels.get(id);
    return !!current && current.leaseId === leaseId && current.socket.readyState === WebSocket.OPEN;
  }

  /** §12.14 Only the current live lease can attest the projected native state. */
  supportsCollaboration(id: string, leaseId: string): boolean {
    return this.online(id, leaseId) && this.channels.get(id)?.collaboration === true;
  }

  /** A reconnect or downgrade must discard the previous Connector's opt-in. */
  supportsIdleWake(id: string, leaseId: string): boolean {
    return this.online(id, leaseId) && this.channels.get(id)?.idleWake === true;
  }

  supportsSessionTools(id: string, leaseId: string): boolean {
    return this.online(id, leaseId) && this.channels.get(id)?.sessionTools === true;
  }

  /** §12.4 协商只补充可选择的权限，不能扩大配对时批准的工作区和新建范围。 */
  projectWorkspace(
    id: string,
    leaseId: string | null,
    workspace: RemoteWorkspace,
  ): RemoteWorkspace {
    const channel = this.online(id, leaseId) ? this.channels.get(id) : undefined;
    if (workspace.harness === 'claude-code' && (!channel?.claude || !channel.creation))
      return { ...workspace, create: false };
    if (!workspace.create || !channel?.creation) return workspace;
    const createAccessModes = creationModes(workspace.harness);
    return createAccessModes.length ? { ...workspace, createAccessModes } : workspace;
  }

  confirmedAt(
    id: string,
    leaseId: string,
    projection: Omit<RemoteObservation, 'observedAt'>,
  ): string | null {
    const observedAt = this.observedAt(id, leaseId, projection);
    if (!observedAt) return null;
    const age = Date.now() - Date.parse(observedAt);
    return age >= 0 && age <= 30000 ? observedAt : null;
  }

  /** For freshness display only. A stale sample never authorizes a command. */
  observedAt(
    id: string,
    leaseId: string,
    projection: Omit<RemoteObservation, 'observedAt'>,
  ): string | null {
    if (!this.online(id, leaseId)) return null;
    const observation = this.channels
      .get(id)
      ?.observations?.find(
        (o) =>
          o.installationId === projection.installationId &&
          o.nativeId === projection.nativeId &&
          o.workspaceId === projection.workspaceId &&
          o.runtimeId === projection.runtimeId &&
          o.turnId === projection.turnId &&
          o.phase === projection.phase,
      );
    return observation?.observedAt ?? null;
  }

  /** Caller holds the authorized endpoint lock. Only ever deliver to the original connection. */
  dispatch(id: string, leaseId: string, command: DeviceCommand): boolean {
    const current = this.channels.get(id);
    return (
      !!current &&
      current.leaseId === leaseId &&
      writeFrame(current.socket, { type: 'command', command })
    );
  }

  /** Fence only the replaced lease. A concurrent fresh connection already has the new scope. */
  scopeChanged(ownerId: string, endpointId: string, leaseId: string | null): void {
    const channel = this.channels.get(endpointId);
    if (channel && channel.leaseId === leaseId && channel.ownerId === ownerId) {
      this.channels.delete(endpointId);
      channel.socket.close(4409, 'Scope changed');
    }
    this.refresh(ownerId, { endpointId, scopeChanged: true });
  }

  revoke(ownerId: string, endpointId?: string): void {
    for (const [id, channel] of this.channels) {
      if (channel.ownerId !== ownerId || (endpointId && id !== endpointId)) continue;
      this.channels.delete(id);
      writeFrame(channel.socket, { type: REVOKED });
      channel.socket.close(4401, 'Revoked');
    }
    this.emit(ownerId, { type: REVOKED, endpointId });
  }

  refresh(ownerId: string, target: Omit<Hint, 'type'> = {}): void {
    this.emit(ownerId, { type: 'refresh', ...target });
  }

  private emit(ownerId: string, hint: Hint): void {
    for (const stream of this.streams.get(ownerId) ?? []) {
      stream.write(`data: ${JSON.stringify(hint)}\n\n`);
      if (hint.type === REVOKED) stream.end();
    }
  }

  /** The global guard already verified this JWT. Re-check the account throughout a long stream. */
  subscribe(ownerId: string, authorization: string, res: Response): void {
    // Authentication may have outlived the socket and missed its close event.
    const closed = () => res.destroyed || res.closed || res.writableEnded || res.socket?.destroyed;
    if (closed() || res.headersSent) return;
    const claims = this.jwt.decode<{ sub: string; exp: number }>(authorization.split(/\s+/)[1]);
    if (
      !claims ||
      claims.sub !== ownerId ||
      !Number.isFinite(claims.exp) ||
      claims.exp * 1000 <= Date.now()
    ) {
      throw new UnauthorizedException('Expired remote subscription');
    }
    const streams = this.streams.get(ownerId) ?? new Set<Subscription>();
    // Removing the subscription also invalidates any pending account check, even before close.
    const cleanup = () => {
      if (!streams.delete(stream)) return false;
      clearTimeout(expiry);
      clearInterval(heartbeat);
      if (!streams.size) this.streams.delete(ownerId);
      return true;
    };
    const abort = () => {
      if (cleanup() && !closed()) res.destroy();
    };
    const stream: Subscription = {
      write: (chunk) => {
        if (!streams.has(stream)) return;
        try {
          if (closed() || !res.write(chunk)) stream.end();
        } catch {
          abort();
        }
      },
      end: () => {
        if (cleanup() && !closed()) res.end();
      },
    };
    const expiry = setTimeout(stream.end, Math.min(claims.exp * 1000 - Date.now(), 2_147_483_647));
    let checking = false;
    const heartbeat = setInterval(async () => {
      if (closed()) return stream.end();
      if (checking) return;
      checking = true;
      try {
        const active = await this.store.transaction((tx) =>
          tx.rows(
            `SELECT id FROM actors WHERE id=$1
          AND type='human' AND status='active' AND deleted_at IS NULL`,
            [ownerId],
          ),
        );
        if (active.length) stream.write(': heartbeat\n\n');
        else stream.end();
      } catch {
        stream.end();
      } finally {
        checking = false;
      }
    }, 15_000);
    this.streams.set(ownerId, streams);
    streams.add(stream);
    res.once('close', cleanup);
    res.once('finish', cleanup);
    res.once('error', abort);
    try {
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      stream.write('data: {"type":"refresh"}\n\n');
    } catch (error) {
      if (res.headersSent || closed()) return abort();
      cleanup();
      throw error;
    }
  }

  onModuleDestroy(): void {
    this.releases.stop();
    for (const channel of this.channels.values()) channel.socket.terminate();
    for (const streams of this.streams.values()) for (const stream of streams) stream.end();
  }
}
