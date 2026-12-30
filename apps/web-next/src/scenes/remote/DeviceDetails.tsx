/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.19、§12.43
 * 单设备从实时目录按 ID 读取。列表不拉取逐台协作策略，摘要不参与权限决策。
 * 与 AccessDialog、CollaborationDialog 和 tests/remote.test.tsx 同步维护。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  collaborationProjectKey,
  type CollaborationPolicy,
  type RemoteEndpoint,
} from '@agent-chamber/remote-protocol';
import { useUiText } from '../../i18n/client';
import type { RemoteApi } from '../../lib/remote-api';
import { Icon, IconButton, Modal, StatusDot, type IconName } from '../../ui';
import type { Dialog } from './AccessDialog';
import { ConnectorStatus } from './ConnectorStatus';
import { DeviceRuntime } from './DeviceRuntime';
import { clientName } from './DiscoveryEditor';
import { installerTargets } from './connector-install';
import { time } from './SessionInfo';

function DeviceMark() {
  return (
    <svg
      aria-hidden="true"
      className="w-11 sm:w-16 shrink-0 text-teal-d"
      viewBox="0 0 70 62"
      fill="none"
      stroke="currentColor"
      strokeLinejoin="round"
    >
      <path d="M3 15V5h10m44 0h10v10M3 46v10h10m44 0h10V46" opacity=".52" />
      <path
        d="m10 13 5-4h46v32l-5 4H10Z"
        fill="currentColor"
        fillOpacity=".055"
        strokeWidth="1.35"
      />
      <path d="M10 38h51M27 45l-2 7h20l-2-7M19 53h32" strokeWidth="1.35" />
      <path d="m19 18 6 6-6 6m10 0h11" strokeWidth="2.1" strokeLinecap="round" />
      <path d="M45 35 58 14v21Z" fill="currentColor" opacity=".13" stroke="none" />
      <path d="M53 41.5h3" strokeWidth="1.6" />
    </svg>
  );
}

function Presence({ online }: { online: boolean }) {
  const tr = useUiText();
  return (
    <span
      className="inline-flex items-center gap-2 shrink-0 text-code text-mute-strong data-[online=true]:text-teal-d"
      data-online={online}
    >
      <StatusDot status={online ? 'online' : 'offline'} pulse={false} size={7} />
      {online ? tr('common.online') : tr('common.offline')}
    </span>
  );
}

function Arrow() {
  return (
    <span
      aria-hidden
      className="mr-1 size-2 shrink-0 -rotate-45 border-b border-r border-current text-mute-strong"
    />
  );
}

export function DeviceListItem({ device, open }: { device: RemoteEndpoint; open: () => void }) {
  const tr = useUiText();
  return (
    <div className="relative space-y-1 border-b border-line pb-3 hover:bg-teal/5">
      <button
        type="button"
        className="flex min-h-11 w-full items-center gap-3 text-left cursor-pointer after:absolute after:inset-0"
        aria-label={tr('remote.manageDeviceByName', {
          value: device.name + ' #' + device.id.slice(0, 8),
        })}
        onClick={open}
      >
        <Icon name="terminal" className="text-teal-d" />
        <span className="flex flex-1 min-w-0 flex-wrap items-center gap-x-2">
          <bdi className="text-ink font-medium">{device.name}</bdi>
          <span className="mono text-code text-mute-strong">#{device.id.slice(0, 8)}</span>
        </span>
        <Presence online={device.online} />
        <Arrow />
      </button>
      <ConnectorStatus device={device} />
    </div>
  );
}

function SettingRow({
  icon,
  label,
  action,
  value,
  onClick,
  disabled = false,
}: {
  icon: IconName;
  label: string;
  action?: string;
  value: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={action || label}
      disabled={disabled}
      onClick={onClick}
      className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-2 sm:gap-3 w-full min-h-14 py-3 border-t border-line text-left text-body-small sm:text-body text-ink cursor-pointer transition-colors enabled:hover:bg-teal/5 enabled:hover:text-teal-d disabled:cursor-not-allowed"
    >
      <Icon name={icon} size={19} className="text-teal-d" />
      <span className="font-medium">{label}</span>
      <span className="max-w-32 sm:max-w-56 text-right text-code sm:text-body-small text-ink2">
        {value}
      </span>
      <Arrow />
    </button>
  );
}

/** 编辑器仍独立读取最新版本。关闭、切换设备或变更范围时，过期响应不能覆盖新摘要。 */
function CollaborationState({ api, device }: { api: RemoteApi; device: RemoteEndpoint }) {
  const tr = useUiText();
  const [policy, setPolicy] = useState<CollaborationPolicy | null>();
  const id = device.id;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api.collaboration(id, signal).then(
      (result) => {
        if (!signal.aborted) setPolicy(result);
      },
      () => {
        if (!signal.aborted) setPolicy(null);
      },
    );
    return () => controller.abort();
  }, [api, id]);
  if (policy === undefined) return tr('ui.loading');
  if (!policy) return tr('remote.unknownStatus');
  if (policy.paused) return tr('common.pausedStatus');
  // 已撤销的默认权限可能仍有例外。失效项目不计入可见范围。
  const allowed = new Map(policy.projects.map((p) => [p.projectKey, p.access.directory]));
  const enabled = device.workspaces.length
    ? device.workspaces.some(
        (w) => allowed.get(collaborationProjectKey(w)) ?? policy.defaults.directory,
      )
    : policy.defaults.directory;
  return enabled ? tr('remote.collaborationOn') : tr('remote.collaborationOff');
}

function WorkspaceList({ device }: { device: RemoteEndpoint }) {
  const tr = useUiText();
  const groups = new Map<string, RemoteEndpoint['workspaces']>();
  for (const w of device.workspaces) {
    const name = clientName(w.harness);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(w);
  }
  return (
    <div className="space-y-3">
      <h3 className="text-ink text-body font-medium">
        {tr('remote.authorizedList')} · <bdi>{device.name}</bdi>
      </h3>
      {!groups.size && <p>{tr('remote.workspacesNotSynced')}</p>}
      {Array.from(groups, ([name, workspaces]) => (
        <details className="border-t border-line" key={name} open={groups.size === 1}>
          <summary className="cursor-pointer py-3 text-teal-d">
            {name} · {workspaces.length}
          </summary>
          <ul className="space-y-2 pl-4 mono text-code">
            {workspaces.map((w) => (
              <li key={JSON.stringify([w.installationId, w.workspaceId])}>
                <bdi>{w.label}</bdi>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

function OfflineHelp() {
  const tr = useUiText();
  return (
    <details className="border-t border-line py-2">
      <summary className="cursor-pointer py-2 text-teal-d">
        {tr('remote.checkComputerConnection')}
      </summary>
      Windows · PowerShell
      <code className="mono block select-all break-all">
        {installerTargets.windows.command} status
      </code>
      {tr('remote.linuxTerminal')}
      <code className="mono block select-all break-all">
        {installerTargets.linux.command} status
      </code>
      {tr('remote.macTerminal')}
      <code className="mono block select-all break-all">
        {installerTargets.macos.command} status
      </code>
    </details>
  );
}

interface Props {
  device?: RemoteEndpoint;
  notice?: string;
  api: RemoteApi;
  usable: boolean;
  pending: boolean;
  close: () => void;
  navigate: (dialog: Dialog) => void;
}

export function DeviceDetails({ device, notice, api, usable, pending, close, navigate }: Props) {
  const tr = useUiText();
  const [more, setMore] = useState(false);
  const [workspaces, setWorkspaces] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!more) return;
    const dismiss = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setMore(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [more]);

  const discovery = device?.discovery;
  const showList = workspaces && !!device;
  const top = (
    <>
      <button
        ref={back}
        type="button"
        className="flex min-h-8 max-sm:min-h-11 items-center gap-2 px-2 text-body-small text-ink2 cursor-pointer hover:text-teal-d"
        aria-label={showList ? tr('remote.backToDevices') : tr('remote.allDevices')}
        onClick={() => (showList ? setWorkspaces(false) : navigate({ kind: 'devices' }))}
      >
        <Icon name={showList ? 'back' : 'grid'} size={16} className="text-teal-d" />
        {showList ? tr('remote.backToDevices') : tr('remote.allDevicesTab')}
      </button>
      {device && !showList && (
        <div
          ref={menu}
          className="relative ml-auto"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setMore(false);
          }}
        >
          <button
            ref={trigger}
            type="button"
            aria-label={tr('remote.deviceMore')}
            aria-expanded={more}
            className="grid size-11 sm:size-8 place-items-center text-ink2 cursor-pointer hover:text-teal-d hover:bg-teal/5"
            onClick={() => setMore(!more)}
          >
            <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
              <path
                d="M4 12h.1m7.9 0h.1m7.9 0h.1"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="3"
              />
            </svg>
          </button>
          {more && (
            <div className="absolute right-0 top-full z-10 w-48 bg-strong border border-line p-2 shadow-lg">
              <p className="flex justify-between gap-2 border-b border-line px-2 py-2 text-code text-mute-strong">
                {tr('remote.deviceIdentifier')}{' '}
                <span className="mono text-ink" title={device.id}>
                  #{device.id.slice(0, 8)}
                </span>
              </p>
              <button
                type="button"
                className="min-h-11 w-full px-2 text-body-small text-left text-rose hover:bg-rose/5 cursor-pointer"
                onClick={() => navigate({ kind: 'revoke', device })}
              >
                {tr('remote.disconnectRevoke')}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );

  return (
    <Modal
      open
      title={showList ? tr('remote.authorizedList') : tr('remote.deviceDetails')}
      headerContent={top}
      onClose={() => {
        if (more) {
          setMore(false);
          trigger.current?.focus();
        } else close();
      }}
    >
      <div className="text-body-small text-ink2 [overflow-wrap:anywhere]">
        {!device ? (
          <p role="alert">{tr('remote.deviceNoLongerAvailable')}</p>
        ) : showList ? (
          <WorkspaceList device={device} />
        ) : (
          <div className="-m-6">
            <div className="relative flex items-center gap-3 sm:gap-5 overflow-hidden bg-gradient-to-r from-teal/5 to-transparent px-4 sm:px-6 py-5 sm:py-6">
              <span
                aria-hidden
                className="absolute -right-3 top-0 h-full w-14 -skew-x-[30deg] border-l border-teal/10 bg-teal/5"
              />
              <DeviceMark />
              <div className="relative min-w-0">
                <div className="flex items-center gap-x-2 flex-wrap">
                  <h3 className="text-subtitle sm:text-title font-semibold text-ink">
                    <bdi>{device.name}</bdi>
                  </h3>
                  <IconButton
                    name="edit"
                    title={tr('remote.renameDevice')}
                    aria-label={tr('remote.renameDeviceById', {
                      value: device.name,
                      value2: device.id.slice(0, 8),
                    })}
                    className="border-transparent text-mute-strong hover:text-teal-d hover:border-transparent"
                    size={16}
                    disabled={!usable}
                    onClick={() =>
                      navigate({
                        kind: 'rename',
                        id: device.id,
                        expectedName: device.name,
                        focusedId: device.id,
                      })
                    }
                  />
                  <Presence online={device.online} />
                </div>
                <div className="flex items-center flex-wrap gap-x-4 gap-y-1 pt-1 text-code text-mute-strong">
                  <ConnectorStatus device={device} />
                  {device.lastSeenAt && (
                    <span>{tr('remote.lastConnected', { value: time(device.lastSeenAt) })}</span>
                  )}
                </div>
              </div>
            </div>
            <div className="px-4 sm:px-6 pb-3">
              {usable && device.online && (
                <DeviceRuntime key={device.id} api={api} id={device.id} />
              )}
              {notice && (
                <p role="status" className="pb-3 text-teal-d">
                  {notice}
                </p>
              )}
              <SettingRow
                icon="bot"
                label={tr('remote.agentCollaboration')}
                disabled={!usable || pending}
                value={
                  usable && !pending ? (
                    <CollaborationState api={api} device={device} />
                  ) : (
                    tr('remote.unknownStatus')
                  )
                }
                onClick={() =>
                  navigate({ kind: 'collaboration', id: device.id, focusedId: device.id })
                }
              />
              {pending ? (
                <p role="status" className="border-t border-line py-3">
                  {usable ? tr('remote.refreshingScope') : tr('remote.syncInterrupted')}
                </p>
              ) : discovery ? (
                <>
                  <SettingRow
                    icon="filter"
                    label={tr('remote.discoveryScope')}
                    action={tr('remote.editScope')}
                    value={
                      discovery.mode === 'selected'
                        ? tr('remote.originalFoldersOnly')
                        : tr('remote.autoDiscovery')
                    }
                    onClick={() => navigate({ kind: 'discovery', id: device.id })}
                  />
                  {!!(discovery.excludedHarnesses.length + discovery.excludedProjects.length) && (
                    <p className="pb-3 text-code text-mute-strong">
                      {tr('remote.exclusionCounts', {
                        value: discovery.excludedHarnesses.length,
                        value2: discovery.excludedProjects.length,
                      })}
                    </p>
                  )}
                </>
              ) : (
                <p className="border-t border-line py-3">{tr('remote.upgradeForDiscovery')}</p>
              )}
              <SettingRow
                icon="folder"
                label={tr('remote.authorizedList')}
                action={tr('remote.authorizedWorkspaces')}
                value={tr('remote.authorizedCount', { value: device.workspaces.length })}
                onClick={() => {
                  setWorkspaces(true);
                  back.current?.focus();
                }}
              />
              {!device.online && <OfflineHelp />}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
