'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 文档工作区：读取、权限门、native 编辑/新建与草稿离开守卫。
 * [代码职责] 空间/文档归属门控；owner proxy 精确验证；编辑 session 持有原文档快照；
 *            history sentinel + popstate 恢复阻止 Next 先卸载草稿；写后 revision 刷新读面。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs；
 *            docs/frontend/web-next-foundation.md §0 — Token 与公共组件边界。
 * [关键不变量] 无 docId 不自动选择；权限探测非 403/404 失败不授权；clean 导航也退出编辑；
 *              dirty 确认前 editor 不换 key/不卸载，busy 不离开；保存或明确放弃才清 dirty；
 *              Shell 搜索 CustomEvent 仅编辑中拦截，proceed 交给同一 guard，禁止绕过 clean/dirty/busy。
 * [关联代码] DocEditor.tsx — 不可变保存快照与操作代次；DocNavigation.tsx — 浏览跳转；
 *            tests/docspace-editor.test.tsx、docspace-markdown.test.tsx — 行为门禁。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DocSpaceMemberRole,
  UserRole,
  type DocDetail,
  type DocSpaceDetail,
  type DocTreeDoc,
  type UpsertDocResult,
} from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import {
  SHELL_SEARCH_NAVIGATE_EVENT,
  type ShellSearchNavigateDetail,
} from '../../components/shell-search-context';
import { readCreatorOwnerProxy, readDocSpace, readSpaceDocument } from '../../lib/docs-api';
import { docDirectoryHref, docSpaceHref, type DocBrowseQuery } from '../../lib/docs-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { useMediaQuery } from '../../lib/use-media-query';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError } from '../../lib/http';
import {
  Button,
  Drawer,
  EmptyState,
  ErrorState,
  IconButton,
  Modal,
  SectionTitle,
  Skeleton,
  useToast,
} from '../../ui';
import {
  DocEditor,
  type DocNavigationGuard,
  type DocSavedOptions,
  type EditorExitState,
} from './DocEditor';
import { DocMarkdown } from './DocMarkdown';
import { DocNavigation } from './DocNavigation';
import { DocReader } from './DocReader';
import { PageBack } from '../../components/PageBack';
import { SpaceActionMenu, SpacePanels, SpaceToolbar, type SpacePanel } from './DocSpaceAdmin';

const backLink =
  'inline-flex min-h-11 items-center gap-2 px-2 text-body-small text-ink2 hover:text-teal-d';
const HISTORY_GUARD = '__docsEditorGuard';

interface SceneProps {
  spaceId: string;
  docId?: string;
  query: DocBrowseQuery;
}

type EditorSession = {
  key: string;
  originUrl: string;
} & ({ mode: 'create' } | { mode: 'edit'; doc: DocDetail });

interface PendingExit {
  proceed: () => void;
  /** History cancellation may need to re-arm its sentinel or restore the origin tree. */
  cancel?: () => void;
}

/** Narrow reading header: the space becomes a breadcrumb, its actions collapse into one 44px toolbar. */
function CompactSpaceHeader({
  space,
  query,
  activeDoc,
  canWrite,
  reading,
  backHref,
  backLabel,
  onCreate,
  onDirectory,
  onInformation,
  onLegend,
  onActions,
}: {
  space: DocSpaceDetail;
  query: DocBrowseQuery;
  activeDoc?: DocTreeDoc;
  canWrite: boolean;
  backHref: string;
  backLabel: string;
  reading: boolean;
  onCreate: () => void;
  onDirectory: () => void;
  onInformation: () => void;
  onLegend: () => void;
  onActions: () => void;
}) {
  const tr = useUiText();
  return (
    <div className="panel brackets flex min-w-0 items-center gap-0.5 py-2 pl-0.5 pr-1.5">
      <PageBack href={backHref} label={backLabel} className="border-0 bg-transparent" />
      <div className="min-w-0 flex-1">
        <h1 className="min-w-0 truncate font-display text-subtitle font-light text-ink">
          <Link
            href={docSpaceHref(space.id, query)}
            scroll={false}
            title={space.name}
            className="hover:text-teal-d"
          >
            {space.name}
          </Link>
        </h1>
        <p className="truncate text-caption text-ink2" title={activeDoc?.path ?? space.slug}>
          {activeDoc?.path || space.slug}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {canWrite && (
          <IconButton name="plus" aria-label={tr('docs.newDocument')} onClick={onCreate} />
        )}
        <IconButton name="folder" aria-label={tr('docs.directory')} onClick={onDirectory} />
        {reading && activeDoc && (
          <IconButton name="list" aria-label={tr('docs.documentInfo')} onClick={onInformation} />
        )}
        {space.description && (
          <IconButton name="info" aria-label={tr('docs.spaceDescription')} onClick={onLegend} />
        )}
        <IconButton name="menu" aria-label={tr('docs.spaceActions')} onClick={onActions} />
      </div>
    </div>
  );
}

function SpaceWorkspace({
  space: initialSpace,
  docId,
  query,
}: Omit<SceneProps, 'spaceId'> & { space: DocSpaceDetail }) {
  const tr = useUiText();
  const router = useRouter();
  const { user, getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  // The space stays mounted while member/settings writes refresh it in place; a parent
  // revision bump would unmount the open panel and lose its focus.
  const [space, setSpace] = useState(initialSpace);
  useEffect(() => setSpace(initialSpace), [initialSpace]);
  const wideDirectory = useMediaQuery('(min-width: 1280px)');
  const wideInformation = useMediaQuery('(min-width: 1380px)');
  const directoryPanel = useRef<HTMLElement>(null);
  // 工具栏会换行，侧栏吸顶前的可见高度小于整个工作区。让最后一行也能在侧栏内滚到屏幕上。
  useLayoutEffect(() => {
    const panel = directoryPanel.current;
    if (!panel) return;
    const main = panel.closest('main');
    const fit = () => {
      const top = Math.ceil(panel.getBoundingClientRect().top);
      const offset = `${top}px`;
      if (panel.style.getPropertyValue('--directory-top') !== offset)
        panel.style.setProperty('--directory-top', offset);
    };
    fit();
    main?.addEventListener('scroll', fit, { passive: true });
    window.addEventListener('resize', fit);
    return () => {
      main?.removeEventListener('scroll', fit);
      window.removeEventListener('resize', fit);
    };
  }, [wideDirectory]);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [informationOpen, setInformationOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [adminPanel, setAdminPanel] = useState<SpacePanel | null>(null);
  const [editing, setEditing] = useState<EditorSession | null>(null);
  const [revision, setRevision] = useState(0);
  const exitState = useRef<EditorExitState>('clean');
  const editingRef = useRef<EditorSession | null>(null);
  const sessionSequence = useRef(0);
  const logoutReplay = useRef(new WeakSet<HTMLButtonElement>());
  const pendingHistoryAction = useRef<(() => void) | null>(null);
  const [pendingExit, setPendingExit] = useState<PendingExit | null>(null);
  editingRef.current = editing;

  const directWrite = Boolean(
    user &&
    (user.role === UserRole.ADMIN ||
      space.creatorId === user.id ||
      space.members?.some(
        (member) => member.actorId === user.id && member.role === DocSpaceMemberRole.EDITOR,
      )),
  );
  const needsOwnerProxy = Boolean(user && space.creatorId && !directWrite);
  const readOwner = useCallback(
    (token: string, signal: AbortSignal) =>
      readCreatorOwnerProxy(space.creatorId ?? '', user?.id ?? '', token, signal),
    [space.creatorId, user?.id],
  );
  const ownerRead = useAuthenticatedRead(needsOwnerProxy ? readOwner : null);
  const canWrite = directWrite || (ownerRead.state.status === 'ready' && ownerRead.state.data);
  // Structural and member actions are creator-equivalent (admin / creator / owner proxy);
  // editors can manage content but must not see controls the API would reject with 403.
  const isOwnerLike = Boolean(
    user &&
    (user.role === UserRole.ADMIN ||
      space.creatorId === user.id ||
      (ownerRead.state.status === 'ready' && ownerRead.state.data)),
  );
  const reloadSpace = useCallback(async () => {
    try {
      const next = await withAuthRetry({ getAccessToken, refreshAccessToken }, (token) =>
        readDocSpace(space.id, token, new AbortController().signal),
      );
      setSpace(next);
    } catch (error) {
      toast(error instanceof HttpError ? error.message : tr('docs.refreshSpaceFailed'), 'error');
    }
  }, [tr, space.id, getAccessToken, refreshAccessToken, toast]);

  const loadDoc = useCallback(
    (token: string, signal: AbortSignal) => readSpaceDocument(space.id, docId ?? '', token, signal),
    [space.id, docId],
  );
  const { state, retry } = useAuthenticatedRead(
    docId ? loadDoc : null,
    revision,
    tr('docs.documentUnavailable'),
  );
  const selected = docId && state.status === 'ready' ? state.data : null;
  const displayedDoc = editing?.mode === 'edit' ? editing.doc : selected;
  const activeDoc: DocTreeDoc | undefined = displayedDoc
    ? {
        id: displayedDoc.id,
        path: displayedDoc.path,
        title: displayedDoc.title,
        docType: displayedDoc.docType,
      }
    : undefined;
  // 正文内链、反链与新建文档要定位目标路径，不能沿用来源目录。搜索与分类仍保留结果上下文。
  const linkedQuery = useMemo(
    () =>
      query.view === 'tree' && !query.q
        ? { ...query, folder: '', foldersPage: 1, docsPage: 1 }
        : query,
    [query],
  );
  const compactHeader = !wideDirectory && Boolean(docId);
  // One level up: reading a document returns to the space root; the space root returns to the library.
  const backHref = docId ? docSpaceHref(space.id, query) : docDirectoryHref(query.spacePage);
  const backLabel = docId ? tr('docs.backToSpace') : tr('docs.backToSpaces');

  const armHistory = useCallback((session: EditorSession) => {
    if (window.history.state?.[HISTORY_GUARD] === session.key) return;
    // Preserve Next's own history metadata; the extra same-URL entry makes the first Back tree-neutral.
    window.history.pushState(
      { ...(window.history.state ?? {}), [HISTORY_GUARD]: session.key },
      '',
      session.originUrl,
    );
  }, []);

  useEffect(() => {
    if (editing) armHistory(editing);
  }, [armHistory, editing]);

  const closeEditor = useCallback(() => {
    editingRef.current = null;
    setEditing(null);
  }, []);

  const consumeSentinel = useCallback((session: EditorSession | null, after?: () => void) => {
    const current =
      session &&
      window.history.state?.[HISTORY_GUARD] === session.key &&
      window.location.href === session.originUrl;
    if (!current) {
      after?.();
      return;
    }
    // Navigation waits for S→O, then pushes T. Same-page exit has no `after` and stops at O.
    if (after) pendingHistoryAction.current = after;
    window.history.back();
  }, []);

  /** Any mounted editor exits on clean navigation too; only dirty navigation needs confirmation. */
  const guard = useCallback<DocNavigationGuard>(
    (proceed, intent = 'navigate') => {
      if (!editingRef.current) {
        proceed();
        return true;
      }
      const leave = () => {
        const session = editingRef.current;
        closeEditor();
        if (intent === 'navigate') consumeSentinel(session, proceed);
        else {
          consumeSentinel(session);
          proceed();
        }
      };
      if (exitState.current === 'busy') {
        toast(tr('docs.saveOrUploadInProgress'), 'info');
        return false;
      }
      if (exitState.current === 'dirty') {
        setPendingExit({ proceed: leave });
        return false;
      }
      leave();
      return true;
    },
    [tr, closeEditor, consumeSentinel, toast],
  );

  useEffect(() => {
    const negotiateShellSearch = (event: Event) => {
      if (!editingRef.current) return;
      event.preventDefault();
      const { detail } = event as CustomEvent<ShellSearchNavigateDetail>;
      guard(detail.proceed);
    };
    document.addEventListener(SHELL_SEARCH_NAVIGATE_EVENT, negotiateShellSearch);
    return () => document.removeEventListener(SHELL_SEARCH_NAVIGATE_EVENT, negotiateShellSearch);
  }, [guard]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (exitState.current === 'clean') return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, []);

  useEffect(() => {
    const restoreHistory = () => {
      const pending = pendingHistoryAction.current;
      if (pending) {
        pendingHistoryAction.current = null;
        pending();
        return;
      }
      const session = editingRef.current;
      if (!session) return;
      const target = window.location.href;
      const targetIsSentinel = window.history.state?.[HISTORY_GUARD] === session.key;
      if (target === session.originUrl) {
        if (exitState.current === 'clean') {
          closeEditor();
          return;
        }
        if (exitState.current === 'busy') {
          toast(tr('docs.draftInProgress'), 'info');
          if (!targetIsSentinel) armHistory(session);
          return;
        }
        setPendingExit({
          proceed: () => {
            closeEditor();
            // Back already landed on O and continues to P; Forward landed on S and returns to O.
            window.history.back();
          },
          cancel: () => {
            if (!targetIsSentinel) armHistory(session);
          },
        });
        return;
      }

      // Fallback for an already-consumed sentinel: the session's original doc keeps the editor mounted.
      if (exitState.current === 'clean') {
        closeEditor();
        return;
      }
      if (exitState.current === 'busy') {
        toast(tr('docs.draftInProgress'), 'info');
        router.replace(session.originUrl);
        return;
      }
      setPendingExit({
        proceed: () => {
          closeEditor();
          router.replace(target);
        },
        cancel: () => router.replace(session.originUrl),
      });
    };
    window.addEventListener('popstate', restoreHistory);
    return () => window.removeEventListener('popstate', restoreHistory);
  }, [tr, armHistory, closeEditor, router, toast]);

  useEffect(() => {
    const captureNavigation = (event: MouseEvent) => {
      if (
        !editingRef.current ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const origin = event.target;
      if (!(origin instanceof Element)) return;
      const anchor = origin.closest<HTMLAnchorElement>('a[href]');
      if (
        anchor &&
        anchor.dataset.docGuardHandled !== 'true' &&
        anchor.target !== '_blank' &&
        !anchor.hasAttribute('download')
      ) {
        const target = new URL(anchor.href, window.location.href);
        const current = new URL(window.location.href);
        if (
          target.origin === current.origin &&
          target.pathname === current.pathname &&
          target.search === current.search
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        guard(() => {
          setDirectoryOpen(false);
          setInformationOpen(false);
          if (target.origin === window.location.origin)
            router.push(`${target.pathname}${target.search}${target.hash}`);
          else window.location.assign(target.href);
        });
        return;
      }

      // Use the Shell action marker so translated or user-supplied text cannot bypass or trigger the guard.
      const button = origin.closest<HTMLButtonElement>('button');
      if (!button || logoutReplay.current.has(button)) {
        if (button) logoutReplay.current.delete(button);
        return;
      }
      if (!button.hasAttribute('data-chamber-logout')) return;
      event.preventDefault();
      event.stopPropagation();
      guard(() => {
        logoutReplay.current.add(button);
        button.click();
      });
    };
    document.addEventListener('click', captureNavigation, true);
    return () => document.removeEventListener('click', captureNavigation, true);
  }, [guard, router]);

  const browseProps = {
    space,
    docId,
    query,
    activeDoc,
    revision,
    guard,
    onNavigate: () => setDirectoryOpen(false),
  };
  const newSession = (mode: 'create' | 'edit'): EditorSession =>
    ({
      key: `${mode}-${++sessionSequence.current}`,
      originUrl: window.location.href,
      ...(mode === 'edit' && selected ? { mode, doc: selected } : { mode: 'create' }),
    }) as EditorSession;
  const create = () => guard(() => setEditing(newSession('create')));

  function saved(result: UpsertDocResult, options: DocSavedOptions = {}) {
    setRevision((value) => value + 1);
    if (options.preserveDraft) {
      toast(tr('docs.savedContentRefreshed'), 'info');
      return;
    }
    const session = editingRef.current;
    const creating = session?.mode === 'create';
    closeEditor();
    toast(
      options.unchanged
        ? tr('docs.unchangedContent')
        : creating
          ? tr('docs.savedOpening')
          : tr('docs.savedRefreshed'),
      options.unchanged ? 'info' : 'success',
    );
    if (creating)
      consumeSentinel(session, () =>
        router.push(docSpaceHref(space.id, linkedQuery, result.id), { scroll: false }),
      );
    else consumeSentinel(session);
  }

  return (
    <div className="min-w-0 space-y-3 sm:space-y-4">
      {compactHeader ? (
        <CompactSpaceHeader
          space={space}
          query={query}
          activeDoc={activeDoc}
          canWrite={canWrite}
          reading={!editing}
          backHref={backHref}
          backLabel={backLabel}
          onCreate={create}
          onDirectory={() => setDirectoryOpen(true)}
          onInformation={() => setInformationOpen(true)}
          onLegend={() => setLegendOpen(true)}
          onActions={() => setActionsOpen(true)}
        />
      ) : (
        <div className="flex items-start gap-3">
          <PageBack href={backHref} label={backLabel} className="mt-1" />
          <div className="min-w-0 flex-1">
            <SectionTitle
              title={space.name}
              sub={space.slug}
              right={
                <SpaceToolbar
                  space={space}
                  canWrite={canWrite}
                  isOwnerLike={isOwnerLike}
                  showDirectory={!wideDirectory}
                  showInformation={Boolean(selected) && !wideInformation && !editing}
                  onCreate={create}
                  onLegend={() => setLegendOpen(true)}
                  onDirectory={() => setDirectoryOpen(true)}
                  onInformation={() => setInformationOpen(true)}
                  onOpen={(panel) => setAdminPanel(panel)}
                />
              }
            />
          </div>
        </div>
      )}
      {ownerRead.state.status === 'error' && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 border border-amber p-3 text-body-small text-ink2"
        >
          <span>{tr('docs.writeCheckFailed', { value: ownerRead.state.message })}</span>
          <Button size="sm" onClick={ownerRead.retry}>
            {tr('common.checkPermission')}
          </Button>
        </div>
      )}
      <div className="grid min-w-0 items-start gap-4 min-[1280px]:grid-cols-[16rem_minmax(0,1fr)] min-[1380px]:grid-cols-[minmax(14rem,0.8fr)_minmax(0,2.12fr)_minmax(12rem,0.78fr)] min-[1380px]:gap-5">
        {wideDirectory && (
          <aside
            ref={directoryPanel}
            className="panel brackets sticky top-4 max-h-[max(10rem,calc(100dvh-var(--directory-top)-1rem))] min-w-0 overflow-y-auto p-3"
          >
            <DocNavigation {...browseProps} />
          </aside>
        )}
        {editing?.mode === 'create' && (
          <DocEditor
            key={editing.key}
            space={space}
            query={linkedQuery}
            exitState={exitState}
            guard={guard}
            onSaved={saved}
            onCancel={() => setEditing(null)}
          />
        )}
        {editing?.mode === 'edit' && (
          <DocEditor
            key={editing.key}
            doc={editing.doc}
            space={space}
            query={linkedQuery}
            exitState={exitState}
            guard={guard}
            onSaved={saved}
            onCancel={() => setEditing(null)}
          />
        )}
        {!editing && !docId && (
          <div className="panel brackets min-w-0">
            <EmptyState
              title={tr('docs.selectDocument')}
              description={
                space.docCount === 0 ? tr('docs.emptySpace') : tr('docs.selectDocumentHint')
              }
            />
          </div>
        )}
        {!editing && docId && state.status === 'loading' && (
          <Skeleton label={tr('docs.loadingDocument')} className="panel brackets p-7" />
        )}
        {!editing && docId && state.status === 'error' && (
          <ErrorState
            title={tr('docs.documentReadFailed')}
            description={state.message}
            onRetry={retry}
          />
        )}
        {!editing && selected && (
          <DocReader
            key={selected.id}
            doc={selected}
            query={linkedQuery}
            showInformation={wideInformation && !editing}
            informationOpen={informationOpen}
            closeInformation={() => setInformationOpen(false)}
            canWrite={canWrite}
            onEdit={() => setEditing(newSession('edit'))}
            revision={revision}
            guard={guard}
          />
        )}
      </div>
      <Drawer
        open={!wideDirectory && directoryOpen}
        onClose={() => setDirectoryOpen(false)}
        title={tr('docs.directory')}
        backdrop="context"
      >
        <DocNavigation {...browseProps} />
      </Drawer>
      {space.description && (
        <Modal
          open={legendOpen}
          onClose={() => setLegendOpen(false)}
          title={tr('docs.spaceDescription')}
        >
          <DocMarkdown content={space.description} query={query} guard={guard} />
        </Modal>
      )}
      <SpaceActionMenu
        open={actionsOpen}
        onClose={() => setActionsOpen(false)}
        space={space}
        canWrite={canWrite}
        isOwnerLike={isOwnerLike}
        showDirectory={!wideDirectory}
        showInformation={Boolean(selected) && !wideInformation && !editing}
        onCreate={create}
        onLegend={() => setLegendOpen(true)}
        onDirectory={() => setDirectoryOpen(true)}
        onInformation={() => setInformationOpen(true)}
        onOpen={(panel) => setAdminPanel(panel)}
      />
      <SpacePanels
        active={adminPanel}
        onClose={() => setAdminPanel(null)}
        onTabChange={(tab) => setAdminPanel(tab)}
        space={space}
        canWrite={canWrite}
        isOwnerLike={isOwnerLike}
        onSpaceChanged={() => void reloadSpace()}
        onDocsChanged={() => setRevision((value) => value + 1)}
      />
      <Modal
        open={pendingExit !== null}
        onClose={() => {
          const pending = pendingExit;
          setPendingExit(null);
          pending?.cancel?.();
        }}
        title={tr('common.discardChanges')}
      >
        <p className="text-body-small text-ink2">{tr('docs.leaveDraftWarning')}</p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button
            variant="ghost"
            onClick={() => {
              const pending = pendingExit;
              setPendingExit(null);
              pending?.cancel?.();
            }}
          >
            {tr('common.keepEditing')}
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              const pending = pendingExit;
              setPendingExit(null);
              pending?.proceed();
            }}
          >
            {tr('docs.discardAndLeave')}
          </Button>
        </div>
      </Modal>
    </div>
  );
}

export default function DocSpaceScene({ spaceId, docId, query }: SceneProps) {
  const tr = useUiText();
  const read = useCallback(
    (token: string, signal: AbortSignal) => readDocSpace(spaceId, token, signal),
    [spaceId],
  );
  const { state, retry } = useAuthenticatedRead(read, 0, tr('docs.spaceUnavailable'));

  if (state.status === 'ready')
    return <SpaceWorkspace key={spaceId} space={state.data} docId={docId} query={query} />;
  if (state.status === 'loading') return <Skeleton label={tr('docs.loadingSpace')} />;
  return (
    <ErrorState
      title={tr('docs.spaceReadFailed')}
      description={state.message}
      onRetry={retry}
      action={
        <Link href={docDirectoryHref(query.spacePage)} className={backLink}>
          {tr('docs.backToSpaces')}
        </Link>
      }
    />
  );
}
