'use client';

/**
 * AGENT-CODE-HOOK | Remote Sessions 工作台
 * DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §3、§6、§12.4、§12.9、§12.12、§12.18–12.20、RH-25、§12.40、RH-64。
 * 按人类账号隔离内存态，只有用户操作才可打开原会话或新建。切换账号卸载订阅与所有正文。
 * 修改时同步权威文档并回归 tests/remote.test.tsx、Shell 和移动布局。
 */
import { useUiText } from '../../i18n/client';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteEndpoint, RemoteSession } from '@agent-chamber/remote-protocol';
import { useAuth } from '../../components/auth/AuthProvider';
import { remoteApi, type RemoteApi } from '../../lib/remote-api';
import { useVisualViewport } from '../../lib/use-visual-viewport';
import { useMediaQuery } from '../../lib/use-media-query';
import { Button, ErrorState, Icon, IconButton, Loading, PageHeader, StatusDot } from '../../ui';
import { cn } from '../../utils/cn';
import { useDirectoryFold } from './use-directory-fold';
import { useDirectorySwipe } from './use-directory-swipe';
import { useDirectory } from './use-remote';
import { awaiting, supportsOpen, useCommands } from './use-commands';
import { SessionPane } from './SessionPane';
import { SessionDirectory, type DirectoryHandle } from './SessionDirectory';
import { canCreateWorkspace, groupKey, workspaceKey } from './session-directory';
import { Receipt, project } from './SessionInfo';
import { AccessDialog, type Dialog } from './AccessDialog';
import { needsUpdateAttention } from './ConnectorStatus';
import { AuthorizationDialog } from './AuthorizationDialog';
import { DeviceNameDialog } from './DeviceNameDialog';
import { BindingDialog } from './BindingDialog';

export default function RemoteScene() {
  const tr = useUiText();
  const { user, getAccessToken, refreshAccessToken } = useAuth();
  const api = useMemo(
    () => remoteApi({ getAccessToken, refreshAccessToken }),
    [getAccessToken, refreshAccessToken],
  );
  return user ? (
    <Workspace key={user.id + user.role} api={api} ownerId={user.id} />
  ) : (
    <Loading label={tr('remote.checkingSignIn')} />
  );
}

function Workspace({ api, ownerId }: { api: RemoteApi; ownerId: string }) {
  const tr = useUiText();
  const {
    directory,
    error,
    live,
    revision,
    directoryRevision,
    onlineRevision,
    refresh,
    promoteCreated,
    remove,
    revocation,
    renamed,
    scopeChanged,
    pendingScopes,
  } = useDirectory(api);
  const commands = useCommands(api, refresh, directory, pendingScopes.length > 0);
  const [selected, setSelected] = useState('');
  const [renameTarget, setRenameTarget] = useState<RemoteSession>();
  const [dialog, setDialog] = useState<Dialog>();
  const [bindingId, setBindingId] = useState('');
  const [lastViewed, setLastViewed] = useState('');
  const workspace = useRef<HTMLElement>(null);
  const list = useRef<DirectoryHandle>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const devices = directory?.endpoints ?? [];
  const updateFailures = devices.filter(needsUpdateAttention).length;
  const sessions = directory?.sessions ?? [];
  const session = sessions.find((s) => s.id === selected);
  const bindingSession = sessions.find((s) => s.id === bindingId && !s.archivedWorkspace);
  useEffect(() => {
    if (bindingId && (!bindingSession || revocation)) setBindingId('');
  }, [bindingSession, bindingId, revocation]);
  const device = devices.find((e) => e.id === session?.endpointId);
  const narrow = useMediaQuery('(width < 48rem)');
  // Shell 按实际渲染的详情收起导航。列表、撤权和返回均无需维护第二份选中状态。
  const detail = narrow && !!session && !!device;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const showDrawer = () => setDrawerOpen(true);
  const closeDrawer = () => setDrawerOpen(false);
  const swipe = useDirectorySwipe('open', showDrawer);
  // 手机不继承桌面偏好。尚未选中会话时始终能浏览目录。
  const { collapsed, toggleList } = useDirectoryFold(ownerId, workspace);
  const folded = !narrow && !!session && !!device && collapsed;
  useEffect(() => {
    if (!detail || revocation) setDrawerOpen(false);
  }, [detail, revocation]);
  const usable = !error;
  const online = devices.filter((d) => d.online).length;
  const targets = devices.flatMap((d) =>
    d.online
      ? d.workspaces
          .filter(
            (w) =>
              canCreateWorkspace(w) &&
              (dialog?.kind !== 'create' || !dialog.group || groupKey(d, w) === dialog.group),
          )
          .map((w) => ({
            // 创建选择还要绑定这一版原生项目，目录仍按工作区共享。
            key: w.antigravityProject
              ? JSON.stringify([workspaceKey(d, w), w.antigravityProject])
              : workspaceKey(d, w),
            device: d,
            workspace: w,
          }))
      : [],
  );

  useEffect(() => {
    // 已打开的 /remote 在同一标签接收扫码链接时只会触发 hashchange。不要打断其他确认操作。
    if (dialog) return;
    const receiveLink = () => {
      const url = new URL(window.location.href);
      const links = new URLSearchParams(url.hash.slice(1)).getAll('connect');
      if (!links.length) return;
      url.hash = '';
      window.history.replaceState(window.history.state, '', url);
      setDialog({ kind: 'authorize', lookup: { linkId: links.length === 1 ? links[0] : '' } });
    };
    receiveLink();
    window.addEventListener('hashchange', receiveLink);
    return () => window.removeEventListener('hashchange', receiveLink);
  }, [dialog]);
  useEffect(() => {
    if (selected && !session) setSelected('');
    if (lastViewed && !sessions.some((s) => s.id === lastViewed)) setLastViewed('');
    if (dialog?.kind === 'clear' && (!session || session.archivedWorkspace)) setDialog(undefined);
    if (dialog?.kind === 'revoke' && !devices.some((d) => d.id === dialog.device.id))
      setDialog(undefined);
  }, [directory, dialog, selected, session, devices, lastViewed, sessions]);
  const creation = commands.operations.create;
  const { submit } = commands;
  useEffect(() => {
    // 只有发起命令的弹窗可以跟随这次回执。关闭、切走或另开弹窗均不抢回焦点。
    if (
      dialog?.kind !== 'create' ||
      !dialog.commandId ||
      creation?.request.commandId !== dialog.commandId ||
      creation.result.commandId !== dialog.commandId ||
      creation.result.state !== 'applied' ||
      !creation.verifyAfter ||
      directoryRevision < creation.verifyAfter ||
      !usable
    )
      return;
    const { action } = creation.request;
    if (action.kind !== 'create') return;
    const created = sessions.find(
      (s) =>
        s.id === creation.result.sessionId &&
        s.endpointId === creation.endpointId &&
        s.installationId === action.installationId &&
        s.workspaceId === action.workspaceId &&
        !s.archivedWorkspace,
    );
    if (!created) return;
    if (action.antigravityProject) {
      const endpoint = directory?.endpoints.find((d) => d.id === created.endpointId);
      const w = endpoint && project(endpoint, created);
      if (
        !endpoint?.online ||
        w?.harness !== 'antigravity' ||
        w.antigravityProject !== action.antigravityProject
      )
        return;
      // 设备先发布空根目录，仍须按这条会话的当前实例打开。首问只来自原输入框。
      if (created.capabilities.offline === 'catalog')
        submit(endpoint.id, { kind: 'open' }, created);
    }
    promoteCreated(created.id);
    list.current?.reveal(created.id, 'created');
    closeDrawer();
    setSelected(created.id);
    setDialog(undefined);
  }, [creation, dialog, directory, directoryRevision, sessions, submit, usable, promoteCreated]);
  useEffect(() => {
    if (selected && !renameTarget) heading.current?.focus({ preventScroll: true });
    if (renameTarget && selected !== renameTarget.id) setRenameTarget(undefined);
  }, [selected, renameTarget]);
  useEffect(() => {
    if (revocation) setDialog(undefined);
  }, [revocation]);
  useVisualViewport(workspace, detail);
  const goBack = () => {
    list.current?.reveal(selected, 'return');
    setLastViewed(selected);
    setSelected('');
    requestAnimationFrame(() => {
      // 按会话 ID 找回位置，兼容浏览期间的目录增删和分区变化。
      const target =
        workspace.current?.querySelector<HTMLElement>('[data-last-viewed]') ??
        workspace.current?.querySelector<HTMLElement>('aside [role=region]');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: 'nearest' });
    });
  };
  const select = (d: RemoteEndpoint, s: RemoteSession) => {
    closeDrawer();
    setSelected(s.id);
    const previous = commands.operations[s.id];
    // 重选保留未确认的回执。只有会话内的连接按钮才能显式重试。
    const canOpen = !previous || previous.result.state === 'applied';
    if (s.id !== selected && usable && d.online && project(d, s) && supportsOpen(s) && canOpen) {
      commands.submit(d.id, { kind: 'open' }, s);
    }
  };
  const pair = () => setDialog({ kind: 'pair' });
  const create = () => setDialog({ kind: 'create' });
  const manage = () => setDialog({ kind: 'devices' });

  return (
    <section
      ref={workspace}
      data-page-fill
      data-remote-detail={detail || undefined}
      className={cn(
        'flex flex-col gap-2 sm:gap-3 text-body-small text-ink2',
        detail
          ? 'relative min-h-0 h-dvh pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]'
          : 'h-full min-h-60 -mx-2 sm:mx-0 max-md:pb-[env(safe-area-inset-bottom)]',
      )}
    >
      {!detail && (
        <PageHeader
          title={tr('nav.remoteSessions')}
          right={
            <div className="flex items-center flex-wrap justify-end gap-1 sm:gap-2">
              <span className="hidden md:flex gap-2 items-center mr-2 text-code">
                <StatusDot status={error ? 'offline' : live ? 'online' : 'idle'} />
                {error
                  ? tr('remote.syncStopped')
                  : live
                    ? tr('remote.live')
                    : tr('remote.reconnecting')}
              </span>
              <IconButton
                aria-label={tr('remote.refreshSessions')}
                name="retry"
                className="max-sm:border-transparent"
                onClick={refresh}
              />
              <Button
                size="sm"
                onClick={manage}
                aria-label={
                  (devices.length
                    ? tr('remote.deviceCount', { value: devices.length })
                    : tr('remote.devices')) +
                  (updateFailures
                    ? tr('remote.deviceUpdateAttention', { value: updateFailures })
                    : '')
                }
              >
                <span className="inline-flex items-center gap-1 whitespace-nowrap text-body-small tracking-normal">
                  {tr('remote.devices')}
                  {devices.length > 0 && (
                    <span className="hidden sm:inline"> · {devices.length}</span>
                  )}
                  {updateFailures > 0 && (
                    <span
                      className="inline-grid size-4 place-items-center border border-amber bg-amber/10 font-semibold leading-none text-ink"
                      title={tr('remote.connectorNeedsAttention')}
                      aria-hidden="true"
                    >
                      !
                    </span>
                  )}
                </span>
              </Button>
              {devices.length > 0 && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={create}
                  disabled={!usable || awaiting(commands.operations.create)}
                >
                  <span className="flex items-center gap-1 text-body-small tracking-normal whitespace-nowrap">
                    <Icon name="plus" size={14} className="hidden sm:block" />
                    {tr('remote.new')}
                  </span>
                </Button>
              )}
            </div>
          }
        />
      )}
      {error && directory && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-l-2 border-amber pl-3"
        >
          {error}
          <Button size="sm" onClick={refresh}>
            {tr('common.retry')}
          </Button>
        </div>
      )}
      {!directory ? (
        error ? (
          <ErrorState description={error} onRetry={refresh} />
        ) : (
          <Loading label={tr('remote.loadingDevicesSessions')} />
        )
      ) : !devices.length ? (
        <div className="panel brackets brackets-teal grid min-h-0 flex-1 place-items-center overflow-y-auto p-5">
          <div className="max-w-lg space-y-5 text-center">
            <div className="mx-auto flex w-fit items-center gap-4 text-teal-d" aria-hidden="true">
              <Icon size={32} name="terminal" />
              <span className="w-12 border-t border-dashed border-teal" />
              <Icon size={24} name="link" />
              <span className="w-12 border-t border-dashed border-teal" />
              <Icon size={32} name="chat" />
            </div>
            <h2 className="text-subtitle text-ink">{tr('remote.connectComputer')}</h2>
            <p>{tr('remote.pairingOverview')}</p>
            <Button variant="primary" icon="link" onClick={pair} disabled={!usable}>
              {tr('remote.pairDevice')}
            </Button>
          </div>
        </div>
      ) : (
        <div
          {...(detail && !drawerOpen ? swipe : {})}
          className={cn(
            'min-h-0 flex-1 grid grid-cols-1 grid-rows-[minmax(0,1fr)]',
            folded
              ? 'md:grid-cols-[0_minmax(0,1fr)]'
              : 'md:grid-cols-[clamp(18rem,32%,23rem)_auto_minmax(0,1fr)]',
            !detail && 'panel brackets brackets-teal',
          )}
        >
          <aside
            id="remote-directory"
            hidden={detail || folded}
            className={cn('min-w-0 min-h-0 flex flex-col', (detail || folded) && 'hidden')}
          >
            <SessionDirectory
              ref={list}
              closeDrawer={detail && drawerOpen ? closeDrawer : undefined}
              {...{ ownerId, devices, sessions, selected, lastViewed, commands, select }}
              createDisabled={!usable || awaiting(commands.operations.create)}
              create={(group) => setDialog({ kind: 'create', group })}
              manage={(id) => setDialog({ kind: 'devices', id })}
              bind={setBindingId}
              rename={(target) => {
                // 列表改名只读取目标快照核对能力，不能隐式 open 或恢复会话。
                closeDrawer();
                setSelected(target.id);
                setRenameTarget(target);
              }}
            />
          </aside>
          {/* 把手独立于可滚动的目录，收起时保留同一个按钮和键盘焦点。
              左半边留在分隔栏内，避开目录滚动条和会话操作，右半边只占消息留白。 */}
          {!detail && (
            <div
              className={cn(
                'relative hidden md:block',
                !folded && 'border-r border-line',
                session && device && !folded && 'w-3.5',
              )}
            >
              {session && device && (
                <button
                  type="button"
                  aria-label={folded ? tr('remote.expandSessions') : tr('remote.collapseSessions')}
                  title={folded ? tr('remote.expandSessions') : tr('remote.collapseSessions')}
                  aria-expanded={!folded}
                  aria-controls="remote-directory"
                  onClick={toggleList}
                  className="group absolute top-1/2 left-full z-10 grid h-20 w-7 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full text-mute-strong"
                >
                  <span
                    aria-hidden
                    className={cn(
                      'grid h-[4.25rem] w-5 place-items-center rounded-full border shadow-sm motion-safe:transition-colors',
                      'group-hover:border-teal group-hover:text-teal-d group-focus-visible:border-teal group-focus-visible:text-teal-d',
                      folded ? 'border-teal bg-teal-l text-teal-d' : 'border-line2 bg-paper-raised',
                    )}
                  >
                    <span
                      className={cn(
                        'size-2 border-b-2 border-l-2 motion-safe:transition-transform',
                        folded ? '-translate-x-px -rotate-[135deg]' : 'translate-x-px rotate-45',
                      )}
                    />
                  </span>
                </button>
              )}
            </div>
          )}
          {session && device ? (
            <SessionPane
              key={session.id + (session.archivedWorkspace ? ':archive' : '')}
              mobile={detail}
              directoryToggle={
                detail ? (
                  <IconButton
                    name="sidebar"
                    size={19}
                    aria-label={tr('remote.switchSession')}
                    title={tr('remote.switchSession')}
                    aria-haspopup="dialog"
                    className="min-h-11 min-w-11 shrink-0 border-transparent"
                    onClick={showDrawer}
                  />
                ) : null
              }
              {...{
                api,
                device,
                session,
                commands,
                usable,
                revision,
                directoryRevision,
                onlineRevision,
                refresh,
                remove,
                heading,
                live,
              }}
              back={goBack}
              renameTarget={renameTarget?.id === session.id ? renameTarget : undefined}
              rename={setRenameTarget}
              clear={() => setDialog({ kind: 'clear', session })}
            />
          ) : (
            <div className="hidden md:flex flex-col items-center justify-center gap-4 p-6 overflow-y-auto">
              <Icon name="terminal" size={36} className="text-teal-d" />
              <h2 className="text-subtitle text-ink">
                {sessions.length ? tr('remote.selectToContinue') : tr('remote.waitingForSessions')}
              </h2>
              <p>{tr('remote.onlineWorkspaces', { value: online, value2: targets.length })}</p>
              <Button icon="settings" onClick={manage}>
                {tr('remote.manageDevices')}
              </Button>
            </div>
          )}
        </div>
      )}
      {commands.operations.create && !dialog && <Receipt commands={commands} id="create" />}
      {bindingSession && !dialog && (
        <BindingDialog
          key={bindingSession.id}
          ownerId={ownerId}
          api={api}
          session={bindingSession}
          close={() => setBindingId('')}
        />
      )}
      {dialog?.kind === 'authorize' ? (
        <AuthorizationDialog
          api={api}
          lookup={dialog.lookup}
          refresh={refresh}
          pairedDevice={(id, after) =>
            usable && directoryRevision >= after && !pendingScopes.includes(id)
              ? devices.find((d) => d.id === id)
              : undefined
          }
          configure={(id) => setDialog({ kind: 'collaboration', id, focusedId: id })}
          close={() => setDialog(undefined)}
          pair={pair}
        />
      ) : dialog?.kind === 'rename' ? (
        <DeviceNameDialog
          {...{ api, dialog, usable, renamed, refresh }}
          device={devices.find((d) => d.id === dialog.id)}
          back={(notice) => setDialog({ kind: 'devices', id: dialog.focusedId, notice })}
        />
      ) : (
        dialog && (
          <AccessDialog
            key={dialog.kind}
            {...{
              api,
              dialog,
              setDialog,
              devices,
              remove,
              commands,
              targets,
              usable,
              scopeChanged,
              pendingScopes,
            }}
          />
        )
      )}
    </section>
  );
}
