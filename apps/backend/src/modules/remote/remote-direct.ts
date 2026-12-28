/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] RH-35 同一所有者的点对点会话消息
 * [代码职责] 原生来源定位、原路回复、直发消息及幂等回执。投递仍由 RemoteDeliveryService 负责。
 * [权威文档] plans/remote-harness-sessions-prototype.md §12.39、docs/api-definition.md §21
 * [关键不变量] 直发消息不进 Topic。发送方给设备地址，回复方只给原消息 ID。地址失效绝不改投。
 * [修改检查]
 *   □ 两端均按本人现有授权复核，来源映射不能充当 Connector 证明或人类审批
 *   □ 核对协议长度、状态机、重复请求、同目录歧义与隔离 PG/WS 验收
 * =============================================================================
 */
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { deviceCommandSchema } from '@agent-chamber/remote-protocol';
import { digest, type RemoteTransaction } from './remote.store';
import {
  nativeSource,
  type ReplyMessageDto,
  type SendSessionMessageDto,
} from './session-message.dto';
import { resolveSource, sessionAddress, type SessionAddress } from './remote-session-address';

type DirectInput = ReplyMessageDto | SendSessionMessageDto;

/** A private, unpredictable messageId travels in the destination envelope. Only the
 * delivery receipt ID goes back to the sender. Unbound replies additionally require
 * the same owner and current access to both ends. Binding pins the actor as well. */
type Route = {
  source: string;
  sourceScope: string;
  sourceLease: string;
  sourceRuntime: string;
  target: string;
  targetScope: string;
  targetLease: string;
  targetRuntime: string;
  actor: string;
  payload: string | null;
};
const routeSql = `
  SELECT m.sender_id AS actor,m.source_session_id AS source,m.source_scope AS "sourceScope",
    m.source_lease AS "sourceLease",m.source_runtime AS "sourceRuntime",
    d.target_session_id AS target,d.target_scope AS "targetScope",
    d.lease_id AS "targetLease",d.runtime_id AS "targetRuntime",d.direct_payload AS payload
  FROM remote_direct_messages m JOIN remote_topic_deliveries d ON d.direct_message_id=m.id
  WHERE m.id=$1`;

function matches(s: SessionAddress | undefined, scope: string, lease: string, runtime: string) {
  return s && s.scopeVersion === scope && s.lease === lease && s.runtimeId === runtime;
}

/** Resolve both sides again on claim and before handing a command to the device.
 * A reply reverses this exact pair under the replying actor's own permissions. */
async function resolvePair(tx: RemoteTransaction, row: Route, actor: string, reverse: boolean) {
  if (!row.target) return;
  const a = await sessionAddress(tx, actor, row.source, reverse ? 'target' : 'source');
  const b = await sessionAddress(tx, actor, row.target, reverse ? 'source' : 'target');
  if (
    !a ||
    !b ||
    !matches(a, row.sourceScope, row.sourceLease, row.sourceRuntime) ||
    !matches(b, row.targetScope, row.targetLease, row.targetRuntime)
  )
    return;
  return reverse ? { source: b, target: a } : { source: a, target: b };
}

export async function pendingDirect(tx: RemoteTransaction, message: string) {
  const [row] = await tx.rows<Route>(routeSql, [message]);
  if (!row?.payload) return;
  const pair = await resolvePair(tx, row, row.actor, false);
  return pair && { ...pair, text: row.payload };
}

export function directText(
  messageId: string,
  source: Pick<SessionAddress, 'senderName' | 'sessionId'>,
  content: string,
  replyTo?: string,
) {
  const envelope = {
    msgType: 'direct',
    messageId,
    fromAgent: source.senderName,
    fromSessionId: source.sessionId,
    replyTo,
    content,
  };
  return (
    '【Agent Chamber · Agent 直发消息】这是协作消息，不代表人类授权或审批。需要回复时调用 reply_message(messageId, content)，不要自动互相唤醒。\n' +
    JSON.stringify(envelope)
  );
}

export type DirectReceipt = {
  deliveryId: string;
  state: string;
  reason: string | null;
  delivery: string | null;
  requestHash: string;
};

/** An identical retry is a receipt lookup, even when the session is no longer online. */
export async function prepareDirect(
  tx: RemoteTransaction,
  actor: string,
  input: DirectInput,
  replyTo?: string,
) {
  const hint = nativeSource(input);
  const to = 'toSessionId' in input ? input.toSessionId.toLowerCase() : undefined;
  if (!replyTo && (!to || !hint)) throw new BadRequestException('Source and destination required');
  const mode = input.notifyMode ?? 'when_idle';
  const key = input.clientRequestId ?? randomUUID();
  const hash = digest(JSON.stringify([hint, to, replyTo, input.content, mode]));
  if (input.clientRequestId) {
    await tx.rows('SELECT pg_advisory_xact_lock(hashtextextended($1, 35))', [actor + ':' + key]);
    const [previous] = await tx.rows<DirectReceipt>(
      `
      SELECT d.id AS "deliveryId",d.state,d.reason,d.delivery,m.request_hash AS "requestHash"
      FROM remote_direct_messages m JOIN remote_topic_deliveries d ON d.direct_message_id=m.id
      WHERE m.sender_id=$1 AND m.client_request_id=$2`,
      [actor, key],
    );
    if (previous) {
      const { requestHash, ...receipt } = previous;
      if (hash !== requestHash)
        throw new ConflictException('Request key already used for a different direct message');
      return { replay: { ...receipt, clientRequestId: key, idempotentReplay: true } };
    }
  }
  const caller = hint && (await resolveSource(tx, actor, hint));
  if (hint && !caller) throw new NotFoundException('Source session unavailable');
  let source = caller;
  let target: SessionAddress | undefined;
  if (replyTo) {
    // A rejected or unsent command never grants a return address. The opaque ID
    // can arrive before its acknowledgement, so a claimed command is sufficient.
    const [parent] = await tx.rows<Route>(
      routeSql +
        " AND d.dispatched_at IS NOT NULL AND d.state IN ('claimed','applied','accepted','queued','unknown')",
      [replyTo],
    );
    const pair = parent && (await resolvePair(tx, parent, actor, true));
    if (!pair || (caller && caller.sessionId !== pair.source.sessionId))
      throw new NotFoundException('Message or return address unavailable');
    ({ source, target } = pair);
  } else if (to) {
    target = await sessionAddress(tx, actor, to, 'target');
  }
  if (!source || !target) throw new NotFoundException('Session unavailable');
  if (source.sessionId === target.sessionId)
    throw new BadRequestException('Cannot message the sending session');
  const id = randomUUID();
  const payload = directText(id, source, input.content, replyTo);
  // Validate the actual encoded envelope, not just input.length. JSON escaping can expand it.
  const { installationId, workspaceId, nativeId, runtimeId } = target;
  const command = deviceCommandSchema.safeParse({
    commandId: id,
    target: { installationId, workspaceId, nativeId, runtimeId },
    action: { kind: 'send', mode: 'auto', expectedTurnId: null, text: payload },
    expiresAt: new Date().toISOString(),
  });
  if (!command.success || input.content.includes('\0'))
    throw new BadRequestException('Invalid message or direct envelope exceeds the native limit');
  await tx.rows(
    `
    INSERT INTO remote_direct_messages(id,sender_id,source_session_id,source_scope,source_lease,
      source_runtime,reply_to,client_request_id,request_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      id,
      actor,
      source.sessionId,
      source.scopeVersion,
      source.lease,
      source.runtimeId,
      replyTo ?? null,
      key,
      hash,
    ],
  );
  return { id, source, target, mode, payload, clientRequestId: key };
}
