/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有附件
 * [代码职责] 在端点锁内绑定发送命令、按需读取和消息引用。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§12.4
 * [关键不变量] 仅明确拒绝可以释放草稿。原生消息引用不会延长到期时间，未授权的 ID 不得冒充可读对象。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { ConflictException } from '@nestjs/common';
import {
  attachmentSchema,
  type RemoteAction,
  type RemoteAttachment,
  type RemoteMessage,
} from '@agent-chamber/remote-protocol';
import type { RemoteTransaction } from './remote.store';

/** Validate on acceptance and dispatch. Exact descriptor equality prevents substituting a filename or type. */
export async function claimAttachments(
  tx: RemoteTransaction,
  sessionId: string,
  commandId: string,
  runtimeId: string,
  action: RemoteAction,
  claimed: boolean,
): Promise<void> {
  if (action.kind === 'send' && action.attachments?.length) {
    const bound = await tx.rows(
      `UPDATE remote_attachments a SET command_id=$2,runtime_id=$5,turn_id=$6
       FROM jsonb_array_elements($3::jsonb) item
       WHERE a.session_id=$1 AND a.source='browser' AND a.attachment_id=(item->>'id')::uuid
       AND a.descriptor=item AND a.object_key IS NOT NULL AND a.message_id IS NULL
       AND a.expires_at>clock_timestamp() AND a.command_id IS NOT DISTINCT FROM $4::uuid
       RETURNING a.id`,
      [
        sessionId,
        commandId,
        JSON.stringify(action.attachments),
        claimed ? commandId : null,
        runtimeId,
        action.expectedTurnId,
      ],
    );
    if (bound.length !== action.attachments.length)
      throw new ConflictException('Remote attachment unavailable');
  }
  if (action.kind !== 'fetch') return;
  const [ref] = await tx.rows<{ item: RemoteAttachment }>(
    `SELECT item FROM remote_messages m, jsonb_array_elements(m.message->'attachments') item
     WHERE m.session_id=$1 AND m.message_id=$2 AND item->>'id'=$3
     AND item->>'kind' IN ('reference','output')`,
    [sessionId, action.messageId, action.attachmentId],
  );
  if (
    !ref ||
    (ref.item.kind === 'reference' && action.offset) ||
    (ref.item.kind === 'output' &&
      ref.item.size !== undefined &&
      (action.offset ?? 0) >= ref.item.size)
  )
    throw new ConflictException('Remote reference unavailable');
  // One fresh, expiring result per click. Never reuse or promote this content into a message copy.
  const [reservation] = await tx.rows(
    claimed
      ? `SELECT id FROM remote_attachments WHERE session_id=$1 AND attachment_id=$2
          AND source='fetch' AND descriptor=$3 AND runtime_id=$4 AND expires_at>clock_timestamp()`
      : `INSERT INTO remote_attachments(session_id,attachment_id,command_id,source,descriptor,runtime_id,expires_at)
         VALUES($1,$2,$2,'fetch',$3,$4,clock_timestamp()+interval '10 minutes')
         ON CONFLICT DO NOTHING RETURNING id`,
    [sessionId, commandId, ref.item, runtimeId],
  );
  if (!reservation) throw new ConflictException('Remote fetch unavailable');
}

export async function releaseDrafts(
  tx: RemoteTransaction,
  sessionId: string,
  commandId: string,
): Promise<void> {
  await tx.rows(
    `UPDATE remote_attachments SET command_id=NULL,runtime_id=NULL,turn_id=NULL
     WHERE session_id=$1 AND command_id=$2 AND source='browser' AND message_id IS NULL`,
    [sessionId, commandId],
  );
}

/** Link only copies already received for this session. A late frame cannot revive a retired ID. */
export async function linkCopies(
  tx: RemoteTransaction,
  sessionId: string,
  messages: RemoteMessage[],
): Promise<void> {
  const refs = messages.flatMap((m) =>
    (m.attachments ?? [])
      .filter((item) => item.kind === 'image' || item.kind === 'file')
      .map((item) => ({ id: item.id, message: m.messageId, role: m.role, kind: item.kind })),
  );
  if (!refs.length) return;
  await tx.rows(
    `UPDATE remote_attachments a SET message_id=ref->>'message',expires_at=clock_timestamp()+interval '90 days'
     FROM jsonb_array_elements($2::jsonb) ref
     WHERE a.session_id=$1 AND a.attachment_id=(ref->>'id')::uuid AND a.message_id IS NULL
     AND a.object_key IS NOT NULL AND a.expires_at>clock_timestamp() AND a.descriptor->>'kind'=ref->>'kind'
     AND (a.source='device' OR (a.source='browser' AND a.command_id IS NOT NULL AND ref->>'role'='user'))`,
    [sessionId, JSON.stringify(refs)],
  );
}

/** Use object metadata for synced copies. A forged 'ready' or TTL expiry must not promise bytes. */
export async function resolveCopies(
  tx: RemoteTransaction,
  sessionId: string,
  messages: RemoteMessage[],
): Promise<void> {
  const ids = messages.flatMap((m) =>
    (m.attachments ?? []).filter((a) => a.kind === 'image' || a.kind === 'file').map((a) => a.id),
  );
  if (!ids.length) return;
  const copies = await tx.rows<{
    id: string;
    message: string;
    descriptor: RemoteAttachment | null;
  }>(
    `SELECT attachment_id AS id,message_id AS message,
      CASE WHEN expires_at>clock_timestamp() AND object_key IS NOT NULL THEN descriptor END AS descriptor
     FROM remote_attachments WHERE session_id=$1 AND attachment_id=ANY($2::uuid[]) AND message_id IS NOT NULL`,
    [sessionId, ids],
  );
  const byId = new Map(copies.map((c) => [c.id, c]));
  for (const message of messages) {
    if (!message.attachments) continue;
    message.attachments = message.attachments.map((item) => {
      if (item.kind === 'reference' || item.kind === 'output') return item;
      const copy = byId.get(item.id.toLowerCase());
      if (copy?.message === message.messageId && copy.descriptor) return copy.descriptor;
      if (!copy && item.status === attachmentSchema.shape.status.unwrap().enum.pending) return item;
      return { ...item, status: 'unavailable' };
    });
  }
}
