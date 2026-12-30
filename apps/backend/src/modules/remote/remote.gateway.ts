/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 设备独立 WS 握手、帧校验与有界顺序接收。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4、§12.9、§12.18、§12.29、§12.31、§12.34、§12.37、§12.38、§12.41、§12.43、§12.45、§12.46、§12.47、§12.48
 * [关键不变量] 先验证设备再处理 hello；只在数据库提交后 ACK，未知回执不触发命令重放。
 *   新建权限选择随当前连接协商，不改写配对快照或旧设备的 hello 和 ready。
 *   §12.31 原生改名、Goal 和子 Agent 只随当前连接显式协商。
 *   RH-64 新建不随历史或发送自动启用。每次心跳替换当前租约的项目列表。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { WebSocketGateway, type OnGatewayConnection } from '@nestjs/websockets';
import {
  connectorChannelSchema,
  deviceFrameSchema,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type DeviceFrame,
} from '@agent-chamber/remote-protocol';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import { secureTransport, validText } from './remote.controller';
import { RemoteAccessService } from './remote-access.service';
import { RemoteCommandsService } from './remote-commands.service';
import { RemoteDeliveryService } from './remote-delivery.service';
import { RemoteSessionsService } from './remote-sessions.service';
import { RemoteSignals, writeFrame, type Channel } from './remote.signals';
import { RemoteStore } from './remote.store';
import { deviceProof } from './remote-identity';

export function decodeFrame(bytes: Buffer): DeviceFrame | null {
  if (bytes.length > MAX_FRAME_BYTES) return null;
  try {
    const frame = deviceFrameSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    if (!frame.success || !validText(frame.data)) return null;
    const rows =
      frame.data.type === 'hello'
        ? frame.data.workspaces
        : frame.data.type === 'ping'
          ? frame.data.antigravityProjects
          : undefined;
    if (rows) {
      const scopes = rows.map((w) => JSON.stringify([w.installationId, w.workspaceId]));
      if (scopes.length !== new Set(scopes).size) return null;
    }
    return frame.data;
  } catch {
    return null;
  }
}

@WebSocketGateway({ path: '/ws/remote', maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false })
@Injectable()
export class RemoteGateway implements OnGatewayConnection {
  constructor(
    private readonly access: RemoteAccessService,
    private readonly signals: RemoteSignals,
    private readonly store: RemoteStore,
    private readonly sessions: RemoteSessionsService,
    private readonly commands: RemoteCommandsService,
    private readonly deliveries: RemoteDeliveryService,
  ) {}

  handleConnection(socket: WebSocket, req: IncomingMessage): void {
    const token = /^Bearer (rh1_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (
      !token ||
      !secureTransport(req) ||
      req.headers.origin ||
      req.headers['x-api-key'] ||
      req.url !== '/ws/remote'
    ) {
      socket.close(4401, 'Device credential required');
      return;
    }

    let channel: Channel | undefined;
    let ready = false;
    // Older devices strictly decode ready. Only acknowledge the opt-in header.
    const presenceEnabled = req.headers['x-chamber-presence'] === '1';
    const collaboration = presenceEnabled && req.headers['x-chamber-collaboration'] === '1';
    const directory = req.headers['x-chamber-directory'] === '1';
    const sessionTools = req.headers['x-chamber-session-tools'] === '1';
    const reasoningRanges = req.headers['x-chamber-reasoning-ranges'] === '1';
    const discoveryEnabled = req.headers['x-chamber-discovery'] === '1';
    // Both sides must support skip on downgrade, even for fixed project grants.
    const offline = discoveryEnabled && req.headers['x-chamber-offline'] === '1';
    const antigravity = offline && req.headers['x-chamber-antigravity'] === '1';
    const antigravityInput = antigravity && req.headers['x-chamber-antigravity-input'] === '1';
    const antigravityMedia = antigravityInput && req.headers['x-chamber-antigravity-media'] === '1';
    const dsh = req.headers['x-chamber-dsh'] === '1';
    const claude = req.headers['x-chamber-claude'] === '1';
    const creation = req.headers['x-chamber-creation'] === '1';
    const antigravityCreation =
      antigravityInput && creation && req.headers['x-chamber-antigravity-creation'] === '1';
    const updateChannel = connectorChannelSchema.safeParse(
      req.headers['x-chamber-connector-update'],
    ).data;
    let pending = 0;
    let pendingBytes = 0;
    let timer = setTimeout(() => socket.close(4408, 'Hello timeout'), 10_000);
    socket.once('close', () => {
      clearTimeout(timer);
      if (channel) this.signals.disconnect(channel);
    });
    // Install the listener synchronously. A Connector may send hello immediately after HTTP 101.
    let chain = this.access
      .authenticate(token)
      .then((lease) => {
        channel = {
          ...lease,
          socket,
          deviceStatus: req.headers['x-chamber-device-status'] === '1',
          collaboration,
          // Only server-to-device commands change. Older clients receive the original frame.
          idleWake: collaboration && req.headers['x-chamber-idle-wake'] === '1',
          creation,
          antigravity,
          antigravityInput,
          antigravityNativeInput:
            antigravityInput && req.headers['x-chamber-antigravity-native-input'] === '1',
          antigravityMedia,
          antigravityProjects: antigravityCreation ? new Map() : undefined,
          claude,
          sessionTools,
          updateChannel,
        };
      })
      .catch((err: unknown) => {
        if (err instanceof UnauthorizedException) socket.close(4401, 'Invalid device credential');
        else socket.close(1011, 'Device authentication unavailable');
      });
    socket.on('message', (data, binary) => {
      if (binary || !Buffer.isBuffer(data)) return socket.close(4400, 'Text frames required');
      pending++;
      pendingBytes += data.length;
      if (pending > 128 || pendingBytes > 4 * MAX_FRAME_BYTES)
        return socket.close(4413, 'Backpressure');
      chain = chain
        .then(async () => {
          if (!channel || socket.readyState !== WebSocket.OPEN) return;
          const frame = decodeFrame(data);
          if (!frame || ready === (frame.type === 'hello'))
            return socket.close(4400, 'Invalid device frame');
          if (!directory && frame.type === 'update' && frame.update.session.directory)
            return socket.close(4400, 'Directory not negotiated');
          if (!sessionTools && frame.type === 'update' && frame.update.session.capabilities.native)
            return socket.close(4400, 'Native session tools not negotiated');
          if (
            !reasoningRanges &&
            frame.type === 'update' &&
            frame.update.messages.some((m) => m.reasoningRanges)
          )
            return socket.close(4400, 'Reasoning ranges not negotiated');
          if (
            !offline &&
            ((frame.type === 'update' && frame.update.session.capabilities.offline) ||
              (frame.type === 'receipt' && frame.receipt.resumedRuntimeId))
          )
            return socket.close(4400, 'Offline history not negotiated');
          if (
            !claude &&
            (('workspaces' in frame && frame.workspaces.some((w) => w.harness === 'claude-code')) ||
              (frame.type === 'update' && frame.update.session.capabilities.claude))
          )
            return socket.close(4400, 'Claude Code not negotiated');
          if (
            !antigravity &&
            'workspaces' in frame &&
            frame.workspaces.some((w) => w.harness === 'antigravity')
          )
            return socket.close(4400, 'Antigravity not negotiated');
          if (frame.type === 'hello') {
            const discovery = await this.access.hello(
              channel,
              token,
              frame.workspaces,
              discoveryEnabled,
              deviceProof(req.headers),
            );
            // Older v1 devices reject unknown exclusions. Filter only the wire projection.
            if (discovery) {
              discovery.excludedHarnesses = discovery.excludedHarnesses.filter(
                (h) =>
                  (dsh || h !== 'deepseek-harness') &&
                  (claude || h !== 'claude-code') &&
                  (antigravity || h !== 'antigravity'),
              );
            }
            if (
              !writeFrame(socket, {
                type: 'ready',
                version: PROTOCOL_VERSION,
                ...(discovery && { discovery }),
                ...(dsh && { dsh: true as const }),
                ...(claude && { claude: true as const }),
                ...(antigravity && { antigravity: true as const }),
                ...(antigravityInput && { antigravityInput: true as const }),
                ...(antigravityMedia && { antigravityMedia: true as const }),
                ...(antigravityCreation && { antigravityCreation: true as const }),
                ...(offline && { offline: true as const }),
                ...(presenceEnabled && { presence: true as const }),
                ...(collaboration && { collaboration: true as const }),
                ...(directory && { directory: true as const }),
                ...(sessionTools && { sessionTools: true as const }),
                ...(reasoningRanges && { reasoningRanges: true as const }),
                ...(updateChannel && { connectorUpdate: true as const }),
              })
            )
              return;
            this.signals.register(channel);
            ready = true;
          } else if (frame.type === 'deviceStatus') {
            if (!channel.deviceStatus) return socket.close(4400, 'Device status not negotiated');
            // A one-shot response is neither a heartbeat nor an acknowledgement.
            this.signals.receiveStatus(channel, frame);
            return;
          } else if (frame.type === 'catalog' || frame.type === 'skip') {
            if (!discoveryEnabled) return socket.close(4400, 'Discovery not negotiated');
            if (frame.type === 'catalog') {
              if (!dsh && frame.workspaces.some((w) => w.harness === 'deepseek-harness'))
                return socket.close(4400, 'DSH not negotiated');
              await this.access.catalog(channel, frame.workspaces);
            } else {
              await this.sessions.update(channel, frame);
              writeFrame(socket, { type: 'ack', streamId: frame.streamId, seq: frame.seq });
            }
          } else if (frame.type === 'ping') {
            if (frame.antigravityProjects && !antigravityCreation)
              return socket.close(4400, 'Antigravity creation not negotiated');
            const report = frame.connectorUpdate;
            if (report && !updateChannel)
              return socket.close(4400, 'Connector update not negotiated');
            const current = channel;
            const { state, changed } = await this.store.transaction(async (tx) => {
              const state = await tx.renew(current, token);
              const changed =
                report &&
                updateChannel &&
                (await tx.reportConnector(current, updateChannel, report));
              return { state, changed };
            });
            const projectsChanged =
              antigravityCreation &&
              this.signals.replaceAntigravityProjects(
                channel,
                state.workspaces,
                frame.antigravityProjects,
              );
            if (changed || projectsChanged)
              this.signals.refresh(channel.ownerId, { endpointId: channel.endpointId });
            const proof = frame.presence;
            channel.observations =
              presenceEnabled &&
              proof &&
              state.streamId === proof.streamId &&
              Number(state.ackThrough) === proof.through
                ? proof.observations
                : undefined;
            writeFrame(socket, { type: 'pong' });
            if (collaboration) this.deliveries.wake();
          } else if (frame.type === 'origin') {
            if (!collaboration) return socket.close(4400, 'Unsupported origin');
            await this.deliveries.origin(channel, frame);
          } else if (frame.type === 'update') {
            await this.sessions.update(channel, frame);
            // Never reuse the earlier idle confirmation across an idle-active-idle transition.
            const s = frame.update.session;
            channel.observations = channel.observations?.filter(
              (o) =>
                o.installationId !== s.installationId ||
                o.nativeId !== s.nativeId ||
                (o.turnId === s.turnId &&
                  o.phase === s.phase &&
                  o.runtimeId === s.runtimeId &&
                  o.workspaceId === s.workspaceId),
            );
            writeFrame(socket, { type: 'ack', streamId: frame.streamId, seq: frame.seq });
          } else {
            await this.commands.receipt(channel, frame.receipt);
            if (collaboration) await this.deliveries.receipt(channel, frame.receipt);
          }
          clearTimeout(timer);
          if (socket.readyState === WebSocket.OPEN)
            timer = setTimeout(() => socket.close(4408, 'Lease timeout'), 60_000);
        })
        .catch((err: unknown) => {
          if (err instanceof ConflictException) socket.close(4409, 'Lease or sequence conflict');
          else if (err instanceof UnauthorizedException || err instanceof NotFoundException)
            socket.close(4401, 'Lease invalid');
          else socket.close(1011, 'Remote processing failed');
        })
        .finally(() => {
          pending--;
          pendingBytes -= data.length;
        });
    });
  }
}
