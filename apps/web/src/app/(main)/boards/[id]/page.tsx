/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 看板按列读取、局部错误恢复与拖拽操作反馈
 * [代码职责] 展示主资源与辅助查询，并把列分页交给本地 useBoardTaskColumns。
 * [权威文档] DocSpace Agent Chamber: docs/frontend/frontend-architecture.md §8.2–8.3、§12。
 * [关键不变量] 关闭抽屉与任务栈前进/返回共用 dirty 离开确认；丢弃不新发保存。
 *   初错不冒充空；缓存空/非空、Dialog 保留；列范围/代际隔离且页长固定100。
 *   拖拽失败在本地恢复快照；持久化前禁止重入；迟到结果不得恢复到其他范围。
 *   成功写始终失效事件所属看板；只有当前看板仍有相关列时才用当前读取范围刷新。
 *   拖拽事件同步计算并发布逻辑排序；UI 与 payload 同源，跨列 order = active 的实际下标。
 * [关联代码] components/boards/use-board-task-columns.ts；page.error-state.test.tsx。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';

import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { TaskStatus, Visibility } from '@agent-chamber/shared';
import { UserRole, BoardMemberRole, AgentStatus, ActorType } from '@/types';
import { useParams } from 'next/navigation';
import { BoardToolbar } from '@/components/boards/board-toolbar';
import { BoardTaskResults } from '@/components/boards/board-task-results';
import { SortableBoardColumn } from '@/components/boards/board-column';
import { boardTaskFilters, type BoardTaskFilters } from '@/components/boards/board-task-filters';
import {
  captureBoardScene,
  restoreBoardScene,
  taskTitleButtons,
  type BoardScene,
} from '@/components/boards/board-scene';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Api } from '@/lib/api';
import { QueryFeedback } from '@/components/ui/query-feedback';
import { useBoardTaskColumns } from '@/components/boards/use-board-task-columns';
import { taskDropPlacement } from '@/components/boards/task-drop-placement';
import { errorMessageOf, httpStatusOf } from '@/lib/error-message';
import { isCreatorOrOwner } from '@/lib/is-resource-owner';
import { MARKDOWN_CLASSES } from '@/lib/markdown-classes';
import { confirm, toast } from '@/lib/notify';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Loading } from '@/components/ui/loading';
import { EmptyState } from '@/components/ui/empty-state';
import { Sheet } from '@/components/ui/sheet';
import { useAuthStore } from '@/stores/auth.store';
import { TaskDetailPanel, type TaskWriteChange } from '@/components/tasks/task-detail-panel';
import { MembersSheet } from '@/components/members/members-sheet';
import type { MemberItem, MembersSheetLabels } from '@/components/members/types';
import {
  ArrowLeft,
  Plus,
  GripVertical,
  Lock,
  Globe,
  Flag,
  Users,
  FileText,
  BookOpen,
  Settings,
} from 'lucide-react';
import {
  DndContext,
  DragOverlay,
  closestCorners,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
  DragOverEvent,
  DragStartEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  horizontalListSortingStrategy,
} from '@dnd-kit/sortable';
import type { BoardListSummary, TaskSummary, TaskDetail, Agent } from '@/types';
// 任务卡视觉映射与徽章行（统一批 B 抽取自本页：SortableTask/DragOverlay 共用，独立可测）
import { TaskCardBadges, statusStyles } from '@/components/tasks/task-card-badges';
// 里程碑管理弹窗（前端债包批次 4 子项 2 commit 5 抽取自本页：useQuery/useMutation 逻辑随组件搬移）
import { MilestoneManageDialog } from '@/components/boards/milestone-manage-dialog';

/**
 * mutation 错误统一提示（**通道分级单源 = `lib/error-message.ts`**，卡 240c74d6）：
 * 仅 4xx + 业务码透传服务端 message，其余（5xx / 断网）用调用方给的领域文案——
 * 旧写法 `|| axiosErr?.message` 在断网时会把 axios 的 'Network Error' 英文原文弹给用户。
 * 失败只通知一次，Dialog 与用户输入交由成功路径收尾。
 */
const notifyMutationError = (fallback: string) => (err: unknown) => {
  toast.error({ title: errorMessageOf(err, fallback) });
};

// ──────────────────────────────────────────────
// 任务卡视觉映射（statusStyles/statusLabelKeys/priorityColors）与 TaskCardBadges
// 已抽取至 components/tasks/task-card-badges.tsx（统一批 B）——SortableTask 与
// DragOverlay 拖拽预览共用，防配色漂移；独立文件可脱离页面重依赖单独测试。
// ──────────────────────────────────────────────

/** URL identity changes only after the existing navigation guard accepts the transition. */
function setBoardTaskUrl(taskId?: string) {
  const url = new URL(window.location.href);
  if (taskId) url.searchParams.set('taskId', taskId);
  else url.searchParams.delete('taskId');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}

// ──────────────────────────────────────────────
// BoardDetailPage — 看板详情页
// ──────────────────────────────────────────────
export default function BoardDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const queryClient = useQueryClient();
  const { user: currentUser } = useAuthStore();
  const t = useTranslations('boards');
  const tRead = useTranslations('common');
  const tGlobal = useTranslations();

  const [createListOpen, setCreateListOpen] = useState(false);
  const [newListName, setNewListName] = useState('');
  const [milestoneManageOpen, setMilestoneManageOpen] = useState(false);
  const [lists, setLists] = useState<BoardListSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const originalTaskListIdRef = useRef<string | null>(null);
  /** 抽屉内任务导航栈：点任务卡 setTaskStack([id])，点依赖链接压栈 */
  const [taskStack, setTaskStack] = useState<string[]>([]);
  /** 抽屉内面板是否有未保存修改（用于关闭 confirm 拦截） */
  const [isPanelDirty, setIsPanelDirty] = useState(false);
  /** Navigation confirmation is serialized and belongs to the committed board/stack. */
  const taskNavigationRef = useRef({ boardId: id, stack: taskStack, dirty: isPanelDirty });
  const taskNavigationPendingRef = useRef(false);
  useLayoutEffect(() => {
    taskNavigationRef.current = { boardId: id, stack: taskStack, dirty: isPanelDirty };
  }, [id, taskStack, isPanelDirty]);
  /** Closing, dependency navigation and returning all discard through the same boundary. */
  const navigateTaskStack = async (next: string[]) => {
    if (taskNavigationPendingRef.current) return;
    const current = taskNavigationRef.current;
    taskNavigationPendingRef.current = true;
    try {
      if (
        current.dirty &&
        !(await confirm({
          title: t('unsavedConfirm'),
          description: t('unsavedDescription'),
          confirmText: tGlobal('common.confirm'),
          cancelText: tGlobal('common.cancel'),
        }))
      )
        return;
      if (
        taskNavigationRef.current.boardId !== current.boardId ||
        taskNavigationRef.current.stack !== current.stack
      )
        return;
      setBoardTaskUrl(next[next.length - 1]);
      setTaskStack(next);
      setIsPanelDirty(false);
    } finally {
      taskNavigationPendingRef.current = false;
    }
  };

  const [filters, setFilters] = useState<BoardTaskFilters>({
    status: '',
    milestone: '',
    label: '',
  });
  const { status: statusFilter, milestone: milestoneFilter, label: labelFilter } = filters;
  const queryFilters = useMemo(() => boardTaskFilters(filters), [filters]);
  const filterFingerprint = JSON.stringify([id, queryFilters]);
  const [keyword, setKeyword] = useState('');
  const [searchPage, setSearchPage] = useState(1);
  const queryText = keyword.trim();
  const sceneRootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelWasOpenRef = useRef(false);
  const returnSceneRef = useRef<{
    fingerprint: string;
    query: ReturnType<typeof boardTaskFilters>;
    scene: BoardScene;
  } | null>(null);
  const returnPendingRef = useRef(false);
  const focusOriginRef = useRef<string[]>([]);
  const pendingWriteSceneRef = useRef<{
    scope: string;
    scene: BoardScene;
    ready: boolean;
    taskId: string;
  } | null>(null);
  const [sceneRevision, setSceneRevision] = useState(0);
  const [taskFeedback, setTaskFeedback] = useState('');
  const viewScope = JSON.stringify([filterFingerprint, queryText, searchPage]);
  /** Capture only DOM anchors, never a second copy of task data. */
  const changeKeyword = (value: string) => {
    if (!queryText && value.trim() && sceneRootRef.current)
      returnSceneRef.current = {
        fingerprint: filterFingerprint,
        query: queryFilters,
        scene: captureBoardScene(sceneRootRef.current),
      };
    if (queryText && !value.trim()) returnPendingRef.current = true;
    setTaskFeedback('');
    setKeyword(value);
    setSearchPage(1);
  };
  const changeFilters = (next: BoardTaskFilters) => {
    setTaskFeedback('');
    setFilters(next);
    setSearchPage(1);
  };
  /** Deep links open the shared panel without loading preceding cards. */
  useEffect(() => {
    const target = new URLSearchParams(window.location.search).get('taskId');
    setTaskStack(target ? [target] : []);
    setIsPanelDirty(false);
  }, [id]);
  useLayoutEffect(() => {
    const root = sceneRootRef.current;
    if (!root || queryText || !returnPendingRef.current) return;
    const saved = returnSceneRef.current;
    if (saved?.fingerprint === filterFingerprint) restoreBoardScene(root, saved.scene);
    else {
      root
        .querySelectorAll<HTMLElement>('[data-board-column-scroll], [data-board-scroll]')
        .forEach((node) => {
          node.scrollTop = 0;
          node.scrollLeft = 0;
        });
    }
    returnPendingRef.current = false;
    returnSceneRef.current = null;
  }, [queryText, filterFingerprint]);
  const [inviteSheetOpen, setInviteSheetOpen] = useState(false);
  /** Docs 徽章：无绑定空间时 creator/admin 可新建绑定空间 */
  const [docsDialogOpen, setDocsDialogOpen] = useState(false);
  const [docsSpaceName, setDocsSpaceName] = useState('');

  const boardQuery = useQuery({
    queryKey: ['boards', 'detail', id],
    queryFn: () => Api.boards.getById(id),
    enabled: !!id,
  });
  const { data: board, isLoading } = boardQuery;

  /** 看板图例（description）只读查看模态框（v1.47.0-dev UX 统一）：编辑入口 = 设置 Dialog */
  const [descModalOpen, setDescModalOpen] = useState(false);

  /** 看板设置 Dialog（v1.47.0-dev UX 统一，对齐 DocSpace 空间设置）：name + description（图例）+ visibility（结构字段） */
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsForm, setSettingsForm] = useState({
    name: '',
    description: '',
    /**
     * 打开 Dialog 时快照的 descriptionHash：保存只认这份快照。
     * 若期间外部窄写更新了看板，board query 回填的是新 hash；用"旧表单正文 + 新 hash"
     * 会静默覆盖外部修改，因此提交时必须用旧 hash → 后端 409，由用户重读后再改。
     */
    descriptionHash: '',
    visibility: Visibility.PRIVATE,
  });

  /** 打开设置 Dialog 并预填当前值（canManage 内容字段；结构字段仅 creator/admin 可编辑） */
  const openSettings = useCallback(() => {
    if (!board) return;
    setSettingsForm({
      name: board.name,
      description: board.description ?? '',
      descriptionHash: board.descriptionHash,
      visibility: board.visibility === Visibility.OPEN ? Visibility.OPEN : Visibility.PRIVATE,
    });
    setSettingsOpen(true);
  }, [board]);

  /** 绑定本看板的文档空间（头部 Docs 徽章用） */
  const spacesQuery = useQuery({
    queryKey: ['docs', 'spaces', 'board', id],
    queryFn: () => Api.docs.listSpaces({ boardId: id, pageSize: 10 }),
    enabled: !!id,
  });
  const { data: boardSpacesData } = spacesQuery;
  const linkedSpace = boardSpacesData?.items?.[0];

  const createSpaceMutation = useMutation({
    mutationFn: (name: string) => Api.docs.createSpace({ name, boardId: id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['docs', 'spaces', 'board', id] });
      void queryClient.invalidateQueries({ queryKey: ['docs', 'spaces'] });
      setDocsDialogOpen(false);
      setDocsSpaceName('');
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('docs.createFailed')) }),
  });

  const agentsQuery = useQuery({
    queryKey: ['agents', 'list'],
    // listAll 循环翻页拉全：单页 pageSize:100 在 >100 个 agent 时静默丢数据（评审 M-e）
    queryFn: () => Api.agents.listAll(),
  });
  const { data: agentsData } = agentsQuery;

  /** v1.37 owner 代理：我的 agent id 集合（agent 创建的 board 视同我创建） */
  const myAgentIds = useMemo(() => (agentsData ?? []).map((a) => a.id), [agentsData]);

  /**
   * 管理权（v1.46 D9，对齐 docs/[id] canManage）：admin | creator（含 owner 代理）|
   * editor 成员（BoardMember 字段是 id/role，非 actorId——注意 board.members 投影形状）。
   * canManage 决定图例模态框的编辑能力（查看态人人可开，编辑态仅 canManage）。
   */
  const canManage =
    !!currentUser &&
    (currentUser.role === UserRole.ADMIN ||
      isCreatorOrOwner(board?.creatorId, currentUser.id, myAgentIds) ||
      board?.members?.some((m) => m.id === currentUser.id && m.role === BoardMemberRole.EDITOR));

  /**
   * 结构字段门控（v1.47.0-dev，对齐 DocSpace isOwnerLike）：admin | creator（含 owner 代理）——
   * editor 不包含（结构字段 creator-only，与 PATCH /boards 后端分权一致）。
   * canManage 管内容字段（name/description），isBoardOwnerLike 管结构字段（visibility）。
   */
  const isBoardOwnerLike = useMemo(
    () =>
      !!currentUser &&
      (currentUser.role === UserRole.ADMIN ||
        isCreatorOrOwner(board?.creatorId, currentUser.id, myAgentIds)),
    [currentUser, board?.creatorId, myAgentIds],
  );

  /** 设置保存 mutation（v1.47.0-dev）：name + description + visibility（仅 owner-like 发）一次提交；description 清空发 ''（UpdateBoardDto 无 MinLength，'' 合法） */
  const updateBoardSettingsMutation = useMutation({
    mutationFn: (payload: {
      name: string;
      description: string;
      expectedDescriptionHash?: string;
      visibility?: Visibility;
    }) => Api.boards.update(id, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', id] });
      void queryClient.invalidateQueries({ queryKey: ['boards', 'list'] });
      setSettingsOpen(false);
    },
    onError: notifyMutationError(t('legend.saveError')),
  });

  const activeAgents = (agentsData ?? []).filter((a) => a.status === AgentStatus.ACTIVE);

  const milestonesQuery = useQuery({
    queryKey: ['milestones', 'list', board?.id],
    queryFn: () => Api.tasks.getMilestones({ boardId: board!.id!, pageSize: 100 }),
    enabled: !!board?.id,
  });
  const { data: milestonesData } = milestonesQuery;

  // 从 board detail 初始化 lists（board detail 不再携带 tasks）
  useEffect(() => {
    if (board?.lists && !activeId && !dragPendingRef.current) {
      setLists(board.lists);
    }
  }, [board?.lists, activeId]);

  /** Only lists belonging to the resolved board may initiate a read after navigation. */
  const currentListIds =
    board?.id === id
      ? lists
          .filter((list) => board.lists.some((current) => current.id === list.id))
          .map((list) => list.id)
      : [];
  // Keep the one hidden Board window while search owns the visible predicates. On exit the
  // shared selection either matches this scene or starts its new column scope at page one.
  const columnQuery =
    queryText && returnSceneRef.current ? returnSceneRef.current.query : queryFilters;
  const columnReads = useBoardTaskColumns(id, currentListIds, columnQuery);
  const listTasks = columnReads.tasks;
  const listPagination = columnReads.pagination;
  const tasksLoading = Object.values(columnReads.pending).some(Boolean);

  const allLabels = board?.taskLabels ?? [];
  const filteredTasks = listTasks;
  const searchQuery = useQuery({
    queryKey: ['boards', 'task-search', id, queryFilters, queryText, searchPage],
    queryFn: () =>
      Api.tasks.list({
        boardId: id,
        ...queryFilters,
        q: queryText,
        page: searchPage,
        pageSize: 100,
      }),
    enabled: board?.id === id && !!queryText,
  });
  /** Removing the final row of the last result page returns to the nearest remaining page. */
  useEffect(() => {
    if (queryText && searchQuery.data && searchPage > Math.max(1, searchQuery.data.totalPages))
      setSearchPage(Math.max(1, searchQuery.data.totalPages));
  }, [queryText, searchPage, searchQuery.data]);
  /** Latest committed owner is used by a successful write that outlives its original editor. */
  const viewRef = useRef({
    id,
    listIds: currentListIds,
    refresh: columnReads.refresh,
    viewScope,
    queryText,
    searchQuery,
  });
  useLayoutEffect(() => {
    viewRef.current = {
      id,
      listIds: currentListIds,
      refresh: columnReads.refresh,
      viewScope,
      queryText,
      searchQuery,
    };
  });
  useLayoutEffect(() => {
    const pending = pendingWriteSceneRef.current;
    if (!pending?.ready || !sceneRootRef.current) return;
    if (pending.scope === viewScope) {
      restoreBoardScene(sceneRootRef.current, pending.scene);
      const buttons = taskTitleButtons(sceneRootRef.current);
      if (
        focusOriginRef.current.length &&
        (!taskNavigationRef.current.stack.length ||
          taskNavigationRef.current.stack[taskNavigationRef.current.stack.length - 1] ===
            pending.taskId) &&
        !buttons.some((button) => button.dataset.taskTitle === focusOriginRef.current[0])
      )
        setTaskFeedback(t('search.leftResults'));
      if (!taskNavigationRef.current.stack.length && focusOriginRef.current.length) {
        const target = focusOriginRef.current
          .map((taskId) => buttons.find((button) => button.dataset.taskTitle === taskId))
          .find(Boolean);
        (
          target ??
          sceneRootRef.current.querySelector<HTMLElement>('[data-task-results]') ??
          sceneRootRef.current
        ).focus({ preventScroll: true });
      }
    }
    pendingWriteSceneRef.current = null;
  }, [sceneRevision, viewScope, t]);
  /** Successful writes revalidate only their actual owners; UI draft handling remains in the panel. */
  const handleTaskChanged = async (change: TaskWriteChange) => {
    const boardIds = Array.from(
      new Set(
        [change.before?.boardId, change.after?.boardId].filter((value): value is string => !!value),
      ),
    );
    // Mark frozen owners stale even when the user has navigated away from the original Board.
    boardIds.forEach((boardId) => {
      if (
        change.labelsChanged ||
        change.kind === 'delete' ||
        change.before.listId !== change.after?.listId ||
        boardId !== viewRef.current.id
      )
        void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', boardId] });
      void queryClient.invalidateQueries({
        queryKey: ['boards', 'task-search', boardId],
        refetchType: 'none',
      });
    });
    const current = viewRef.current;
    const broad = ['dependency', 'blockingState', 'delete'].includes(change.kind);
    if (current.id !== id || (!broad && !boardIds.includes(current.id))) return;
    const owners = broad
      ? current.listIds
      : [change.before, change.after]
          .filter((owner) => owner?.boardId === current.id)
          .map((owner) => owner!.listId)
          .filter((listId): listId is string => !!listId);
    const scene = sceneRootRef.current
      ? {
          scope: current.viewScope,
          taskId: change.taskId,
          scene: captureBoardScene(sceneRootRef.current),
          ready: false,
        }
      : null;
    pendingWriteSceneRef.current = scene;
    await Promise.all(
      Array.from(new Set(owners))
        .filter((listId) => current.listIds.includes(listId))
        .map((listId) => current.refresh(listId)),
    );
    if (viewRef.current.viewScope === current.viewScope && current.queryText)
      await current.searchQuery.refetch();
    const pending = pendingWriteSceneRef.current;
    if (pending && pending === scene && pending.scope === current.viewScope) {
      pending.ready = true;
      setSceneRevision((value) => value + 1);
    }
    if (
      change.kind === 'delete' &&
      taskNavigationRef.current.stack[taskNavigationRef.current.stack.length - 1] === change.taskId
    ) {
      setBoardTaskUrl();
      setIsPanelDirty(false);
      setTaskStack([]);
    }
  };
  const openTask = (taskId: string) => {
    if (taskNavigationRef.current.stack.length === 0 && sceneRootRef.current) {
      const buttons = taskTitleButtons(sceneRootRef.current);
      const index = buttons.findIndex((button) => button.dataset.taskTitle === taskId);
      focusOriginRef.current = [
        taskId,
        buttons[index + 1]?.dataset.taskTitle,
        buttons[index - 1]?.dataset.taskTitle,
      ].filter((value): value is string => !!value);
    }
    void navigateTaskStack([taskId]);
  };
  useLayoutEffect(() => {
    if (taskStack.length) {
      panelWasOpenRef.current = true;
      panelRef.current?.focus({ preventScroll: true });
      return;
    }
    const root = sceneRootRef.current;
    if (!root || !panelWasOpenRef.current) return;
    panelWasOpenRef.current = false;
    const buttons = taskTitleButtons(root);
    const target = focusOriginRef.current
      .map((taskId) => buttons.find((button) => button.dataset.taskTitle === taskId))
      .find(Boolean);
    (target ?? root.querySelector<HTMLElement>('[data-task-results]') ?? root).focus({
      preventScroll: true,
    });
  }, [taskStack, board?.id]);

  // 用于拖拽的 working state：list 元数据 + 过滤后的 tasks
  const [workingLists, setWorkingLists] = useState<
    { list: BoardListSummary; tasks: TaskSummary[] }[]
  >([]);
  /** Event-time logical order; old sensor callbacks must not serialize an earlier render. */
  const workingListsRef = useRef(workingLists);
  // Canonical reads publish only after commit; speculative renders cannot replace a live order.
  useLayoutEffect(() => {
    workingListsRef.current = workingLists;
  }, [workingLists]);

  /** Publish one computed order to both subsequent sensor events and the rendered preview. */
  const publishWorkingLists = (next: typeof workingLists) => {
    workingListsRef.current = next;
    setWorkingLists(next);
  };

  /** One drag transaction owns its snapshot until persistence completes. */
  const [dragPending, setDragPending] = useState(false);
  /** The ref also blocks a second sensor event before React has rendered pending state. */
  const dragPendingRef = useRef(false);
  const dragScope = JSON.stringify([id, statusFilter, milestoneFilter, labelFilter]);
  const dragScopeRef = useRef({
    scope: dragScope,
    boardId: id,
    listIds: currentListIds,
    refresh: columnReads.refresh,
  });
  const dragSnapshotRef = useRef<{
    /** Board plus server/local filters that own these displayed positions. */
    scope: string;
    /** List order before the gesture. */
    lists: typeof lists;
    /** Filtered task positions before the gesture. */
    workingLists: typeof workingLists;
  } | null>(null);

  // Publish only committed ranges/readers: an abandoned Suspense render cannot cancel a gesture.
  // Reader ownership also matters after a successful write outlives its original filter.
  useLayoutEffect(() => {
    const previousScope = dragScopeRef.current.scope;
    dragScopeRef.current = {
      scope: dragScope,
      boardId: id,
      listIds: currentListIds,
      refresh: columnReads.refresh,
    };
    if (previousScope === dragScope) return;
    dragSnapshotRef.current = null;
    dragPendingRef.current = false;
    setDragPending(false);
    setActiveId(null);
  });

  /** A stale completion cannot consume the snapshot belonging to a newer drag or range. */
  const ownsDrag = (snapshot: typeof dragSnapshotRef.current | undefined) =>
    !!snapshot &&
    snapshot === dragSnapshotRef.current &&
    snapshot.scope === dragScopeRef.current.scope;

  /** Restore actual local order even if invalidation shares the old object or its read fails. */
  const finishDrag = (snapshot: typeof dragSnapshotRef.current | undefined, restore: boolean) => {
    if (!ownsDrag(snapshot)) return false;
    if (restore && snapshot) {
      setLists(snapshot.lists);
      publishWorkingLists(snapshot.workingLists);
    }
    dragSnapshotRef.current = null;
    dragPendingRef.current = false;
    setDragPending(false);
    return true;
  };

  useEffect(() => {
    if (activeId || dragPending) return;
    setWorkingLists(
      lists.map((list) => ({
        list,
        tasks: filteredTasks[list.id] || [],
      })),
    );
  }, [lists, filteredTasks, activeId, dragPending]);

  /** Refresh invalidates an older append for the same column, even within the same filter range. */
  const refetchListTasks = columnReads.refresh;
  const loadMoreTasks = columnReads.loadMore;

  const createListMutation = useMutation({
    mutationFn: (name: string) => Api.boards.createList(id, { name }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', id] });
      setCreateListOpen(false);
      setNewListName('');
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('list.createFailed')) }),
  });

  /** 邀请 Agent 加入看板（R2 Promise 契约：页面层 allSettled 循环调用；
      选择集已移交 MembersSheet 内部管理，onSuccess 只负责刷新详情） */
  const inviteAgentMutation = useMutation({
    mutationFn: (agentId: string) => Api.boards.inviteAgent(id, { agentId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', id] });
    },
  });

  const uninviteAgentMutation = useMutation({
    mutationFn: (agentId: string) => Api.boards.uninviteAgent(id, { agentId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', id] });
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('members.actionFailed')) }),
  });

  const addEditorMutation = useMutation({
    mutationFn: (agentId: string) => Api.boards.addEditor(id, { agentId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', id] });
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('members.actionFailed')) }),
  });

  const removeEditorMutation = useMutation({
    mutationFn: (agentId: string) => Api.boards.removeEditor(id, { agentId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', id] });
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('members.actionFailed')) }),
  });

  // ── MembersSheet 数据装配（批次 C2：内联成员 Sheet → 共享组件；页面层负责
  //    DTO → MemberItem 映射与权限 gate，组件纯受控不感知业务）──

  /** 成员管理权限闸（照抄旧内联 Sheet 各 section 的 gate：平台 admin ｜ 看板
   *  创建者/owner 代理——体验层闸，后端同样 403；与页面级 canManage（内容管理，
   *  含 editor 成员）区分，勿混用） */
  const canManageMembers =
    currentUser?.role === UserRole.ADMIN ||
    isCreatorOrOwner(board?.creatorId, currentUser?.id, myAgentIds);

  /** 活跃成员 → MemberItem（board.members 已按 DTO 投影：id/name/type/role；
   *  行级移除排除照抄旧 UI——所有行（含自己/创建者）都显示操作入口，不设
   *  canRemove（缺省跟随 capabilities.remove），创建者行由后端 409 守卫兜底
   *  （既存行为，重构不改行为）） */
  const memberItems = useMemo((): MemberItem[] => {
    if (!board) return [];
    return (board.members ?? []).map((m) => ({
      actorId: m.id,
      name: m.name,
      actorType: m.type,
      role: m.role,
      avatarUrl: m.avatarUrl ?? undefined,
      // 已删除信号透传（统一批 B）：软删 actor 带 deletedAt → member-row 灰化+badge
      deletedAt: m.deletedAt ?? null,
      status: 'active',
    }));
  }, [board]);

  /** 可邀请 agent 候选（照抄旧「添加邀请」checkbox 列表：全量 active agent 排除
   *  现有成员；board 无 invited 概念，无需兜底集合） */
  const candidateItems = useMemo((): MemberItem[] => {
    if (!board) return [];
    const memberIds = new Set((board.members ?? []).map((m) => m.id));
    return (agentsData ?? [])
      .filter((a: Agent) => a.status === AgentStatus.ACTIVE && !memberIds.has(a.id))
      .map((a) => ({
        actorId: a.id,
        name: a.name,
        actorType: 'agent',
        role: 'member',
        avatarUrl: a.avatarUrl ?? undefined,
        status: 'active',
      }));
  }, [board, agentsData]);

  /** member id → role 索引（移除分发按角色路由：editor → removeEditor /
   *  member → uninviteAgent，照抄旧 UI 行内判断） */
  const memberRoleById = useMemo(() => {
    const map = new Map<string, string>();
    (board?.members ?? []).forEach((m) => map.set(m.id, m.role));
    return map;
  }, [board]);

  /** 差异化文案：复用页面现有 boards.members.* key（title/角色/类别） */
  const memberLabels: MembersSheetLabels = {
    title: t('members.title'),
    roleLabels: {
      editor: t('members.editor'),
      member: t('members.member'),
    },
    typeLabels: {
      human: t('members.human'),
      agent: t('members.agent'),
    },
  };

  /** R2 邀请提交（Promise 契约）：mutateAsync 循环 + allSettled——全成功 resolve
   *  （组件切回主视图并清空选择）；任一失败 reject（组件留在邀请视图保留选择）+
   *  失败汇总 toast（成功 N / 失败 M）。board 无人类候选，kind 恒为 'agent'，
   *  非 agent 防御性短路（不 resolve 也不 reject） */
  const handleInvite = async (actorIds: string[], kind: 'agent' | 'human') => {
    if (kind !== ActorType.AGENT) return;
    const results = await Promise.allSettled(
      actorIds.map((actorId) => inviteAgentMutation.mutateAsync(actorId)),
    );
    // eslint-disable-next-line rulesdir/no-magic-string-compare -- PromiseSettledResult 内置状态（'fulfilled'|'rejected'），非圆桌权限请求状态
    const failed = results.filter((r) => r.status === 'rejected').length;
    const succeeded = results.length - failed;
    if (failed > 0) {
      toast.error({
        title: t('members.inviteFailed', { succeeded, failed }),
      });
      throw new Error(`invite agent partial failure: ${failed}/${results.length}`);
    }
  };

  /** 移除活跃成员（组件 AlertDialog 确认后回调）：照抄旧 UI 按角色分发——
   *  editor 行 → removeEditor（后端语义 = 完全移除）；member 行 → uninviteAgent */
  const handleRemoveMember = (actorId: string) => {
    if (memberRoleById.get(actorId) === BoardMemberRole.EDITOR) {
      removeEditorMutation.mutate(actorId);
    } else {
      uninviteAgentMutation.mutate(actorId);
    }
  };

  /** 升降级（主脑裁决 A）：board 仅单向升级 member → editor（addEditor）；
   *  editor → member 降级后端无 demote 端点（removeEditor = 完全移除非降级），
   *  故 changeRole 配置只含 fromRole='member' 一项，此回调只接 'editor' */
  const handleChangeRole = (actorId: string, newRole: string) => {
    if (newRole === BoardMemberRole.EDITOR) {
      addEditorMutation.mutate(actorId);
    }
  };

  const reorderListsMutation = useMutation({
    mutationFn: ({
      boardId,
      lists,
    }: {
      /** Event-time board owner; never forwarded as an extra API field. */
      boardId: string;
      lists: { id: string; position: number }[];
    }) => Api.boards.reorderLists(boardId, { lists }),
    onMutate: () => dragSnapshotRef.current,
    onSuccess: (_, { boardId }, snapshot) => {
      finishDrag(snapshot, false);
      // A successful server write must invalidate its owner even after the local snapshot expires.
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', boardId] });
    },
    onError: (err, _, snapshot) => {
      if (finishDrag(snapshot, true))
        toast.error({ title: errorMessageOf(err, t('list.reorderFailed')) });
    },
  });

  const moveTaskMutation = useMutation({
    mutationFn: ({
      taskId,
      placement,
    }: {
      /** Event-time board owner survives late completion after navigation. */
      boardId: string;
      taskId: string;
      listId: string;
      placement: Parameters<typeof Api.tasks.move>[1];
      sourceListId?: string;
    }) => Api.tasks.move(taskId, placement),
    onMutate: () => dragSnapshotRef.current,
    onSuccess: (_, { boardId, listId, sourceListId }, snapshot) => {
      finishDrag(snapshot, false);
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', boardId] });
      const current = dragScopeRef.current;
      if (current.boardId !== boardId) return;
      // Refresh only columns still displayed by the committed view, using its current status range.
      for (const target of new Set([listId, sourceListId])) {
        if (target && current.listIds.includes(target)) void current.refresh(target);
      }
    },
    onError: (err, _, snapshot) => {
      if (finishDrag(snapshot, true))
        toast.error({ title: errorMessageOf(err, t('list.moveTaskFailed')) });
    },
  });

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const handleDragStart = (event: DragStartEvent) => {
    if (dragPendingRef.current || dragScopeRef.current.scope !== dragScope) return;
    const current = workingListsRef.current;
    dragSnapshotRef.current = {
      scope: dragScope,
      lists: current.map((item) => item.list),
      workingLists: current,
    };
    const activeIdValue = event.active.id as string;
    const activeType = event.active.data.current?.type as string;
    setActiveId(activeIdValue);

    // eslint-disable-next-line rulesdir/no-magic-string-compare -- dnd-kit 拖拽 data.type 标记（'task'|'column'），非 MessageType.TASK
    if (activeType === 'task') {
      const item = current.find((item) => item.tasks.some((t) => t.id === activeIdValue));
      originalTaskListIdRef.current = item?.list.id || null;
    } else {
      originalTaskListIdRef.current = null;
    }
  };

  const handleDragOver = (event: DragOverEvent) => {
    if (
      dragPendingRef.current ||
      dragScopeRef.current.scope !== dragScope ||
      !ownsDrag(dragSnapshotRef.current)
    )
      return;
    const { active, over } = event;
    if (!over) return;
    const activeIdValue = active.id as string;
    const overId = over.id as string;

    // eslint-disable-next-line rulesdir/no-magic-string-compare -- dnd-kit sensor marker, not MessageType.TASK.
    if (active.data.current?.type !== 'task' || activeIdValue === overId) return;

    const current = workingListsRef.current;
    // Sensor listId can lag a cross-column preview. Locate both cards in the logical order.
    const sourceIndex = current.findIndex((item) =>
      item.tasks.some((task) => task.id === activeIdValue),
    );
    const targetIndex = current.findIndex((item) => item.tasks.some((task) => task.id === overId));
    const targetListIndex =
      targetIndex !== -1
        ? targetIndex
        : current.findIndex((item) => item.list.id === over.data.current?.listId);
    if (sourceIndex === -1 || targetListIndex === -1) return;
    const taskIndex = current[sourceIndex].tasks.findIndex((task) => task.id === activeIdValue);
    const overTaskIndex = current[targetListIndex].tasks.findIndex((task) => task.id === overId);

    // Compute outside React's updater: an updater may run later or more than once.
    const next = current.map((item) => ({ ...item, tasks: [...item.tasks] }));
    if (sourceIndex === targetListIndex) {
      next[sourceIndex].tasks = arrayMove(
        next[sourceIndex].tasks,
        taskIndex,
        overTaskIndex === -1 ? next[sourceIndex].tasks.length - 1 : overTaskIndex,
      );
    } else {
      const [moved] = next[sourceIndex].tasks.splice(taskIndex, 1);
      const insertIndex =
        overTaskIndex !== -1 ? overTaskIndex + 1 : next[targetListIndex].tasks.length;
      next[targetListIndex].tasks.splice(insertIndex, 0, moved);
    }
    publishWorkingLists(next);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    if (
      dragPendingRef.current ||
      dragScopeRef.current.scope !== dragScope ||
      !ownsDrag(dragSnapshotRef.current)
    )
      return;
    const { active, over } = event;
    const current = workingListsRef.current;
    setActiveId(null);

    if (!over) {
      finishDrag(dragSnapshotRef.current, true);
      return;
    }

    const activeIdValue = active.id as string;
    const overId = over.id as string;
    const activeType = active.data.current?.type as string;

    if (activeType === 'column') {
      const oldIndex = current.findIndex((item) => item.list.id === activeIdValue);
      const newIndex = current.findIndex((item) => item.list.id === overId);

      if (oldIndex !== -1 && newIndex !== -1 && oldIndex !== newIndex) {
        const newLists = arrayMove(current, oldIndex, newIndex);
        publishWorkingLists(newLists);
        setLists(newLists.map((item) => item.list));
        dragPendingRef.current = true;
        setDragPending(true);
        reorderListsMutation.mutate({
          boardId: id,
          lists: newLists.map((item, i) => ({ id: item.list.id, position: i })),
        });
      }
      // eslint-disable-next-line rulesdir/no-magic-string-compare -- dnd-kit 拖拽 data.type 标记（'task'|'column'），非 MessageType.TASK
    } else if (activeType === 'task') {
      const sourceListId = originalTaskListIdRef.current;
      const targetItem = current.find((item) =>
        item.tasks.some((task) => task.id === activeIdValue),
      );
      const targetListId = targetItem?.list.id;

      if (!sourceListId || !targetListId) {
        finishDrag(dragSnapshotRef.current, true);
        return;
      }
      if (!targetItem) {
        finishDrag(dragSnapshotRef.current, true);
        return;
      }

      const tasks = targetItem.tasks || [];
      const blankColumnDrop = !tasks.some((task) => task.id === overId);
      const placement = taskDropPlacement(
        activeIdValue,
        targetListId,
        tasks.map((task) => task.id),
        blankColumnDrop,
      );
      dragPendingRef.current = true;
      setDragPending(true);
      moveTaskMutation.mutate({
        boardId: id,
        taskId: activeIdValue,
        listId: targetListId,
        placement,
        sourceListId,
      });
    } else {
    }
  };

  const handleCreateList = () => {
    if (!newListName.trim()) return;
    createListMutation.mutate(newListName);
  };

  // 拖拽预览派生（纯渲染层）：DragOverlay 只展示当前拖拽的任务卡，
  // 列拖拽时无匹配任务 → 不渲染预览；不参与任何数据流
  const activeTask = activeId
    ? workingLists.flatMap((item) => item.tasks).find((t) => t.id === activeId)
    : undefined;

  const displayedLists =
    activeId || dragPending
      ? workingLists
      : lists.map((list) => ({ list, tasks: listTasks[list.id] ?? [] }));

  if (isLoading) {
    return (
      <div className="flex h-[calc(100vh-5rem)] md:h-[calc(100vh-3rem)] items-center justify-center">
        <Loading size="lg" />
      </div>
    );
  }

  if (!board && httpStatusOf(boardQuery.error) === 404) {
    return (
      <div className="flex h-[calc(100vh-5rem)] md:h-[calc(100vh-3rem)] flex-col items-center justify-center">
        <h2 className="text-xl font-semibold">{t('notFound')}</h2>
        <Link href="/boards" className="mt-4 text-primary hover:underline">
          {t('backToList')}
        </Link>
      </div>
    );
  }

  if (!board)
    return (
      <QueryFeedback
        compact={boardQuery.data !== undefined}
        message={errorMessageOf(
          boardQuery.error,
          tRead(boardQuery.data !== undefined ? 'refreshFailed' : 'loadFailed'),
        )}
        onRetry={() => void boardQuery.refetch()}
        busy={boardQuery.isFetching}
      />
    );

  return (
    <div
      ref={sceneRootRef}
      tabIndex={-1}
      className="min-w-0 overflow-hidden outline-none flex h-[calc(100vh-5rem)] md:h-[calc(100vh-3rem)] flex-col"
    >
      {boardQuery.isError && (
        <QueryFeedback
          compact={boardQuery.data !== undefined}
          message={errorMessageOf(
            boardQuery.error,
            tRead(boardQuery.data !== undefined ? 'refreshFailed' : 'loadFailed'),
          )}
          onRetry={() => void boardQuery.refetch()}
          busy={boardQuery.isFetching}
        />
      )}
      {spacesQuery.isError && (
        <QueryFeedback
          compact={spacesQuery.data !== undefined}
          message={errorMessageOf(
            spacesQuery.error,
            tRead(spacesQuery.data !== undefined ? 'refreshFailed' : 'loadFailed'),
          )}
          onRetry={() => void spacesQuery.refetch()}
          busy={spacesQuery.isFetching}
        />
      )}
      {!inviteSheetOpen && agentsQuery.isError && (
        <QueryFeedback
          compact={agentsQuery.data !== undefined}
          message={errorMessageOf(
            agentsQuery.error,
            tRead(agentsQuery.data !== undefined ? 'refreshFailed' : 'loadFailed'),
          )}
          onRetry={() => void agentsQuery.refetch()}
          busy={agentsQuery.isFetching}
        />
      )}
      {milestonesQuery.isError && (
        <QueryFeedback
          compact={milestonesQuery.data !== undefined}
          message={errorMessageOf(
            milestonesQuery.error,
            tRead(milestonesQuery.data !== undefined ? 'refreshFailed' : 'loadFailed'),
          )}
          onRetry={() => void milestonesQuery.refetch()}
          busy={milestonesQuery.isFetching}
        />
      )}
      <BoardToolbar
        boardName={board.name}
        filters={filters}
        onFiltersChange={changeFilters}
        keyword={keyword}
        onKeywordChange={changeKeyword}
        labels={allLabels}
        milestones={milestonesData?.items}
        title={
          <div className="flex items-center gap-3 min-w-0">
            <Link href="/boards" className="shrink-0">
              <Button variant="ghost" size="sm">
                <ArrowLeft className="h-4 w-4" />
              </Button>
            </Link>
            <div className="min-w-0">
              <h1 className="text-xl sm:text-2xl font-bold flex items-center min-w-0">
                <span className="truncate">{board.name}</span>
                {board.visibility === Visibility.PRIVATE && (
                  <Badge
                    variant="outline"
                    className="ml-2 shrink-0 text-amber-300 border-amber-500/40 bg-amber-500/10"
                  >
                    <Lock className="h-3 w-3 mr-1" /> {t('visibility.private')}
                  </Badge>
                )}
                {board.visibility === Visibility.OPEN && (
                  <Badge
                    variant="outline"
                    className="ml-2 shrink-0 text-emerald-300 border-emerald-500/40 bg-emerald-500/10"
                  >
                    <Globe className="h-3 w-3 mr-1" /> {t('visibility.public')}
                  </Badge>
                )}
              </h1>
              {/*
              看板图例（description）收纳（v1.46 D9，用户拍板）：默认完全不渲染在标题下
              （可达 20000 字符的长 markdown 挤压视觉空间）；按钮点开统一模态框查看/编辑。
              canManage → 恒显示（空 description 也可点开新增）；非 canManage → 仅非空显示。
            */}
              {(canManage || board.description) && (
                <button
                  type="button"
                  onClick={() => setDescModalOpen(true)}
                  className="mt-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-primary"
                >
                  <BookOpen className="h-3.5 w-3.5" />
                  {board.description ? t('legend.view') : t('legend.add')}
                </button>
              )}
            </div>
          </div>
        }
        actions={
          <>
            {/* 看板设置（v1.47.0-dev UX 统一，对齐 DocSpace 空间设置）：name/description/visibility */}
            {canManage && (
              <Button variant="outline" size="sm" onClick={openSettings}>
                <Settings className="mr-1 h-4 w-4" />
                {t('settings.title')}
              </Button>
            )}
            {/* Docs 徽章：有绑定空间 → 名称+docCount 点击直达；无 → creator/admin 显示新建小 Dialog */}
            {linkedSpace ? (
              <Link
                href={`/docs/${linkedSpace.id}`}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-3 text-sm text-primary transition-colors hover:bg-primary/20"
                title={linkedSpace.name}
              >
                <FileText className="h-4 w-4 shrink-0" />
                <span className="max-w-[120px] truncate">{linkedSpace.name}</span>
                <span className="text-xs opacity-80">
                  {t('docs.docCount', { count: linkedSpace.docCount ?? 0 })}
                </span>
              </Link>
            ) : (
              boardSpacesData !== undefined &&
              (currentUser?.role === UserRole.ADMIN ||
                isCreatorOrOwner(board.creatorId, currentUser?.id, myAgentIds)) && (
                <Button variant="outline" size="sm" onClick={() => setDocsDialogOpen(true)}>
                  <FileText className="mr-1 h-4 w-4" />
                  {t('docs.bind')}
                </Button>
              )
            )}
            <Button variant="outline" size="sm" onClick={() => setMilestoneManageOpen(true)}>
              <Flag className="mr-1 h-4 w-4" />
              {t('milestone.button')}
            </Button>
            {(currentUser?.role === UserRole.ADMIN ||
              isCreatorOrOwner(board.creatorId, currentUser?.id, myAgentIds)) && (
              <Button variant="outline" size="sm" onClick={() => setInviteSheetOpen(true)}>
                <Users className="mr-1 h-4 w-4" />
                {(() => {
                  const total = board.members?.length || 0;
                  return total > 0
                    ? t('members.count', { count: total })
                    : t('members.permissions');
                })()}
              </Button>
            )}
            <Button size="sm" onClick={() => setCreateListOpen(true)}>
              <Plus className="mr-1 h-4 w-4" />
              {t('list.addColumn')}
            </Button>
          </>
        }
      />

      {taskFeedback && (
        <p role="status" className="mb-2 text-xs text-muted-foreground">
          {taskFeedback}
        </p>
      )}
      {queryText && (
        <BoardTaskResults
          data={searchQuery.data}
          error={searchQuery.error}
          pending={searchQuery.isFetching}
          page={searchPage}
          onPage={setSearchPage}
          onRetry={() => void searchQuery.refetch()}
          onSelect={openTask}
          onAllStatuses={() => changeFilters({ ...filters, status: 'all' })}
          onClearFilters={() => changeFilters({ status: 'all', milestone: '', label: '' })}
          listNames={Object.fromEntries(lists.map((list) => [list.id, list.name]))}
        />
      )}
      <div data-board-scroll hidden={!!queryText} className="min-h-0 flex-1 overflow-x-auto">
        <DndContext
          sensors={sensors}
          collisionDetection={closestCorners}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
          onDragCancel={() => {
            if (dragPendingRef.current || dragScopeRef.current.scope !== dragScope) return;
            setActiveId(null);
            finishDrag(dragSnapshotRef.current, true);
          }}
        >
          <SortableContext
            items={displayedLists.map((item) => item.list.id)}
            strategy={horizontalListSortingStrategy}
          >
            <div className="flex h-full gap-4 pb-4">
              {displayedLists.length > 0 ? (
                displayedLists.map((item) => (
                  <SortableBoardColumn
                    key={item.list.id}
                    list={item.list}
                    boardId={id}
                    tasks={item.tasks}
                    matchingCount={columnReads.totals[item.list.id]}
                    onSelectTask={openTask}
                    agents={activeAgents}
                    agentsAvailable={agentsData !== undefined}
                    agentsFeedback={
                      agentsQuery.isError ? (
                        <QueryFeedback
                          compact={agentsData !== undefined}
                          message={errorMessageOf(
                            agentsQuery.error,
                            tRead(agentsData !== undefined ? 'refreshFailed' : 'loadFailed'),
                          )}
                          onRetry={() => void agentsQuery.refetch()}
                          busy={agentsQuery.isFetching}
                        />
                      ) : undefined
                    }
                    allLists={lists.filter((l) => l.id !== item.list.id)}
                    onLoadMore={() => loadMoreTasks(item.list.id)}
                    hasNext={listPagination[item.list.id]?.hasNext}
                    onTaskCreated={() => refetchListTasks(item.list.id)}
                    readPending={columnReads.pending[item.list.id]}
                    feedback={
                      columnReads.errors[item.list.id] ? (
                        <QueryFeedback
                          compact={listTasks[item.list.id] !== undefined}
                          message={errorMessageOf(
                            columnReads.errors[item.list.id]!.error,
                            tRead(
                              listTasks[item.list.id] !== undefined
                                ? 'refreshFailed'
                                : 'loadFailed',
                            ),
                          )}
                          onRetry={() => void columnReads.retry(item.list.id)}
                          busy={columnReads.pending[item.list.id]}
                        />
                      ) : undefined
                    }
                  />
                ))
              ) : (
                <EmptyState title={t('list.noLists')} description={t('list.noListsDesc')} />
              )}
            </div>
          </SortableContext>
          {/* 拖拽中卡片预览：青色发光投影（shadow-glow-cyan）+ 主光色描边提亮。
              纯视觉层叠加，dnd-kit 拖拽/排序逻辑零改动；列拖拽时 activeTask 为空不渲染 */}
          <DragOverlay>
            {activeTask ? (
              <div
                className={`w-[280px] rounded-md border border-primary/50 bg-card p-3 shadow-glow-cyan ${(statusStyles[activeTask.status] || statusStyles.todo).border}`}
              >
                <div className="flex items-start gap-2">
                  <GripVertical className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="flex-1 min-w-0">
                    <p
                      className={`text-sm font-medium truncate ${activeTask.status === TaskStatus.DONE || activeTask.status === TaskStatus.ARCHIVED ? 'line-through text-muted-foreground' : ''}`}
                    >
                      {activeTask.title}
                    </p>
                    <TaskCardBadges task={activeTask} hasBlockers={activeTask.hasBlockers} />
                  </div>
                </div>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      </div>

      {/* 任务详情右侧 Sheet 抽屉 */}
      <Sheet
        ariaLabel={tGlobal('tasks.tab.detail')}
        open={taskStack.length > 0}
        onOpenChange={(open) => {
          if (!open) void navigateTaskStack([]);
        }}
        className="sm:max-w-2xl"
      >
        {taskStack.length > 0 && (
          <div ref={panelRef} tabIndex={-1} className="h-full outline-none">
            <TaskDetailPanel
              key={taskStack[taskStack.length - 1]}
              taskId={taskStack[taskStack.length - 1]}
              onChanged={handleTaskChanged}
              onDirtyChange={setIsPanelDirty}
              onNavigateTask={(tid) =>
                void navigateTaskStack([...taskNavigationRef.current.stack, tid])
              }
              onNavigateBack={() =>
                void navigateTaskStack(taskNavigationRef.current.stack.slice(0, -1))
              }
              showBack={taskStack.length > 1}
              previousTaskTitle={
                taskStack.length > 1
                  ? (() => {
                      const prevId = taskStack[taskStack.length - 2];
                      const cached = queryClient.getQueryData<TaskDetail>([
                        'tasks',
                        'detail',
                        prevId,
                      ]);
                      return cached?.title ?? tGlobal('tasks.previousTask');
                    })()
                  : undefined
              }
            />
          </div>
        )}
      </Sheet>

      {tasksLoading && (
        // 浮层提示属壳层元素：glass 玻璃化（允许 blur）
        <div className="glass fixed bottom-4 right-4 text-xs text-muted-foreground px-2 py-1 rounded-md">
          {t('loadingTasks')}
        </div>
      )}

      <Dialog open={createListOpen} onOpenChange={setCreateListOpen}>
        <DialogHeader>
          <DialogTitle>{t('list.addColumnTitle')}</DialogTitle>
          <DialogDescription>{t('list.addColumnDesc')}</DialogDescription>
        </DialogHeader>
        <div className="py-4">
          <Input
            placeholder={t('list.namePlaceholder')}
            value={newListName}
            onChange={(e) => setNewListName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleCreateList();
            }}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setCreateListOpen(false)}>
            {tGlobal('common.cancel')}
          </Button>
          <Button onClick={handleCreateList} isLoading={createListMutation.isPending}>
            {tGlobal('common.create')}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* 里程碑管理弹窗 */}
      {board.id && (
        <MilestoneManageDialog
          boardId={board.id}
          open={milestoneManageOpen}
          onClose={() => setMilestoneManageOpen(false)}
        />
      )}

      {/* 看板图例只读查看模态框（v1.47.0-dev UX 统一）：markdown 渲染；编辑入口 = 设置 Dialog */}
      <Dialog open={descModalOpen} onOpenChange={setDescModalOpen}>
        <DialogHeader>
          <DialogTitle>{t('legend.title')}</DialogTitle>
          <DialogDescription>{board.name}</DialogDescription>
        </DialogHeader>
        <div className="py-4">
          <div className={`text-sm text-muted-foreground ${MARKDOWN_CLASSES}`}>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{board.description ?? ''}</ReactMarkdown>
          </div>
        </div>
        <DialogFooter>
          {canManage ? (
            <Button
              variant="outline"
              onClick={() => {
                setDescModalOpen(false);
                openSettings();
              }}
            >
              {t('legend.edit')}
            </Button>
          ) : (
            <Button variant="outline" onClick={() => setDescModalOpen(false)}>
              {tGlobal('common.close')}
            </Button>
          )}
        </DialogFooter>
      </Dialog>

      {/* 看板设置 Dialog（v1.47.0-dev UX 统一，对齐 DocSpace 空间设置）：name/description 内容字段 canManage 可改；visibility 结构字段仅 creator/admin */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogHeader>
          <DialogTitle>{t('settings.title')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-4">
          {/* name */}
          <div className="space-y-1.5">
            <label className="text-sm font-medium">{t('settings.name')}</label>
            <Input
              value={settingsForm.name}
              onChange={(e) => setSettingsForm((prev) => ({ ...prev, name: e.target.value }))}
              placeholder={t('settings.namePlaceholder')}
              maxLength={100}
              className="h-9"
            />
          </div>
          {/* description（图例，长 markdown 可达 20000 字符：min-h≈240px，不用 docs 的 rows=3 小输入框） */}
          <div className="space-y-1.5">
            <label className="text-sm font-medium">{t('settings.description')}</label>
            <textarea
              value={settingsForm.description}
              onChange={(e) =>
                setSettingsForm((prev) => ({ ...prev, description: e.target.value }))
              }
              placeholder={t('settings.descPlaceholder')}
              maxLength={20000}
              className="flex min-h-[240px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
          {/* editor 提示（v1.47.0-dev 拆权）：结构字段（可见性）仅 creator 可改 */}
          {!isBoardOwnerLike && (
            <p className="text-xs text-muted-foreground">{t('settings.editorHint')}</p>
          )}
          {/* visibility（结构字段，creator-only——editor 隐藏，payload 也不发） */}
          {isBoardOwnerLike && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">{t('settings.visibility')}</label>
              <div className="flex gap-4">
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="board-visibility"
                    value={Visibility.OPEN}
                    checked={settingsForm.visibility === Visibility.OPEN}
                    onChange={() =>
                      setSettingsForm((prev) => ({ ...prev, visibility: Visibility.OPEN }))
                    }
                  />
                  {t('settings.visibilityPublic')}
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="board-visibility"
                    value={Visibility.PRIVATE}
                    checked={settingsForm.visibility === Visibility.PRIVATE}
                    onChange={() =>
                      setSettingsForm((prev) => ({ ...prev, visibility: Visibility.PRIVATE }))
                    }
                  />
                  {t('settings.visibilityPrivate')}
                </label>
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setSettingsOpen(false)}>
            {tGlobal('common.close')}
          </Button>
          <Button
            disabled={!settingsForm.name.trim()}
            isLoading={updateBoardSettingsMutation.isPending}
            onClick={() =>
              updateBoardSettingsMutation.mutate({
                name: settingsForm.name,
                description: settingsForm.description,
                // description 写必带 hash：只使用打开表单时的快照，禁止读提交时的 board
                // （旧正文 + 新 hash 会覆盖 Dialog 打开期间发生的窄写）
                ...(settingsForm.descriptionHash !== '' && {
                  expectedDescriptionHash: settingsForm.descriptionHash,
                }),
                // 结构字段仅 owner-like 发送（editor 不发 visibility，避免 403）
                ...(isBoardOwnerLike ? { visibility: settingsForm.visibility } : {}),
              })
            }
          >
            {tGlobal('common.save')}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* 看板成员管理（批次 C2：内联成员 Sheet → 共享 MembersSheet——信息架构
          主视图 + 邀请二级视图；权限 gate 照抄旧各 section（平台 admin ｜ 看板
          创建者/owner 代理）；board 无 invited 区、无人类候选，不传
          invited/humanCandidates；升降级仅单向升级 member→editor（后端
          removeEditor = 完全移除非降级，主脑裁决 A）；行级 gate 照抄旧 UI——
          所有行显示操作（canRemove 不设），创建者行由后端 409 守卫兜底 */}
      <MembersSheet
        open={inviteSheetOpen}
        onOpenChange={setInviteSheetOpen}
        labels={memberLabels}
        members={memberItems}
        candidates={candidateItems}
        capabilities={{
          invite: canManageMembers && agentsData !== undefined,
          remove: canManageMembers,
          changeRole: canManageMembers
            ? [{ fromRole: 'member', toRole: 'editor', label: t('members.setEditor') }]
            : [],
        }}
        onInvite={handleInvite}
        onRemove={handleRemoveMember}
        onChangeRole={handleChangeRole}
        feedbackSlot={
          agentsQuery.isError ? (
            <QueryFeedback
              compact={agentsData !== undefined}
              message={errorMessageOf(
                agentsQuery.error,
                tRead(agentsData !== undefined ? 'refreshFailed' : 'loadFailed'),
              )}
              onRetry={() => void agentsQuery.refetch()}
              busy={agentsQuery.isFetching}
            />
          ) : undefined
        }
        inviting={inviteAgentMutation.isPending}
      />

      {/* Docs 徽章：新建绑定本看板的文档空间 */}
      <Dialog open={docsDialogOpen} onOpenChange={setDocsDialogOpen}>
        <DialogHeader>
          <DialogTitle>{t('docs.createTitle')}</DialogTitle>
          <DialogDescription>{t('docs.createDesc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-4">
          <Input
            placeholder={t('docs.namePlaceholder')}
            value={docsSpaceName}
            onChange={(e) => setDocsSpaceName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && docsSpaceName.trim()) {
                createSpaceMutation.mutate(docsSpaceName.trim());
              }
            }}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDocsDialogOpen(false)}>
            {tGlobal('common.cancel')}
          </Button>
          <Button
            onClick={() => docsSpaceName.trim() && createSpaceMutation.mutate(docsSpaceName.trim())}
            isLoading={createSpaceMutation.isPending}
            disabled={!docsSpaceName.trim()}
          >
            {tGlobal('common.create')}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
