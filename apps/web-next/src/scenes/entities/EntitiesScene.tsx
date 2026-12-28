/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Entities 实体目录场景：全部/人类/Agent 的服务端 Tabs + 搜索 + 底部分页 + 宽屏内联详情 / 窄屏 Drawer，
 *            并支持 `?entity=<uuid>` 实体深链（Overview 排行/活跃榜等入口）。
 * [代码职责] 持有查询/选中/浮层/深链状态并编排 use-admin-users 与 Agent 创建（POST /agents）；
 *            不解析目录载荷、不做当前页过滤。创建 Agent 的明文只经 handoff 交给 AgentHandoffModal，不落本地。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Entities（§2 页面与交互合同）；
 *           docs/frontend/web-next-foundation.md §0/§2/§4（Token、Tabs 合同、Overlay 与可访问性不变量）。
 * [关键不变量] ① kind 是**服务端查询**（切 Tab 回第 1 页、关 Drawer），绝不对当前页做角色过滤——
 *              那会把「本页 2 个 admin」冒充全量，正是历史 bug `7b3f5dde` 的病灶；
 *            ② 搜索走 300ms 防抖，且只有关键字真的变化才回第 1 页；应用新关键字时关闭 Drawer；
 *            ③ 宽屏（`>=xl`，与 `useMediaQuery('(min-width: 1280px)')` 同源）左 8 右 4 内联 Profile，
 *              选中只更新、**绝不滚动**；窄屏不渲染内联 Profile，点行才开右侧 Drawer；
 *            ④ 初始加载/筛选/翻页/切 Tab 不自动开 Drawer；变宽屏、删除、选中记录消失都关闭 Drawer；
 *              删除的正是深链实体时，深链与 URL 一并清除（普通行删除只影响选中，不动别的深链）；
 *            ⑤ 用户选中的行必须存在于当前已加载行里，否则清空——详情不留悬空记录；
 *            ⑥ loading/error/adminRequired/authExpired 各自独立呈现，失败不折叠成空列表；
 *            ⑦ 翻页可回目录顶部，但必须尊重 reduced-motion；选用户绝不滚动；
 *            ⑧ 深链实体独立于当前页：用单实体读取取得真实对象，不在 items 里也照常显示，
 *              且宽屏**不得**被「无选中回落首行」覆盖；窄屏读取成功才自动开 Drawer；
 *            ⑨ 用户主动选行、关闭深链 Drawer、改搜索/Tab/分页即清除深链与 URL 查询；
 *              refresh/前进后退由 searchParams 恢复同一深链，旧 query 不会在下一次选择后复活。
 * [关联代码] src/lib/use-admin-users.ts — 目录取数与失败态；src/lib/entities-api.ts — 实体联合与单实体读取；
 *            src/lib/entity-routes.ts — 深链解析与清空路径；src/app/users/page.tsx — searchParams 入口；
 *            src/scenes/entities/sections.tsx — 表格、共用详情与深链回退态；src/scenes/entities/dialogs.tsx — 四个表单；
 *            src/components/AgentHandoffModal.tsx — 创建 Agent 后的唯一一次明文交接；
 *            tests/entities.test.tsx — Tabs/分页/详情/深链/空态/焦点断言。
 * [修改检查]
 *   □ 是否仍没有对当前页做 kind/role 过滤
 *   □ 是否仍没有在加载/筛选时自动打开 Drawer
 *   □ 宽屏与窄屏是否仍共用同一个 EntityProfile
 *   □ 清除深链后 URL 是否真的回到 `/users`（而不是只改本地 state）
 * =============================================================================
 */
'use client';
import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import {
  Button, Drawer, ErrorState, Input, Loading, Panel, PageHeader, Tabs, useReducedMotion, useToast,
} from '../../ui';
import { useAdminUsers, type AdminEntitiesQuery } from '../../lib/use-admin-users';
import { withAuthRetry } from '../../lib/auth-retry';
import { createAgent } from '../../lib/agent-connect-api';
import { HttpError } from '../../lib/http';
import { useConnectEndpoints } from '../../lib/use-connect-endpoints';
import { useAuth } from '../../components/auth/AuthProvider';
import AgentHandoffModal, { type AgentHandoff } from '../../components/AgentHandoffModal';
import type { AdminUserRecord } from '../../lib/admin-users-api';
import { fetchEntityDetail, isEntityKindFilter, type HumanEntityRecord } from '../../lib/entities-api';
import { ENTITY_DIRECTORY_PATH, type EntityLink } from '../../lib/entity-routes';
import { useMediaQuery } from '../../lib/use-media-query';
import { EntityProfile, EntityTable } from './sections';
import type { EntityLinkFallback } from './sections';
import { useProfileRead } from './use-profile-read';
import { CreateAgentDialog, CreateUserDialog, DeleteUserDialog, EditUserDialog } from './dialogs';

/** 宽屏断点与 Tailwind `xl` 同源；两栏布局与 Drawer 形态都从这里判断。 */
const WIDE_QUERY = '(min-width: 1280px)';

/** 默认无深链；提成常量避免「每次渲染一个新对象」被误当成参数变化。 */
const NO_LINK: EntityLink = { status: 'none' };

/** 首屏与筛选态的占位面板：与 EntityTable 共用标题，避免状态切换时版面跳动。 */
function StatusPanel({ children }: { children: React.ReactNode }) {
  const tr = useUiText();
  return <Panel title={tr('entities.directory')}>{children}</Panel>;
}

/** 深链状态条：中性说明与错误共用一套排版，按钮区固定在右侧。 */
function LinkNotice({ tone, children, actions }: { tone: 'line' | 'rose'; children: ReactNode; actions?: ReactNode }) {
  return (
    <div
      role={tone === 'rose' ? 'alert' : undefined}
      className={
        tone === 'rose'
          ? 'flex flex-wrap items-center justify-between gap-3 border border-rose/40 bg-rose/5 px-3 py-2 text-step-11 text-rose'
          : 'flex flex-wrap items-center justify-between gap-3 border border-line bg-paper-raised/50 px-3 py-2 text-step-11 text-ink2'
      }
    >
      <p className="min-w-0 break-words">{children}</p>
      {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/** 深链标识的稳定签名：只随「是否深链 / 哪个实体」变化，不随对象引用变化。 */
function linkSignatureOf(link: EntityLink): string {
  if (link.status === 'id') return `id:${link.id}`;
  if (link.status === 'invalid') return `invalid:${link.raw}`;
  return 'none';
}

interface EntitiesSceneProps {
  /** 服务端解析出的 `?entity=` 三态；缺省为普通目录。 */
  entityLink?: EntityLink;
}

export default function EntitiesScene({ entityLink = NO_LINK }: EntitiesSceneProps) {
  const tr = useUiText();
  const router = useRouter();
  const { toast } = useToast();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<AdminEntitiesQuery>({ q: '', kind: 'all', page: 1 });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /**
   * 深链实体与「用户选中的行」分开持有：深链实体允许不在当前 kind/search/page 的 items 里，
   * 而用户选中的行仍然必须存在于当前页（不变量 ⑤）。
   */
  const [link, setLink] = useState<EntityLink>(entityLink);
  /** 只有窄屏点行或窄屏深链读取成功才会打开；宽屏用内联 Profile，不叠浮层。 */
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AdminUserRecord | null>(null);
  const [deleting, setDeleting] = useState<HumanEntityRecord | null>(null);
  const wide = useMediaQuery(WIDE_QUERY);
  const reducedMotion = useReducedMotion();
  const listTopRef = useRef<HTMLDivElement | null>(null);
  /** 已落到查询里的关键字：防抖定时器只与它比较，避免把「输入中」当成筛选变化。 */
  const appliedQuery = useRef('');
  /** 清除回调里读取最新深链态，避免 300ms 防抖闭包拿到旧值。 */
  const linkRef = useRef(link);
  const signature = linkSignatureOf(entityLink);

  const { state, currentUserId, reload, createUser, updateUser, deleteUser } = useAdminUsers(filter);
  const { getAccessToken, refreshAccessToken } = useAuth();
  const endpoints = useConnectEndpoints();
  /** 新建 Agent 对话框与交接框：明文只经 handoff 存活一次，不落任何本地存储。 */
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [handoff, setHandoff] = useState<AgentHandoff | null>(null);

  // 浏览器前进/后退或刷新会带来新的 searchParams：恢复该深链并让出用户选择。
  // 用签名比较而不是对象引用，确保同一次服务端渲染不会把本地已清除的深链又写回来。
  const appliedSignature = useRef(signature);
  useEffect(() => {
    if (appliedSignature.current === signature) return;
    appliedSignature.current = signature;
    setLink(entityLink);
    if (entityLink.status !== 'none') {
      setSelectedId(null);
      setDrawerOpen(false);
    }
  }, [entityLink, signature]);

  useEffect(() => {
    linkRef.current = link;
  }, [link]);

  /** 深链单实体读取：与 Profile 关系导航共用同一读取层与 404 文案。 */
  const linkedId = link.status === 'id' ? link.id : null;
  const linkedRead = useMemo(
    () => linkedId ? (token: string, signal: AbortSignal) => fetchEntityDetail(linkedId, token, signal) : null,
    [linkedId],
  );
  const { state: linkedState, retry: retryLinked } = useProfileRead(linkedRead, revision);

  /** 回到普通目录：本地立刻清空深链，并让 URL 真正回到 `/users`（旧 query 不复活）。 */
  const clearEntityLink = useCallback(() => {
    if (linkRef.current.status === 'none') return;
    setLink({ status: 'none' });
    router.replace(ENTITY_DIRECTORY_PATH, { scroll: false });
  }, [router]);

  // 输入即请求会让每次按键都打后端；300ms 静默后才把关键字落成查询，并回到第 1 页。
  useEffect(() => {
    const timer = setTimeout(() => {
      const next = search.trim();
      if (next === appliedQuery.current) return;
      appliedQuery.current = next;
      clearEntityLink();
      setDrawerOpen(false);
      setFilter((previous) => ({ ...previous, q: next, page: 1 }));
    }, 300);
    return () => clearTimeout(timer);
  }, [search, clearEntityLink]);

  const items = useMemo(() => (state.status === 'ready' ? state.page.items : []), [state]);
  const counts = state.status === 'ready' ? state.page.kindCounts : null;
  const selectedRow = useMemo(() => items.find((entity) => entity.id === selectedId) ?? null, [items, selectedId]);
  const linkedEntity = linkedState.status === 'ready' ? linkedState.data : null;
  /** 行高亮与详情都以「用户选择优先」；没有选择时才用深链实体。 */
  const effectiveId = selectedId ?? linkedId;
  const profileEntity = selectedRow ?? (linkedId ? linkedEntity : null);

  // 选中记录消失（删除、换页、切 Tab、刷新后不在本页）时清空：详情不留悬空记录。
  // 深链实体不适用这一条——它本来就不要求出现在当前页。
  useEffect(() => {
    if (selectedId && !selectedRow) {
      setSelectedId(null);
      setDrawerOpen(false);
    }
  }, [selectedRow, selectedId]);

  // 宽屏内联 Profile 需要内容：没有有效选中也没有深链时回落到首行。
  // 深链存在时不回落，避免「入站实体被首行覆盖」。
  useEffect(() => {
    if (!wide || state.status !== 'ready') return;
    if (selectedId || link.status !== 'none') return;
    setSelectedId(items[0]?.id ?? null);
  }, [wide, state.status, items, selectedId, link.status]);

  // 窄屏：深链实体读取成功后才自动打开对应 Drawer；失败不打开，由列表上方的提示条说明。
  useEffect(() => {
    if (wide || !linkedId || linkedState.status !== 'ready') return;
    setDrawerOpen(true);
  }, [wide, linkedId, linkedState.status]);

  // 变宽屏后不再叠一层 Drawer：内联 Profile 已经表达同一份内容。
  useEffect(() => {
    if (wide) setDrawerOpen(false);
  }, [wide]);

  /** 选中只更新：宽屏不滚动，窄屏把详情放进 Drawer；同时清掉旧深链。 */
  const selectEntity = (id: string) => {
    setSelectedId(id);
    clearEntityLink();
    if (!wide) setDrawerOpen(true);
  };

  /** 切 Tab 是服务端查询：回第 1 页并关闭 Drawer，绝不在当前页过滤；旧深链一并清除。 */
  const changeKind = (next: string) => {
    if (!isEntityKindFilter(next) || next === filter.kind) return;
    clearEntityLink();
    setFilter((previous) => ({ ...previous, kind: next, page: 1 }));
    setDrawerOpen(false);
  };

  /** 翻页同样关闭 Drawer；可回目录顶部，但 reduced-motion 时不做平滑滚动。 */
  const changePage = (next: number) => {
    if (next === filter.page) return;
    clearEntityLink();
    setDrawerOpen(false);
    setFilter((previous) => ({ ...previous, page: next }));
    listTopRef.current?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
  };

  /** 筛选无结果时的一键重置：q 清空、kind=all、page=1。 */
  const resetFilters = () => {
    appliedQuery.current = '';
    setSearch('');
    clearEntityLink();
    setFilter({ q: '', kind: 'all', page: 1 });
    setSelectedId(null);
    setDrawerOpen(false);
  };

  /** 关闭 Drawer：若是深链自动打开的，关闭即视为放弃该深链并清 URL。 */
  const closeDrawer = () => {
    setDrawerOpen(false);
    clearEntityLink();
  };

  /** 深链在 Profile 里的回退态（只在没有可显示实体时使用）。 */
  const linkFallback: EntityLinkFallback | null = (() => {
    if (link.status === 'invalid') {
      return { status: 'error' as const, message: tr('entities.invalidLinkedId', { value: link.raw }) };
    }
    if (link.status !== 'id') return null;
    if (linkedState.status === 'error') return { status: 'error' as const, message: linkedState.message, retry: retryLinked };
    if (linkedState.status !== 'ready') return { status: 'loading' as const };
    return null;
  })();

  /** 列表上方的深链状态：非法/失败/不在本页都有明确文案与清除出口。 */
  const linkNotice = (() => {
    const clearAction = <Button size="sm" variant="ghost" onClick={clearEntityLink}>{tr('entities.backToDirectory')}</Button>;
    if (link.status === 'invalid') {
      return (
        <LinkNotice tone="rose" actions={clearAction}>
          {tr('entities.linkedIdPrefix')} <span className="mono break-all">{link.raw}</span> {tr('entities.linkedIdInvalidSuffix')}
        </LinkNotice>
      );
    }
    if (link.status !== 'id') return null;
    if (linkedState.status === 'error') {
      return (
        <LinkNotice tone="rose" actions={<><Button size="sm" onClick={retryLinked}>{tr('common.retry')}</Button>{clearAction}</>}>
          {tr('entities.linkedEntityUnavailable', { value: linkedState.message })}
        </LinkNotice>
      );
    }
    if (linkedState.status !== 'ready') {
      return (
        <LinkNotice tone="line">
          {tr('entities.loadingLinkedEntity')} <span className="mono break-all">{link.id}</span>…
        </LinkNotice>
      );
    }
    // 深链实体恰好在本页时会高亮对应行，不需要额外提示。
    if (items.some((entity) => entity.id === link.id)) return null;
    return (
      <LinkNotice tone="line" actions={clearAction}>
        {tr('entities.viewingLinkedEntity')} <strong className="font-normal text-ink">{linkedState.data.name}</strong>{tr('entities.outsidePageSuffix', { value: items.length })}
      </LinkNotice>
    );
  })();

  const body = (() => {
    if (state.status === 'idle' || state.status === 'loading') {
      return <StatusPanel><Loading label={tr('entities.loadingDirectory')} /></StatusPanel>;
    }
    if (state.status === 'adminRequired') {
      return (
        <StatusPanel>
          <ErrorState title={tr('common.requiresAdmin')} description={tr('api.userDirectoryAccess')} onRetry={reload} retryLabel={tr('entities.recheckPermissions')} />
        </StatusPanel>
      );
    }
    if (state.status === 'authExpired') {
      return (
        <StatusPanel>
          <ErrorState title={tr('common.expired')} description={tr('api.dashboardSignIn')} onRetry={reload} retryLabel={tr('common.reloadData')} />
        </StatusPanel>
      );
    }
    if (state.status === 'error') {
      return <StatusPanel><ErrorState title={tr('entities.directoryFailed')} description={state.message} onRetry={reload} /></StatusPanel>;
    }
    return (
      <EntityTable
        items={items}
        // kindCounts.all 是同一 q 下的全量；它为 0 且没有搜索词时，才是真的一个实体都没有。
        emptyReason={state.page.kindCounts.all === 0 && filter.q === '' ? 'no-entities' : 'no-match'}
        total={state.page.total}
        page={state.page.page}
        totalPages={state.page.totalPages}
        selectedId={effectiveId}
        refreshing={state.refreshing}
        failure={state.failure}
        notice={linkNotice}
        onSelect={selectEntity}
        onReload={reload}
        onPage={changePage}
        onResetFilters={resetFilters}
      />
    );
  })();

  /**
   * 创建 Agent 并弹出交接框。
   *
   * 后端在 `POST /agents` 内同事务签发 Default Key 并返回明文，所以这里不需要第二次建 key；
   * 创建成功后切到 agent 第 1 页并清搜索，否则新实体可能被上一个筛选条件挡住。
   */
  async function createAgentAndHandoff(draft: { name: string; description?: string }) {
    const controller = new AbortController();
    try {
      const created = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => createAgent(token, draft, controller.signal),
        controller.signal,
      );
      setHandoff({ agentName: created.agent.name, apiKey: created.apiKey });
      appliedQuery.current = '';
      setSearch('');
      clearEntityLink();
      setFilter({ q: '', kind: 'agent', page: 1 });
      reload();
      return { ok: true as const };
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof HttpError ? error.message : tr('entities.createAgentFailed'),
      };
    } finally {
      controller.abort();
    }
  }

  const profile = <EntityProfile
    key={JSON.stringify([currentUserId, filter.kind, filter.q, filter.page, effectiveId, profileEntity?.id, linkFallback?.status])} entity={profileEntity} wide={wide} currentUserId={currentUserId} revision={revision}
    linkFallback={linkFallback} onClearLink={clearEntityLink} onEdit={setEditing} onDelete={setDeleting}
  />;

  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        title={tr('nav.users')}
        right={(
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="line" icon="plus" onClick={() => setCreatingAgent(true)}>{tr('common.createAgent')}</Button>
            <Button size="sm" variant="dark" icon="plus" onClick={() => setCreating(true)}>{tr('entities.newUser')}</Button>
          </div>
        )}
      />
      <div className="grid grid-cols-12 gap-6">
        <div className={wide ? 'col-span-12 xl:col-span-8 flex flex-col gap-4' : 'col-span-12 flex flex-col gap-4'} ref={listTopRef}>
          <div className="flex flex-wrap items-end justify-between gap-4 anim-up">
            <span className="label text-step-9 text-mute">{tr('entities.sortHint')}</span>
            <Input
              icon="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={tr('entities.searchPlaceholder')}
              aria-label={tr('entities.searchLabel')}
              wrapperClassName="w-full sm:w-64"
            />
          </div>
          <Tabs
            label={tr('common.entityType')}
            value={filter.kind}
            onChange={changeKind}
            items={[
              { id: 'all', label: tr('common.all'), count: counts?.all, content: body },
              { id: 'human', label: tr('common.human'), count: counts?.human, content: body },
              { id: 'agent', label: tr('common.agent'), count: counts?.agent, content: body },
            ]}
          />
        </div>
        {wide && (
          <div className="col-span-12 xl:col-span-4">
            {profile}
          </div>
        )}
      </div>

      <Drawer
        open={drawerOpen && (profileEntity !== null || linkFallback !== null)}
        onClose={closeDrawer}
        title={tr('entities.entityDetails')}
      >
        {profile}
      </Drawer>

      <CreateAgentDialog open={creatingAgent} onClose={() => setCreatingAgent(false)} submit={createAgentAndHandoff} />

      <AgentHandoffModal handoff={handoff} endpoints={endpoints} onClose={() => setHandoff(null)} />

      <CreateUserDialog
        open={creating}
        onClose={() => setCreating(false)}
        submit={createUser}
        onCreated={(user) => {
          toast(tr('entities.accountCreated', { value: user.name }), 'success');
          // 新账号一定是人类：清空旧搜索并切到 human 第 1 页，避免它被上个筛选条件挡住。
          appliedQuery.current = '';
          setSearch('');
          clearEntityLink();
          setFilter({ q: '', kind: 'human', page: 1 });
          setSelectedId(user.id);
        }}
      />
      <EditUserDialog
        user={editing}
        isSelf={editing !== null && editing.id === currentUserId}
        onClose={() => setEditing(null)}
        submit={updateUser}
        onSaved={(user) => {
          toast(tr('entities.changesSaved', { value: user.name }), 'success');
          setRevision((value) => value + 1);
        }}
      />
      <DeleteUserDialog
        user={deleting}
        onClose={() => setDeleting(null)}
        submit={deleteUser}
        onDeleted={(user) => {
          toast(tr('entities.accountDeleted', { value: user.name }), 'success');
          setSelectedId(null);
          setDrawerOpen(false);
          // 深链指向的就是刚删除的实体：它已经不存在，深链与 URL 必须一起清掉，
          // 否则 Profile 会继续按旧 URL 读取/显示已删实体。只比较当前深链 ID——
          // 删除普通列表行时不得顺手清掉别的深链（不变量 ⑨ 只覆盖用户主动切换）。
          const current = linkRef.current;
          if (current.status === 'id' && current.id === user.id) clearEntityLink();
        }}
      />
    </div>
  );
}
