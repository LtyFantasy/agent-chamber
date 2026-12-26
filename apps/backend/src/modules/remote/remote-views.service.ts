/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Agent 活动与最近消息
 * [代码职责] 将已同步、按原生消息合并的记录投影为逐读者授权的只读视图。
 * [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §3.2、§8.2、§9.2、§12.14–15、§12.30、§12.38
 * [关键不变量] 每页含续片先复核授权。工具和系统记录不消耗对话额度，不能越过最早获准的对话。
 *   正文原样返回。只读同步快照，不拉起设备、取文件、改已读或披露路由标识。
 * [关联代码] remote-sessions.service.ts 写入排序键，remote-presence.controller.ts 暴露 API §21。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { AuditAction } from '@agent-chamber/shared';
import {
  phaseSchema,
  type DeviceSession,
  type RemoteMessage,
  type RemoteObservation,
  type RemoteTurnOutcome,
} from '@agent-chamber/remote-protocol';
import { AuditService } from '../audit/audit.service';
import { RemoteStore, type RemoteTransaction } from './remote.store';
import { RemoteSignals } from './remote.signals';
import { boundGrantJoins, ownerDirectoryFrom } from './remote-collaboration.scope';

type Grant = Omit<RemoteObservation, 'observedAt'> & {
  sessionId: string;
  agentId: string | null;
  version: string;
  endpoint: string;
  lease: string | null;
  windowLimit: number;
  incomplete: boolean;
  historyGap: 'catalog_only' | 'earlier_history' | 'partial_snapshot' | null;
  asOf: Date;
  lastActivityAt: Date | null;
  syncedAt: Date | null;
  lastTurnOutcome: { status: RemoteTurnOutcome['status']; reportedAt: string } | null;
  activity: DeviceSession['activity'] | null;
};
type MessageRow = Pick<
  RemoteMessage,
  'role' | 'at' | 'status' | 'text' | 'truncated' | 'attachments' | 'reasoningRanges'
> & {
  id: string;
  windowReached: boolean;
};
const ITEM_BYTES = 4096;
// Bound both the number of interleaved tool events and UTF-8 text per response.
const PAGE_ROWS = 50;
const PAGE_BYTES = 16384;
const ORDER = 'ORDER BY sent_at DESC,first_seq DESC,frame_offset DESC,id DESC';
const POSITION = 'sent_at,first_seq,frame_offset,id';
// An empty draft is not a dialog anchor. Literal whitespace and attachment-only
// messages are real content, including the unmodified text of native reminders.
const DIALOGUE = `message->>'role' IN ('user','assistant')
  AND (message->>'text' <> '' OR message ? 'attachments')`;

// Directory and activity grants are independent of transcript access. These
// summary rules never apply to a message read under the owner's transcript grant.
const PRIVATE_TEXT = [
  /(?:^|[\s"'=（：])(?:[\p{L}\p{N}_.-]+[\\/])+[\p{L}\p{N}_.-]+/u,
  // 词中前缀遵循 common/utils/redaction-patterns，避免 task_id、task_controller 误伤。
  // 仍拦截没有分隔符的完整 Chamber Key，以及有边界但尚未输出完的流式前缀。
  /(?<![A-Za-z0-9])ask_|ask_[A-Za-z0-9_-]{32}/i,
  /(?:rh1_|\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]|eyJ[\w-]{0,256}\.)/i,
  /(?:authorization|bearer\s|api[-_ ]?key|(?:access|refresh|id)[-_ ]?token|password|passwd|secret|cookie|private key|密钥|口令|密码|令牌)/i,
  /(?:token|credential|signature|sig|pwd)["'\s]*[:=]|-----BEGIN |ssh-(?:rsa|ed25519)|(?=[A-Za-z0-9+/_=-]{48})(?=[A-Za-z0-9+/_=-]{0,47}\d)[A-Za-z0-9+/_=-]{48}/i,
  /(?:[a-z][a-z0-9+.-]{0,24}:\/\/|(?:file|data|sandbox|attachment):|[a-z]:[\\/]|\\\\|(?:^|[\s(<"'=])(?:[.~]{0,2}\/|[.]{1,2}\\)|\]\s*\(|\.chamber-attachments)/i,
  /(?:【Agent Chamber · Topic 提醒】|<\s*\/?\s*(?:think|thinking|analysis|reasoning|system|developer|environment_context|tool_result)\b)/i,
];

function redact(text: string, bytes = ITEM_BYTES, upstream = false) {
  const redacted = PRIVATE_TEXT.some((test) => test.test(text));
  const visible = redacted ? '[已隐藏]' : text;
  const raw = Buffer.from(visible);
  // Cut before a partial UTF-8 sequence, never substitute a replacement character.
  let end = Math.min(bytes, raw.length);
  while (end > 0 && end < raw.length && (raw[end] & 0xc0) === 0x80) end--;
  return { text: raw.toString('utf8', 0, end), redacted, truncated: upstream || end < raw.length };
}

/** Device and project labels only. The session title is supplied directly by the Harness. */
export function directoryLabel(value?: string | null) {
  if (!value?.trim() || /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) return null;
  const checked = redact(value);
  return checked.redacted || checked.truncated ? null : checked.text;
}

/** Whole-row cursors retain their original shape. A partial row resumes at a
 * Unicode code-point offset in that exact revision, not in a later stream update. */
function parseCursor(value?: string) {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > 148)
    throw new BadRequestException('Invalid message cursor');
  const parts = value.split('.');
  if (
    (parts.length !== 2 && parts.length !== 4) ||
    !isUUID(parts[0], '4') ||
    !isUUID(parts[1], '4') ||
    (parts.length === 4 && (!/^[1-9]\d{0,8}$/.test(parts[2]) || !/^[a-f0-9]{64}$/.test(parts[3])))
  )
    throw new BadRequestException('Invalid message cursor');
  return {
    version: parts[0].toLowerCase(),
    id: parts[1].toLowerCase(),
    offset: Number(parts[2] ?? 0),
    revision: parts[3],
  };
}

@Injectable()
export class RemoteViewsService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly audit: AuditService,
  ) {}

  /** Keep authorization and content in one PostgreSQL snapshot. A stale lease
   * removes current-state claims, but never triggers a device refresh. */
  private async view<T>(
    reader: string,
    operation: 'get_agent_activity' | 'get_session_activity' | 'get_session_messages',
    agentId: string | null,
    sessionId: string | undefined,
    read: (tx: RemoteTransaction, grant: Grant) => Promise<T>,
  ) {
    const activity = operation !== 'get_session_messages';
    let outcome = 'error';
    try {
      const result = await this.store.transaction(async (tx) => {
        await tx.rows('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        // The branches are disjoint. A binding always wins, including when
        // the reader, a permission or the bound agent is no longer valid.
        // The original named-agent route never falls back to an unbound row.
        const [grant] = await tx.rows<Grant>(
          `
          WITH granted AS (
            SELECT b.session_id,b.version,b.agent_id,p.message_limit
            FROM remote_presence_grants p ${boundGrantJoins}
            WHERE p.reader_id=$1 AND ($2::uuid IS NULL OR b.agent_id=$2)
              AND ${activity ? 'p.activity' : 'p.message_limit BETWEEN 1 AND 100'}
              AND CASE WHEN $3::uuid IS NULL THEN b.is_primary AND $2::uuid IS NOT NULL ELSE s.id=$3 END
              AND EXISTS (SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
                AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
              AND EXISTS (SELECT FROM jsonb_array_elements(e.workspaces) w
                WHERE w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id)
            UNION ALL
            SELECT s.id,s.scope_version,NULL::uuid,(scope.access->>'messageLimit')::int
            ${ownerDirectoryFrom}
              AND b.version IS NULL AND $2::uuid IS NULL AND s.id=$3
              AND ${activity ? "(scope.access->>'activity')::boolean IS TRUE" : "(scope.access->>'messageLimit')::int BETWEEN 1 AND 100"}
          )
          SELECT g.version,g.agent_id AS "agentId",s.id AS "sessionId",
            g.message_limit AS "windowLimit",s.endpoint_id AS endpoint,
            s.installation_id AS "installationId",s.native_id AS "nativeId",
            s.workspace_id AS "workspaceId",s.runtime_id AS "runtimeId",
            s.phase,s.turn_id AS "turnId",s.last_activity_at AS "lastActivityAt",
            s.synced_at AS "syncedAt",statement_timestamp() AS "asOf",
            s.incomplete,
            CASE WHEN s.capabilities->>'offline'='catalog' OR s.capabilities->>'claude'='catalog'
                THEN 'catalog_only'
              WHEN s.capabilities ? 'historyPage' THEN 'earlier_history'
              WHEN s.incomplete THEN 'partial_snapshot' END AS "historyGap",
            ${
              activity
                ? `s.activity,
              (SELECT jsonb_build_object('status',t.phase,'reportedAt',t.updated_at)
               FROM remote_turns t WHERE t.session_id=s.id AND t.runtime_id=s.runtime_id
                 AND t.phase IN ('completed','failed','interrupted')
               ORDER BY t.updated_at DESC,t.turn_id DESC LIMIT 1) AS "lastTurnOutcome",`
                : ''
            }
            CASE WHEN e.lease_id=s.lease_id AND e.last_seen_at>clock_timestamp()-interval '60 seconds'
              THEN e.lease_id END AS lease
          FROM granted g JOIN remote_sessions s ON s.id=g.session_id
          JOIN remote_endpoints e ON e.id=s.endpoint_id`,
          [reader, agentId, sessionId ?? null],
        );
        if (!grant) throw new NotFoundException('Remote view unavailable');
        return read(tx, grant);
      });
      outcome = 'ok';
      return result;
    } catch (error) {
      if (error instanceof NotFoundException) outcome = 'unavailable';
      if (error instanceof ConflictException) outcome = 'expired';
      throw error;
    } finally {
      await this.audit.log({
        actorId: reader,
        action: AuditAction.CREATE,
        entityType: 'remote_session_view',
        entityId: sessionId ?? agentId!,
        newData: { operation, outcome },
      });
    }
  }

  async messages(reader: string, sessionId: string, limit: number, before?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_ROWS)
      throw new BadRequestException('Invalid message limit');
    const cursor = parseCursor(before);
    return this.view(reader, 'get_session_messages', null, sessionId, async (tx, g) => {
      if (cursor && cursor.version !== g.version)
        throw new ConflictException('Message cursor expired');
      // Establish the lower bound before applying any cursor. An empty dialog
      // set has no anchor and grants no orphan tools. Compare the full key in
      // PostgreSQL so timestamp precision and tied frame positions survive.
      // Include the cursor row to prove membership, plus one row of lookahead.
      const rows = await tx.rows<MessageRow>(
        `WITH dialogue AS (
          SELECT ${POSITION} FROM remote_messages WHERE session_id=$1 AND ${DIALOGUE}
          ${ORDER} LIMIT $2
        )
        SELECT id,message->>'role' AS role,message->>'at' AS at,
          message->>'status' AS status,(message->>'truncated')::boolean AS truncated,
          message->'attachments' AS attachments,
          message->'reasoningRanges' AS "reasoningRanges",
          substr(message->>'text',CASE WHEN id=$3::uuid THEN 1+$4::int ELSE 1 END,$5) AS text,
          (SELECT count(*) FROM dialogue)=$2 AS "windowReached"
        FROM remote_messages WHERE session_id=$1
          AND (${DIALOGUE} OR message->>'role' IN ('tool','system'))
          AND (${POSITION}) >= (SELECT ${POSITION} FROM dialogue ORDER BY ${POSITION} LIMIT 1)
          AND ($3::uuid IS NULL OR (${POSITION}) <= (
            SELECT ${POSITION} FROM remote_messages WHERE session_id=$1 AND id=$3))
        ${ORDER} LIMIT ${PAGE_ROWS + 2}`,
        [g.sessionId, g.windowLimit, cursor?.id ?? null, cursor?.offset ?? 0, PAGE_BYTES + 1],
      );
      if (cursor && rows[0]?.id !== cursor.id)
        throw new ConflictException('Message cursor expired');
      const windowReached = rows[0]?.windowReached ?? false;
      const candidates = cursor && !cursor.offset ? rows.slice(1) : rows;
      let remaining = PAGE_BYTES;
      let dialogs = 0;
      let continuation: string | null = null;
      const items = [];
      for (const row of candidates) {
        if (dialogs === limit || items.length === PAGE_ROWS) break;
        const raw = Buffer.from(row.text);
        // Defer a whole row to the next page if it might fit there. Long rows
        // travel alone, from the beginning, before continuing to older rows.
        if (items.length && raw.length > remaining) break;
        const offset = cursor?.id === row.id ? cursor.offset : 0;
        let text = row.text;
        let fragment;
        if (offset || raw.length > remaining) {
          // Hash only the one row being split, inside this same authorized
          // snapshot. A repeated identical upsert must not expire the cursor.
          const [current] = await tx.rows<{ revision: string }>(
            `SELECT encode(sha256(convert_to(message::text,'UTF8')),'hex') AS revision
             FROM remote_messages WHERE session_id=$1 AND id=$2`,
            [g.sessionId, row.id],
          );
          if (!current || (offset && (!raw.length || current.revision !== cursor?.revision)))
            throw new ConflictException('Message cursor expired');
          let bytes = Math.min(remaining, raw.length);
          while (bytes < raw.length && (raw[bytes] & 0xc0) === 0x80) bytes--;
          text = raw.toString('utf8', 0, bytes);
          const end = offset + Array.from(text).length;
          fragment = { offset, end, hasMore: bytes < raw.length };
          if (fragment.hasMore) continuation = [g.version, row.id, end, current.revision].join('.');
        }
        if (row.role === 'user' || row.role === 'assistant') dialogs++;
        remaining -= Buffer.byteLength(text);
        items.push({
          id: row.id,
          role: row.role,
          at: row.at,
          status: row.status,
          text,
          redacted: false,
          truncated: !!row.truncated,
          ...(fragment && { fragment }),
          // Same authorized transcript, same text. Absolute UTF-16 spans are
          // attached once, on the first piece, independent of code-point cursors.
          ...(!offset && row.reasoningRanges && { reasoningRanges: row.reasoningRanges }),
          // Descriptors describe what the native message referenced. A snapshot
          // read never downloads a file or grants any right to a device command.
          ...(!offset &&
            row.attachments?.length && {
              attachments: row.attachments.map(({ kind, name, size, mime, line }) => ({
                kind,
                name,
                size,
                mime,
                line,
              })),
            }),
          ...(row.role === 'tool' &&
            !offset &&
            !text.includes('\n') &&
            !fragment && {
              summaryOnly: true,
            }),
        });
        if (fragment) break;
      }
      const hasMore = !!continuation || items.length < candidates.length;
      const nextCursor =
        continuation ?? (hasMore ? g.version + '.' + items[items.length - 1].id : null);
      const upstreamGap = items.some((item) => item.truncated);
      return {
        sessionId: g.sessionId,
        items: items.reverse(),
        asOf: g.asOf,
        lastActivityAt: g.lastActivityAt,
        syncedAt: g.syncedAt,
        source: 'synced_snapshot',
        incomplete: g.incomplete || !!g.historyGap || !rows.length || upstreamGap,
        historyGap: g.historyGap ?? (rows.length ? null : 'no_visible_messages'),
        windowLimit: g.windowLimit,
        windowReached,
        truncated: upstreamGap || !!continuation || (hasMore && dialogs < limit),
        hasMore,
        nextCursor,
      };
    });
  }

  async activity(reader: string, agentId: string, sessionId?: string) {
    return this.readActivity(reader, agentId, sessionId);
  }

  async sessionActivity(reader: string, sessionId: string) {
    return this.readActivity(reader, null, sessionId);
  }

  private readActivity(reader: string, agentId: string | null, sessionId?: string) {
    const operation = agentId ? 'get_agent_activity' : 'get_session_activity';
    return this.view(reader, operation, agentId, sessionId, async (tx, g) => {
      // Completed tools stay historical. Only allow fixed labels, never the
      // command, path, MCP arguments, output or device-specific identifier.
      const tools = (turn: string | null) =>
        tx.rows<{ at: string; status: RemoteMessage['status']; kind: string }>(
          `
        SELECT split_part(message->>'text',' · ',1) AS kind,
          message->>'status' AS status,message->>'at' AS at
        FROM remote_messages WHERE session_id=$1 AND message->>'role'='tool'
          AND split_part(message->>'text',' · ',1) IN ('Command','File change','MCP tool')
          AND CASE WHEN $2::text IS NULL THEN message->>'status'<>'streaming'
            ELSE message->>'turnId'=$2 AND message->>'status'='streaming' END
        ${ORDER} LIMIT 10`,
          [g.sessionId, turn],
        );
      const recentTools = await tools(null);
      const confirmedAt = g.lease && this.signals.confirmedAt(g.endpoint, g.lease, g);
      const phase = confirmedAt ? g.phase : phaseSchema.enum.unknown;
      const pending =
        phase === phaseSchema.enum.approval || phase === phaseSchema.enum.input ? phase : null;
      const turn = phase === phaseSchema.enum.active || pending ? g.turnId : null;
      const activity = turn && g.activity?.turnId === turn ? g.activity : null;
      const currentOperations =
        phase === phaseSchema.enum.active && turn ? await tools(turn) : null;
      // A generic system row is never a plan. Steps and marked plan text
      // are independent native signals and may arrive in either order.
      const [plan] = turn
        ? await tx.rows<Pick<RemoteMessage, 'text' | 'truncated'>>(
            `
        SELECT message->>'text' AS text,(message->>'truncated')::boolean AS truncated
        FROM remote_messages WHERE session_id=$1 AND message->>'turnId'=$2
          AND message->>'role'='system' AND message->>'activityKind'='plan'
        ${ORDER} LIMIT 1`,
            [g.sessionId, turn],
          )
        : [];
      // Activity permission covers the native steps and plan, but not the
      // full transcript. Preserve their content without importing tool bodies.
      const steps =
        activity?.steps?.map(({ step, status }) => ({
          step,
          status,
          redacted: false,
          truncated: false,
        })) ?? null;
      return {
        agentId: g.agentId,
        sessionId: g.sessionId,
        phase,
        confirmedAt,
        asOf: g.asOf,
        lastActivityAt: g.lastActivityAt,
        syncedAt: g.syncedAt,
        source: 'synced_snapshot',
        lastKnownPhase: g.phase,
        lastTurnOutcome: g.lastTurnOutcome ?? null,
        incomplete: g.incomplete || !!g.historyGap,
        historyGap: g.historyGap ?? null,
        turnStartedAt: activity?.startedAt ?? null,
        plan: plan ? { text: plan.text, redacted: false, truncated: !!plan.truncated } : null,
        steps,
        currentStep: steps?.find((step) => step.status === 'inProgress')?.step ?? null,
        currentOperations,
        recentTools,
        pending,
      };
    });
  }
}
