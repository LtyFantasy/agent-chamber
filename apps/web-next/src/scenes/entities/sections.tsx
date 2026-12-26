/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Entities 场景的呈现层：人类 + Agent 的真实目录表格（底部工具栏）与共用详情内容。
 * [代码职责] 只接收已校验的实体联合与回调并渲染；不取数、不发请求、不持有查询状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Entities（§2 页面与交互合同）；
 *           docs/frontend/web-next-foundation.md §0/§2/§4（Token、信息密度、可访问性不变量）；
 *           设计基准 = animus demo 的 Users 场景（左列表 + 右 Profile，行内无嵌套交互）。
 * [关键不变量] ① 行是单个 `<button>`：编辑/删除只放在详情里，避免按钮嵌套按钮；
 *            ② 列表只展示后端真实字段：Human = email/role/agentCount/lastLoginAt，Agent = descriptionSnippet/AGENT/ownerName/messageCount/status；
 *              Topic 数与 capabilities 只进详情，禁止伪造 Sync / API Calls / 7D Activity 这类后端没有的列；
 *            ③ 时间与计数的可空语义显式（「从未登录」而不是空串或 Invalid Date）；
 *            ④ 宽屏 Panel 与窄屏 Drawer 共用同一个 `EntityProfile`，不允许出现两套字段口径；
 *            ⑤ 分页、SHOWING、刷新集中在面板底部——长列表里头部翻页等于要滚过整屏；
 *            ⑥ `data-entity-id` / `data-profile-id` 是验收与测试锚点（同 Overview 的 data-metric）；
 *            ⑦ Agent 详情只读：不渲染任何假可用的编辑/删除入口（创建入口在场景层 Header，不在详情里）；
 *            ⑧ 深链回退只由场景层判定：Profile 在无实体时呈现 loading/不可用说明与清除出口，
 *              不自行发请求，也不把「不在本页」当成「未选择」。
 * [关联代码] src/scenes/entities/EntitiesScene.tsx — 状态、Tabs、Drawer、深链与对话框编排；
 *            src/lib/entities-api.ts — 实体联合与字段口径；src/lib/http.ts — 头像短链解析；
 *            src/scenes/settings/SettingsConnect.tsx — 复用 entityStatusLabel/entityStatusKind 展示 Agent 状态；
 *            tests/entities.test.tsx — 交互断言。
 * [修改检查]
 *   □ 是否仍只消费 EntityRecord 的真实字段（没有自造 count/score/Sync）
 *   □ 行内是否仍没有嵌套交互元素
 *   □ 详情是否仍是同一份内容（宽屏与 Drawer 未分叉）
 * =============================================================================
 */
import { useMemo, useRef, useState } from 'react';
import { UserRole } from '@agent-chamber/shared';
import type { StatusKind } from '../../ui';
import {
  Avatar,
  Button,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Icon,
  IconButton,
  Kv,
  Panel,
  StatusDot,
  Tag,
} from '../../ui';
import { cn } from '../../utils/cn';
import { resolveApiAssetUrl } from '../../lib/http';
import {
  fetchEntityDetail,
  type AgentEntityRecord,
  type EntityRecord,
  type HumanEntityRecord,
} from '../../lib/entities-api';
import {
  AgentActivity,
  AgentOwner,
  OwnerFleet,
  INITIAL_FLEET_VIEW,
  type FleetView,
} from './profile-relations';
import { useProfileRead } from './use-profile-read';
import { accountAgeDays, formatDateTime, relativeDay } from './formatters';

const ROLE_LABEL: Record<UserRole, string> = {
  [UserRole.ADMIN]: 'ADMIN',
  [UserRole.EDITOR]: 'EDITOR',
};

const ROLE_TONE: Record<UserRole, 'teal' | 'line'> = {
  [UserRole.ADMIN]: 'teal',
  [UserRole.EDITOR]: 'line',
};

/** 后端 status 是自由字符串：只翻译已知值，其余原样展示，不猜测。 */
const STATUS_LABEL: Record<string, string> = {
  active: '启用中',
  disabled: '已停用',
  pending: '待激活',
};

/** 状态文案：未知值直接回显后端字符串，避免把新状态静默显示成「离线」。 */
export function entityStatusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

/** 状态点：只映射已知语义，未知值用 idle 表达「状态未定」，不冒充在线。 */
export function entityStatusKind(status: string): StatusKind {
  if (status === 'active') return 'online';
  if (status === 'disabled') return 'offline';
  return 'idle';
}

/** 列表列模板：手机 Entity + Status，md 起加 Role，lg 起加 Owner/Fleet，xl 起加 Activity。 */
const ROW_GRID =
  'grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1.5fr)_0.7fr_auto] lg:grid-cols-[minmax(0,1.6fr)_0.7fr_1fr_auto] xl:grid-cols-[minmax(0,1.7fr)_0.7fr_1fr_1fr_auto] gap-4';

/** 行的第二行身份信息：Human 用邮箱，Agent 用描述摘要（两者都可能很长，统一截断 + title）。 */
function identityLine(entity: EntityRecord): string {
  if (entity.kind === 'human') return entity.email;
  return entity.descriptionSnippet ?? '未填写介绍';
}

/** Owner / Fleet 列：Human 看名下 Agent 数，Agent 看所有者。 */
function ownerLine(entity: EntityRecord): string {
  return entity.kind === 'human' ? `${entity.agentCount} 个 Agent` : entity.ownerName;
}

/** Activity 列：Human 看最后登录的相对时间，Agent 看真实消息数。 */
function activityLine(entity: EntityRecord): string {
  return entity.kind === 'human'
    ? relativeDay(entity.lastLoginAt)
    : `${entity.messageCount} 条消息`;
}

/** Activity 的完整说明（title/aria 用），避免相对时间被误读成精确值。 */
function activityTitle(entity: EntityRecord): string {
  if (entity.kind === 'human') return formatDateTime(entity.lastLoginAt) ?? '从未登录';
  return `累计发送 ${entity.messageCount} 条消息；最后活跃 ${formatDateTime(entity.lastActiveAt) ?? '未知'}`;
}

/** 角色标签文案：Human 是 ADMIN/EDITOR，Agent 是 AGENT。 */
function entityRoleLabel(entity: EntityRecord): string {
  return entity.kind === 'human' ? ROLE_LABEL[entity.role] : 'AGENT';
}

function entityRoleIcon(entity: EntityRecord): 'bolt' | 'human' | 'bot' {
  if (entity.kind === 'agent') return 'bot';
  return entity.role === UserRole.ADMIN ? 'bolt' : 'human';
}

export interface EntityTableProps {
  items: readonly EntityRecord[];
  /**
   * 空结果的原因。「筛选后 0 条」与「目录本身就是空的」是两件事：
   * 前者要给一键重置，后者要提示如何产生第一个实体。由场景层判定（它才知道 q/kind）。
   */
  emptyReason: 'no-entities' | 'no-match';
  /** `page.total`：与当前 kind + q 同口径的总条数（驱动分页）。 */
  total: number;
  page: number;
  totalPages: number;
  selectedId: string | null;
  refreshing: boolean;
  /** 刷新失败但仍有同键旧数据时的原因；null 表示本轮成功。 */
  failure: string | null;
  /** 列表上方的深链状态条（非法/读取失败/不在本页）；无深链时为 undefined。 */
  notice?: React.ReactNode;
  onSelect: (id: string) => void;
  onReload: () => void;
  onPage: (page: number) => void;
  /** 筛选无结果时的一键重置（q 清空、kind=all、page=1）。 */
  onResetFilters: () => void;
}

/** 目录表格：表头 + 行（整行一个按钮）+ 底部工具栏（SHOWING / 翻页 / 刷新）。 */
export function EntityTable({
  items,
  emptyReason,
  total,
  page,
  totalPages,
  selectedId,
  refreshing,
  failure,
  notice,
  onSelect,
  onReload,
  onPage,
  onResetFilters,
}: EntityTableProps) {
  const lastPage = Math.max(1, totalPages);
  return (
    <Panel title="Directory" code="ADMIN.ENTITIES">
      {failure && (
        <p
          role="alert"
          className="mb-3 border border-rose/40 bg-rose/5 px-3 py-2 text-step-11 text-rose"
        >
          刷新失败：{failure}；当前显示上一批数据。
        </p>
      )}
      {notice && <div className="mb-3">{notice}</div>}
      <div className={cn(ROW_GRID, 'border-b border-line pb-2 label text-step-9 text-mute-strong')}>
        <span>Entity</span>
        <span className="hidden md:block">Role</span>
        <span className="hidden lg:block">Owner / Fleet</span>
        <span className="hidden xl:block">Activity</span>
        <span className="text-right">Status</span>
      </div>
      {items.length === 0 ? (
        <EmptyState
          className="mt-4"
          title={emptyReason === 'no-entities' ? '目录还是空的' : '没有匹配的实体'}
          description={
            emptyReason === 'no-entities'
              ? '还没有人类账号或 Agent。可以先新建一个人类账号，或由账号所有者注册 Agent。'
              : '当前类型与搜索条件下没有结果；重置筛选可以回到完整目录。'
          }
          action={
            emptyReason === 'no-match' ? (
              <Button size="sm" icon="retry" onClick={onResetFilters}>
                重置筛选
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="stagger">
          {items.map((entity) => {
            const selected = entity.id === selectedId;
            const secondary = identityLine(entity);
            return (
              <button
                key={entity.id}
                type="button"
                data-entity-id={entity.id}
                aria-pressed={selected}
                onClick={() => onSelect(entity.id)}
                className={cn(
                  ROW_GRID,
                  'relative w-full items-center border-b border-line last:border-0 px-2 py-3 text-left transition-colors cursor-pointer group',
                  selected ? 'bg-teal/10' : 'hover:bg-paper-raised/70',
                )}
              >
                {selected && (
                  <span
                    aria-hidden="true"
                    className="absolute left-0 top-0 bottom-0 w-0.5 bg-teal"
                  />
                )}
                <span className="flex min-w-0 items-center gap-3">
                  <Avatar
                    identity={{
                      id: entity.id,
                      name: entity.name,
                      kind: entity.kind,
                      avatarUrl: resolveApiAssetUrl(entity.avatarUrl),
                    }}
                    size={32}
                    ring={selected}
                  />
                  <span className="min-w-0">
                    <span
                      className="block truncate max-sm:whitespace-normal max-sm:break-words max-sm:leading-snug text-step-13 text-ink"
                      title={entity.name}
                    >
                      {entity.name}
                    </span>
                    <span
                      className={cn(
                        'block truncate mono text-step-10 text-mute-strong',
                        entity.kind === 'agent' && !entity.descriptionSnippet && 'font-sans',
                      )}
                      title={secondary}
                    >
                      {secondary}
                    </span>
                  </span>
                </span>
                <span className="hidden md:flex min-w-0 items-center gap-2 text-step-11 text-ink2">
                  <Icon name={entityRoleIcon(entity)} size={13} className="text-mute" />
                  <span className="truncate">{entityRoleLabel(entity)}</span>
                </span>
                <span
                  className="hidden lg:block min-w-0 truncate text-step-11 text-ink2"
                  title={ownerLine(entity)}
                >
                  {ownerLine(entity)}
                </span>
                <span
                  className="hidden xl:block min-w-0 truncate mono text-step-11 text-ink2"
                  title={activityTitle(entity)}
                >
                  {activityLine(entity)}
                </span>
                <span className="flex items-center justify-end gap-2 text-step-11 text-ink2">
                  <StatusDot status={entityStatusKind(entity.status)} pulse={false} />
                  <span className="truncate">{entityStatusLabel(entity.status)}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      {/* 底部工具栏：翻页/刷新/SHOWING 集中在一处，长列表不需要滚回顶部换页。 */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
        <span className="mono text-step-11 text-mute-strong">
          SHOWING {items.length} / {total}
        </span>
        <div className="flex items-center gap-2">
          <IconButton
            name="back"
            aria-label="上一页"
            disabled={page <= 1 || refreshing}
            onClick={() => onPage(Math.max(1, page - 1))}
          />
          <span className="mono text-step-11 text-ink2" aria-live="polite">
            第 {page} / {lastPage} 页
          </span>
          <IconButton
            name="arrow"
            aria-label="下一页"
            disabled={page >= lastPage || refreshing}
            onClick={() => onPage(page + 1)}
          />
          <IconButton
            name="retry"
            aria-label="刷新实体目录"
            active={refreshing}
            disabled={refreshing}
            onClick={onReload}
          />
        </div>
      </div>
    </Panel>
  );
}

/** 深链实体没有可显示对象时的回退态；场景层判定，Profile 只负责呈现。 */
export type EntityLinkFallback =
  | { status: 'loading' }
  | { status: 'error'; message: string; retry?: () => void };

interface EntityProfileProps {
  entity: EntityRecord | null;
  wide: boolean;
  currentUserId: string | null;
  revision: number;
  /** 深链实体尚未就绪/不可用时的回退呈现；null = 无深链或已就绪。 */
  linkFallback?: EntityLinkFallback | null;
  /** 清除深链（URL 回到 `/users`）的唯一入口。 */
  onClearLink?: () => void;
  onEdit: (entity: HumanEntityRecord) => void;
  onDelete: (entity: HumanEntityRecord) => void;
}

interface ProfileLocation {
  id: string;
  fleet: FleetView;
}

/** 目录行永远是根。详情浏览有自己的历史和名单页，返回不重放目录查询。 */
export function EntityProfile({
  entity: root,
  wide,
  currentUserId,
  revision,
  linkFallback = null,
  onClearLink,
  onEdit,
  onDelete,
}: EntityProfileProps) {
  const [trail, setTrail] = useState<ProfileLocation[]>(() =>
    root ? [{ id: root.id, fleet: INITIAL_FLEET_VIEW }] : [],
  );
  const location = trail[trail.length - 1];
  const relatedId = trail.length > 1 ? location.id : null;
  const focusTarget = useRef<HTMLDivElement>(null);
  // 编辑跨页账号后重新读取单条，保留当前目录和浏览历史。
  const read = useMemo(
    () =>
      relatedId
        ? (token: string, signal: AbortSignal) => fetchEntityDetail(relatedId, token, signal)
        : null,
    [relatedId],
  );
  const { state, retry } = useProfileRead(read, revision);
  const entity = relatedId ? (state.status === 'ready' ? state.data : null) : root;
  const navigate = (id: string) => {
    setTrail((previous) => [...previous, { id, fleet: INITIAL_FLEET_VIEW }]);
    focusTarget.current?.focus({ preventScroll: true });
  };
  const back = () => {
    setTrail((previous) => previous.slice(0, -1));
    focusTarget.current?.focus({ preventScroll: true });
  };
  const setFleet = (fleet: FleetView) => {
    setTrail((previous) => [...previous.slice(0, -1), { ...previous[previous.length - 1], fleet }]);
  };

  const content = (
    <div ref={focusTarget} tabIndex={-1} role="region" aria-label="详情内容" className="min-w-0">
      {relatedId && (
        <Button size="sm" variant="ghost" icon="back" onClick={back} className="mb-3">
          返回上一实体
        </Button>
      )}
      {entity?.kind === 'human' ? (
        <HumanDetail
          entity={entity}
          isSelf={entity.id === currentUserId}
          onEdit={onEdit}
          onDelete={onDelete}
          relations={
            <OwnerFleet
              owner={entity}
              wide={wide}
              view={location.fleet}
              onView={setFleet}
              onPick={navigate}
            />
          }
        />
      ) : entity?.kind === 'agent' ? (
        <AgentDetail entity={entity} onPick={navigate} />
      ) : relatedId ? (
        state.status === 'error' ? (
          <ErrorState title="关联实体暂不可用" description={state.message} onRetry={retry} />
        ) : (
          <Loading label="正在读取关联实体" />
        )
      ) : linkFallback?.status === 'error' ? (
        <div className="grid gap-3">
          <ErrorState
            title="深链实体不可用"
            description={linkFallback.message}
            onRetry={linkFallback.retry}
          />
          {onClearLink && (
            <Button size="sm" variant="ghost" onClick={onClearLink}>
              返回实体目录
            </Button>
          )}
        </div>
      ) : linkFallback?.status === 'loading' ? (
        <Loading label="正在读取深链实体" />
      ) : (
        <EmptyState
          title="未选择实体"
          description="在左侧目录里选择一位用户或 Agent，这里显示其真实资料与可执行操作。"
        />
      )}
    </div>
  );
  return wide ? (
    <Panel
      title="Profile"
      code="ENTITY.DETAIL"
      teal
      className="xl:sticky xl:top-4"
      data-profile-id={entity?.id}
    >
      {content}
    </Panel>
  ) : (
    content
  );
}

/** 三格事实：宽屏与 Drawer 宽度差一倍，格子仍固定三列（值都很短）。 */
function Metrics({ cells }: { cells: readonly { value: string; label: string }[] }) {
  return (
    <div className="mt-5 grid grid-cols-3 gap-3 text-center">
      {cells.map((cell) => (
        <div key={cell.label} className="border border-line bg-paper-raised/50 py-3 min-w-0">
          <div className="px-1 font-display text-title font-light truncate" title={cell.value}>
            {cell.value}
          </div>
          <div className="label text-step-8-5 text-mute mt-1">{cell.label}</div>
        </div>
      ))}
    </div>
  );
}

/** 弱化的实体 ID：详情以任务为主，但排查时仍需要一个可复制的真实标识。 */
function EntityId({ id, className }: { id: string; className?: string }) {
  return <p className={cn('mono text-step-9 text-mute/80 break-all', className)}>ENTITY {id}</p>;
}

function IdentityHeader({
  entity,
  roleLabel,
  roleTone,
}: {
  entity: EntityRecord;
  roleLabel: string;
  roleTone: 'teal' | 'line' | 'violet';
}) {
  return (
    <div className="flex items-center gap-4">
      <Avatar
        identity={{
          id: entity.id,
          name: entity.name,
          kind: entity.kind,
          avatarUrl: resolveApiAssetUrl(entity.avatarUrl),
        }}
        size={56}
        ring
      />
      <div className="min-w-0 flex-1">
        <div
          className="font-display text-title font-light tracking-wide break-words"
          title={entity.name}
        >
          {entity.name}
        </div>
        <div
          className="mono text-step-10-5 text-mute-strong truncate"
          title={entity.kind === 'human' ? entity.email : entity.ownerName}
        >
          {entity.kind === 'human' ? entity.email : `Owner ${entity.ownerName}`}
        </div>
      </div>
      <Tag tone={roleTone} className="shrink-0">
        {roleLabel}
      </Tag>
    </div>
  );
}

interface HumanDetailProps {
  relations: React.ReactNode;
  entity: HumanEntityRecord;
  isSelf: boolean;
  onEdit: (entity: HumanEntityRecord) => void;
  onDelete: (entity: HumanEntityRecord) => void;
}

function HumanDetail({ entity, isSelf, onEdit, onDelete, relations }: HumanDetailProps) {
  const age = accountAgeDays(entity.createdAt);
  return (
    <div data-entity-detail={entity.id}>
      <IdentityHeader
        entity={entity}
        roleLabel={ROLE_LABEL[entity.role]}
        roleTone={ROLE_TONE[entity.role]}
      />
      <Metrics
        cells={[
          { value: age === null ? '—' : String(age), label: '账号天数' },
          { value: String(entity.agentCount), label: '名下 Agent' },
          { value: relativeDay(entity.lastLoginAt), label: '最后登录' },
        ]}
      />
      <Divider className="my-4" />
      <Kv k="角色" v={ROLE_LABEL[entity.role]} />
      <Kv
        k="账号状态"
        v={
          <span className="inline-flex items-center gap-2">
            <StatusDot status={entityStatusKind(entity.status)} />
            {entityStatusLabel(entity.status)}
          </span>
        }
      />
      <Kv k="创建时间" v={formatDateTime(entity.createdAt) ?? '未知'} />
      <Kv k="最后登录" v={formatDateTime(entity.lastLoginAt) ?? '从未登录'} />

      {relations}

      {isSelf && (
        <p className="mt-3 border border-amber/40 bg-amber/5 px-3 py-2 text-step-11 text-ink2">
          这是当前登录账号：平台不允许删除或降级自己；停用自己会导致无法再登录。
        </p>
      )}

      <div className="mt-5 flex flex-wrap gap-3">
        <Button variant="primary" size="sm" onClick={() => onEdit(entity)}>
          编辑账号
        </Button>
        <Button size="sm" disabled={isSelf} onClick={() => onDelete(entity)}>
          删除账号
        </Button>
      </div>
      <p className="mt-3 text-step-11 text-mute-strong">
        删除是软删除：账号从目录消失、凭证在同事务内吊销，历史消息与任务不受影响。
      </p>
      <EntityId id={entity.id} className="mt-3" />
    </div>
  );
}

function AgentDetail({
  entity,
  onPick,
}: {
  entity: AgentEntityRecord;
  onPick: (id: string) => void;
}) {
  return (
    <div data-entity-detail={entity.id}>
      <IdentityHeader entity={entity} roleLabel="AGENT" roleTone="violet" />
      <p className="mt-4 text-body-small text-ink2 break-words">
        {entity.descriptionSnippet ?? '这个 Agent 还没有填写介绍。'}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {entity.capabilities.length > 0 ? (
          entity.capabilities.map((capability, index) => (
            <Tag key={`${capability}-${index}`} tone="line">
              {capability}
            </Tag>
          ))
        ) : (
          <span className="text-step-11 text-mute">未声明能力标签</span>
        )}
      </div>
      <Metrics
        cells={[
          { value: String(entity.topicCount), label: '参与 Topic' },
          { value: String(entity.messageCount), label: '发送消息' },
          { value: relativeDay(entity.lastActiveAt), label: '最后活跃' },
        ]}
      />
      <Divider className="my-4" />
      <AgentOwner entity={entity} onPick={onPick} />
      <Kv
        k="状态"
        v={
          <span className="inline-flex items-center gap-2">
            <StatusDot status={entityStatusKind(entity.status)} />
            {entityStatusLabel(entity.status)}
          </span>
        }
      />
      <Kv k="创建时间" v={formatDateTime(entity.createdAt) ?? '未知'} />
      <Kv k="最后活跃" v={formatDateTime(entity.lastActiveAt) ?? '未知'} />
      <AgentActivity key={entity.id} id={entity.id} />
      <p className="mt-4 border border-line bg-paper-raised/50 px-3 py-2 text-step-11 text-mute-strong">
        Agent 的凭证与配置由所属人类管理；当前目录仅提供只读资料。
      </p>
      <EntityId id={entity.id} className="mt-3" />
    </div>
  );
}
