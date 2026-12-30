/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 话题上下文、成员治理与圆桌审批的 HTTP 投影。
 * [代码职责] 选择正确的治理写入口，验证前端所需的权限和数据投影。
 * [权威文档] DocSpace / docs/frontend/frontend-architecture.md
 *           「Web Next Topics：频道目录与聊天室」→「上下文与治理」。
 *           REST 契约见 docs/api-definition.md §6 与 §7a。
 * [关键不变量] 审批选项键原样提交，成员移除按身份和当前参与状态选端点。
 *           编辑权独立于参与状态，成员抽屉仅向现有成员授权，不能重新创建邀请。
 *           只投影 UI 使用字段，写入权限由服务端最终判定。
 * [关联代码] src/scenes/topics/TopicContext.tsx、use-roundtable-context.ts。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  AGENDA_ITEM_STATUS_VALUES,
  type UpdateTopicInput,
  PRESENCE_PHASES,
  SEAT_LIFECYCLE_STATUSES,
  type AgendaItemInput,
  type PresencePhase,
  type SeatLifecycleStatus,
} from '@agent-chamber/shared';
import type { PermissionMode, SeatVendor } from '@agent-chamber/roundtable-protocol';
import type { CandidateKind } from './resource-management-api';
import { HttpError, httpRequest, isRecord } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const fields = fieldsFor(() => uiText('topics.governance'));
const topicPath = (id: string) => '/topics/' + encodeURIComponent(id);

export type TopicStatusAction = 'pause' | 'resume' | 'close' | 'open' | 'archive';

export type TopicSettings = Pick<UpdateTopicInput, 'title' | 'description' | 'visibility'>;

export async function updateTopicText(
  id: string,
  body: TopicSettings,
  token: string,
  signal: AbortSignal,
) {
  await httpRequest({ method: 'PATCH', path: topicPath(id), body, accessToken: token, signal });
}

export async function changeTopicStatus(
  id: string,
  action: TopicStatusAction,
  token: string,
  signal: AbortSignal,
) {
  await httpRequest({
    method: 'POST',
    path: topicPath(id) + '/' + action,
    accessToken: token,
    signal,
  });
}

/** Agent 详情仅由有读权限的一方取得。验证 ownerId，404 涵盖人类创建者和不可读 Agent。 */
export async function readTopicCreatorOwnership(
  creatorId: string,
  userId: string,
  token: string,
  signal: AbortSignal,
) {
  try {
    const record = requireRecord(
      await httpRequest({
        method: 'GET',
        path: '/agents/' + encodeURIComponent(creatorId),
        accessToken: token,
        signal,
      }),
      uiText('topics.creator'),
    );
    return record.id === creatorId && record.ownerId === userId;
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 403)) return false;
    throw error;
  }
}

export async function inviteTopicMember(
  id: string,
  kind: CandidateKind,
  memberId: string,
  token: string,
  signal: AbortSignal,
) {
  const human = kind === 'human';
  await httpRequest({
    method: 'POST',
    path: topicPath(id) + (human ? '/invite-user' : '/invite-agent'),
    body: human ? { userId: memberId } : { agentId: memberId },
    accessToken: token,
    signal,
  });
}

/** §6.19–6.20 两种身份共用 agentId。授予时防止过期的成员列表恢复已撤销的邀请。 */
export async function setTopicEditor(
  id: string,
  participantId: string,
  grant: boolean,
  token: string,
  signal: AbortSignal,
) {
  await httpRequest({
    method: 'POST',
    path: topicPath(id) + (grant ? '/add-editor' : '/remove-editor'),
    body: grant ? { agentId: participantId, requireExisting: true } : { agentId: participantId },
    accessToken: token,
    signal,
  });
}

export async function removeTopicMember(
  id: string,
  kind: CandidateKind,
  memberId: string,
  invited: boolean,
  token: string,
  signal: AbortSignal,
) {
  const action =
    kind === 'human' ? 'uninvite-user' : invited ? 'uninvite-agent' : 'remove-participant';
  const body =
    kind === 'human'
      ? { userId: memberId }
      : invited
        ? { agentId: memberId }
        : { participantId: memberId };
  await httpRequest({
    method: 'POST',
    path: topicPath(id) + '/' + action,
    body,
    accessToken: token,
    signal,
  });
}

/** 议程是详情的结构字段。只投影可读条目，保留服务端排序字段。 */
export function parseRoomAgenda(value: unknown): AgendaItemInput[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw fields.invalid(uiText('topics.invalidAgenda'));
  return value.map((item) => {
    const row = requireRecord(item, uiText('topics.agenda'));
    const status = row.status as AgendaItemInput['status'];
    if (!AGENDA_ITEM_STATUS_VALUES.includes(status))
      throw fields.invalid(uiText('topics.invalidAgendaStatus'));
    return {
      id: fields.nullableString(row, 'id') ?? undefined,
      title: fields.string(row, 'title'),
      status,
      order: fields.count(row, 'order'),
      assignedTo: fields.nullableString(row, 'assignedTo') ?? undefined,
    };
  });
}

export interface TopicSeat {
  id: string;
  label: string;
  vendor: string;
  runnerId: string | null;
  boundAgentId: string | null;
  status: SeatLifecycleStatus;
  phase?: PresencePhase;
  coordinator: boolean;
}

export async function readTopicSeats(
  topicId: string,
  token: string,
  signal: AbortSignal,
): Promise<TopicSeat[]> {
  const query = new URLSearchParams({ topicId });
  const raw = await httpRequest({
    method: 'GET',
    path: '/roundtable/seats?' + query,
    accessToken: token,
    signal,
  });
  if (!Array.isArray(raw)) throw fields.invalid(uiText('topics.missingSeats'));
  return raw.map((value) => {
    const row = requireRecord(value, uiText('topics.roundtableSeat'));
    const status = row.status as SeatLifecycleStatus;
    if (row.topicId !== topicId || !SEAT_LIFECYCLE_STATUSES.includes(status)) {
      throw fields.invalid(uiText('topics.invalidSeat'));
    }
    const phase = (isRecord(row.presence) ? row.presence.phase : undefined) as
      | PresencePhase
      | undefined;
    return {
      id: fields.string(row, 'id'),
      label: fields.string(row, 'label'),
      vendor: fields.string(row, 'vendor'),
      runnerId: fields.nullableString(row, 'runnerId'),
      boundAgentId: isRecord(row.config) ? fields.nullableString(row.config, 'bindActorId') : null,
      status,
      phase: phase && PRESENCE_PHASES.includes(phase) ? phase : undefined,
      coordinator: row.coordinator === true,
    };
  });
}

export interface SeatInput {
  label: string;
  vendor: SeatVendor;
  cwd: string;
  permissionMode: PermissionMode;
  bindActorId: string;
  model?: string;
  coordinator?: boolean;
  batchWindowMs?: number;
}

export async function createTopicSeat(
  topicId: string,
  input: SeatInput,
  token: string,
  signal: AbortSignal,
) {
  const data = await httpRequest({
    method: 'POST',
    path: '/roundtable/seats',
    body: { topicId, ...input },
    accessToken: token,
    signal,
  });
  return { label: fields.string(requireRecord(data, uiText('topics.createSeat')), 'label') };
}

export async function operateTopicSeat(
  id: string,
  action: 'remove' | 'cancel',
  token: string,
  signal: AbortSignal,
) {
  const seatPath = '/roundtable/seats/' + encodeURIComponent(id);
  await httpRequest({
    method: action === 'remove' ? 'DELETE' : 'POST',
    path: seatPath + (action === 'cancel' ? '/cancel' : ''),
    accessToken: token,
    signal,
  });
}

interface ApprovalChoice {
  id: string;
  label: string;
}

interface TopicApproval {
  id: string;
  seatId: string;
  title: string;
  options: ApprovalChoice[];
}

export async function readTopicApprovals(
  topicId: string,
  page: number,
  token: string,
  signal: AbortSignal,
) {
  const pending = 'pending';
  const query = new URLSearchParams({
    topicId,
    status: pending,
    page: String(page),
    pageSize: '20',
  });
  const raw = requireRecord(
    await httpRequest({
      method: 'GET',
      path: '/roundtable/permission-requests?' + query,
      accessToken: token,
      signal,
    }),
    uiText('topics.roundtableApproval'),
  );
  if (!Array.isArray(raw.items)) throw fields.invalid(uiText('topics.missingApprovals'));
  const items: TopicApproval[] = raw.items.map((entry) => {
    const row = requireRecord(entry, uiText('topics.approvalRequest'));
    if (row.topicId !== topicId || row.status !== pending || !Array.isArray(row.options)) {
      throw fields.invalid(uiText('topics.invalidApproval'));
    }
    const title = isRecord(row.tool)
      ? [row.tool.title, row.tool.name].find(
          (value): value is string => typeof value === 'string' && value.trim() !== '',
        )
      : undefined;
    const options = new Map<string, ApprovalChoice>();
    for (const option of row.options) {
      if (!isRecord(option)) continue;
      const id = option.optionId ?? option.id;
      if (typeof id !== 'string' || !id.trim() || options.has(id)) continue;
      const label = [option.name, option.label].find(
        (value): value is string => typeof value === 'string' && value.trim() !== '',
      );
      options.set(id, { id, label: label ?? id });
    }
    return {
      id: fields.string(row, 'id'),
      seatId: fields.string(row, 'seatId'),
      title: title?.trim().slice(0, 160) || uiText('topics.seatAuthorization'),
      options: Array.from(options.values()),
    };
  });
  return { items, total: fields.count(raw, 'total'), hasNext: fields.boolean(raw, 'hasNext') };
}

export async function submitTopicVerdict(
  id: string,
  optionId: string,
  token: string,
  signal: AbortSignal,
) {
  // optionId 是服务端给出的执行键。文案和 kind 都不可替代它。
  await httpRequest({
    method: 'POST',
    path: '/roundtable/permission-requests/' + encodeURIComponent(id) + '/verdict',
    body: { optionId },
    accessToken: token,
    signal,
  });
}
