import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  userCodeSchema,
  type DiscoveryPolicy,
  type RemoteEndpoint,
  type RemoteSession,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { Button, Field, IconButton, Input, Modal, Select, Toggle } from '../../ui';
import { HttpError } from '../../lib/http';
import {
  installerTargets,
  useConnectorInstaller,
  unixInstallCommand,
  windowsInstallCommand,
  type InstallerOS,
} from './connector-install';
import { DiscoveryEditor, clientId, clientName, clientNames } from './DiscoveryEditor';
import { DeviceSettings } from './DeviceSettings';
import { CollaborationDialog } from './CollaborationDialog';
import { DeviceDetails, DeviceListItem } from './DeviceDetails';
import type { RemoteApi } from '../../lib/remote-api';
import { failure, type useDirectory } from './use-remote';
import { awaiting, type Commands } from './use-commands';
import { Receipt } from './SessionInfo';
import { canCreateWorkspace, groupKey, workspaceKey } from './session-directory';
import { AccessWarning, accessLabels } from './SessionControls';

export type Dialog =
  | { kind: 'devices'; notice?: string; id?: string }
  | { kind: 'rename'; id: string; expectedName: string; focusedId?: string }
  | { kind: 'discovery'; id: string }
  | { kind: 'collaboration'; id: string; focusedId?: string }
  | { kind: 'pair' }
  | { kind: 'authorize'; lookup: Parameters<RemoteApi['previewAuthorization']>[0] }
  | { kind: 'create'; group?: string; commandId?: string }
  | { kind: 'all' }
  | { kind: 'revoke'; device: RemoteEndpoint }
  | { kind: 'clear'; session: RemoteSession };
const titles = {
  get devices() {
    return uiText('remote.manageDevices');
  },
  get pair() {
    return uiText('remote.pairDevice');
  },
  get create() {
    return uiText('remote.newSession');
  },
  get revoke() {
    return uiText('remote.revokeDevice');
  },
  get all() {
    return uiText('remote.revokeAll');
  },
  get clear() {
    return uiText('remote.clearCloudSessions');
  },
};

// 手动指定安装参数时仅使用 CLI 支持的固定组合，自动发现不传 --harness。
const clients = [
  { id: 'codex', label: clientNames.codex },
  { id: 'kimi-desktop', label: clientNames['kimi-desktop'] },
  { id: 'kimi-web', label: clientNames['kimi-web'] },
  { id: 'codex,kimi-desktop', label: 'Codex + Kimi Code Desktop' },
  { id: 'codex,kimi-web', label: 'Codex + Kimi Code Web' },
  { id: 'deepseek-harness', label: clientNames['deepseek-harness'] },
  { id: 'claude-code', label: clientNames['claude-code'] },
  { id: 'antigravity', label: clientNames.antigravity },
];

interface Props {
  api: RemoteApi;
  devices: RemoteEndpoint[];
  scopeChanged: (endpointId: string) => void;
  pendingScopes: string[];
  targets: { device: RemoteEndpoint; workspace: RemoteWorkspace; key: string }[];
  dialog: Exclude<Dialog, { kind: 'authorize' | 'rename' }>;
  setDialog: Dispatch<SetStateAction<Dialog | undefined>>;
  remove: ReturnType<typeof useDirectory>['remove'];
  commands: Commands;
  usable: boolean;
}

/** 只说明本人已授权的在线工作区。发现设置中的排除项不能用于解释或补全新建目标。 */
function AntigravityCreationHelp({
  devices,
  group,
  expanded,
}: Pick<Props, 'devices'> & { group?: string; expanded: boolean }) {
  const tr = useUiText();
  const blocked = devices.flatMap((device) =>
    device.online
      ? device.workspaces
          .filter(
            (w) =>
              w.harness === 'antigravity' &&
              (!group || group === groupKey(device, w)) &&
              !canCreateWorkspace(w),
          )
          .map((w) => ({ device, w }))
      : [],
  );
  if (!blocked.length) return null;
  // Older devices may not report a channel. Show both sets of instructions
  // then, without treating platform information as permission to create.
  const setup = blocked.filter(({ w }) => w.antigravityProject !== 'ambiguous');
  return (
    <details open={expanded} className="space-y-2 [overflow-wrap:anywhere]">
      <summary className="cursor-pointer text-teal-d">
        {tr('remote.antigravityCreationHelp')}
      </summary>
      {blocked.map(({ device, w }) => (
        <p key={workspaceKey(device, w)}>
          <bdi>
            {device.name} #{device.id.slice(0, 8)} · {w.label}
          </bdi>{' '}
          ·{' '}
          {w.antigravityProject === 'ambiguous'
            ? tr('remote.antigravityAmbiguous')
            : w.antigravityProject === 'unavailable'
              ? tr('remote.antigravityUnavailable')
              : tr('remote.antigravityNotEnabled')}
        </p>
      ))}
      {setup.some(
        ({ device }) => !device.connectorUpdate || device.connectorUpdate.channel === 'linux-x64',
      ) && <p>{tr('remote.antigravityCli')}</p>}
      {setup.some(({ device }) => device.connectorUpdate?.channel !== 'linux-x64') && (
        <p>{tr('remote.antigravitySetup')}</p>
      )}
    </details>
  );
}

// 选择属于当前目标和在线能力。切换目标、能力变化或掉线时由 key 重置，避免沿用上次的高权限。
function CreateSession({
  target,
  commands,
  usable,
  onSubmitted,
}: Pick<Props, 'commands' | 'usable'> & {
  target?: Props['targets'][number];
  onSubmitted: (commandId: string) => void;
}) {
  const tr = useUiText();
  const [choice, setChoice] = useState('native');
  const antigravity = target?.workspace.harness === 'antigravity';
  const modes = !antigravity ? target?.workspace.createAccessModes : undefined;
  const claude = target && clientId(target.workspace.harness) === 'claude-code';
  const mode = modes?.find((item) => item === choice);
  const disabled = !target || !usable || (claude && !modes) || awaiting(commands.operations.create);
  const create = () => {
    if (!target || disabled || (choice !== 'native' && !mode)) return;
    const commandId = commands.submit(target.device.id, {
      kind: 'create',
      installationId: target.workspace.installationId,
      workspaceId: target.workspace.workspaceId,
      // 老设备只认识裸 create。新设备显式选择原生默认，不从上次会话推测实际权限。
      ...(antigravity
        ? { access: 'native' as const, antigravityProject: target.workspace.antigravityProject }
        : modes && { access: mode ?? ('native' as const) }),
    });
    if (commandId) onSubmitted(commandId);
  };
  return (
    <>
      {target && (
        <p className="[overflow-wrap:anywhere]">
          {target.device.name} #{target.device.id.slice(0, 8)} ·{' '}
          {clientName(target.workspace.harness)} · {target.workspace.label}
        </p>
      )}
      {antigravity ? (
        <p>{tr('remote.antigravityCreate')}</p>
      ) : modes ? (
        <>
          <Field label={tr('remote.initialPermissions')}>
            <Select value={choice} disabled={disabled} onChange={(e) => setChoice(e.target.value)}>
              <option value="native">{tr('remote.nativeSettings')}</option>
              {modes.map((item) => (
                <option key={item} value={item}>
                  {claude && item === 'manual' ? tr('remote.manualApproval') : accessLabels[item]}
                </option>
              ))}
            </Select>
          </Field>
          <AccessWarning mode={mode} />
        </>
      ) : target ? (
        <p>
          {clientId(target.workspace.harness) === 'codex'
            ? tr('remote.legacyCodex')
            : clientId(target.workspace.harness) === 'deepseek-harness'
              ? tr('remote.deepSeekPermissions')
              : tr('remote.noInitialPermissions')}
        </p>
      ) : null}
      {claude && <p>{tr('remote.claudeBackground')}</p>}
      <Button variant="primary" disabled={disabled} onClick={create}>
        {tr('remote.createSession')}
      </Button>
    </>
  );
}

export function AccessDialog({
  api,
  devices,
  scopeChanged,
  pendingScopes,
  targets,
  dialog,
  setDialog,
  remove,
  commands,
  usable,
}: Props) {
  const tr = useUiText();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [invalidCode, setInvalidCode] = useState(false);
  const [os, setOS] = useState<InstallerOS>('windows');
  const unix = os !== 'windows';
  const [fixed, setFixed] = useState(false);
  const [preferredClient, setClient] = useState('all');
  // The target device may differ from the phone used for pairing. A platform
  // switch keeps project restrictions and never widens a specific client scope.
  const client =
    fixed && preferredClient === 'all'
      ? 'codex'
      : unix
        ? preferredClient.replace('kimi-desktop', 'kimi-web')
        : preferredClient;
  const availableClients = unix
    ? clients.filter((item) => !item.id.includes('kimi-desktop'))
    : clients;
  const clientField = (
    <Field
      label={tr('remote.clientToConnect')}
      hint={
        unix
          ? tr('remote.kimiViaWeb', { value: installerTargets[os].shell })
          : tr('remote.kimiChooseClient')
      }
    >
      <Select
        value={client}
        onChange={(event) => {
          const value = event.target.value;
          if ((!fixed && value === 'all') || availableClients.some((c) => c.id === value))
            setClient(value);
          setCopyStatus(undefined);
        }}
      >
        {!fixed && <option value="all">{tr('remote.discoverClients')}</option>}
        {availableClients.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </Select>
    </Field>
  );
  const editing = dialog.kind === 'discovery' ? devices.find((d) => d.id === dialog.id) : undefined;
  const [copyStatus, setCopyStatus] = useState<{ command: string; message: string }>();
  // 从分组进入时仍用实时目录中的工作区。仅首次且唯一可选时预选，绝不自动提交。
  const [key, setKey] = useState(() =>
    dialog.kind === 'create' && dialog.group && targets.length === 1 ? targets[0].key : '',
  );
  const target = targets.find((t) => t.key === key);
  // 原目标随租约下线后，即使新目录出现同名同 ID 的工作区，也要求用户重新选择。
  useEffect(() => {
    if (key && !target) setKey('');
  }, [key, target]);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const { origins, release } = useConnectorInstaller(dialog.kind === 'pair', os);
  const preview = useRef<HTMLDetailsElement>(null);
  // 只拼接上面白名单里的客户端。命令不包含本页 URL、配对码或凭据。
  const harness =
    client === 'all' || (fixed && client === 'codex') ? '' : ' --harness "' + client + '"';
  // 新命令用终端取值，用户无需编辑长命令，路径中的 $ 等符号也不会被当成脚本解析。
  const directory = release
    ? " --name (Read-Host '设备名') --workspace (Read-Host '项目绝对路径')"
    : ' --name "我的电脑" --workspace "D:\\项目目录"';
  const options = (fixed ? directory : '') + harness;
  const install =
    !origins || release === undefined
      ? ''
      : unix
        ? unixInstallCommand(os, origins, release, harness, fixed)
        : release
          ? windowsInstallCommand(origins, release, options)
          : '.\\chamber-connector.exe install --server ' + origins.server + options;
  const copyInstall = async () => {
    if (!install) return;
    try {
      await navigator.clipboard.writeText(install);
      setCopyStatus({
        command: install,
        message:
          fixed && !unix && !release
            ? tr('remote.copiedReplacePath')
            : tr('remote.installCommandCopied'),
      });
    } catch {
      if (preview.current) preview.current.open = true;
      setCopyStatus({ command: install, message: tr('remote.clipboardUnavailable') });
    }
  };
  const close = () => {
    if (!busy) setDialog(undefined);
  };

  const saveDiscovery = async (policy: DiscoveryPolicy) => {
    if (!editing || operation.current || !usable || pendingScopes.includes(editing.id)) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    try {
      await api.updateDiscovery(editing.id, policy, controller.signal);
      if (controller.signal.aborted) return;
      scopeChanged(editing.id);
      setDialog({
        kind: 'devices',
        id: editing.id,
        notice: tr('remote.scopeSaved', { value: editing.name }),
      });
    } catch (e) {
      if (controller.signal.aborted) return;
      // 可能已提交但回执丢失。重新读取目录核实，不重放 PUT。
      scopeChanged(editing.id);
      setError(
        e instanceof HttpError && e.status === 409
          ? tr('remote.scopeConflict')
          : tr('remote.saveUnconfirmed'),
      );
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const confirm = async () => {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError('');
    try {
      if (dialog.kind === 'clear') {
        await api.clear(signal, dialog.session.id);
        if (!signal.aborted) {
          remove(undefined, dialog.session.id);
          setDialog(undefined);
        }
      } else if (dialog.kind === 'all' || dialog.kind === 'revoke') {
        const id = dialog.kind === 'revoke' ? dialog.device.id : undefined;
        await api.revoke(signal, id);
        if (!signal.aborted) {
          remove(id);
          setDialog(undefined);
        }
      }
    } catch (e) {
      if (!signal.aborted) setError(failure(e));
    } finally {
      operation.current = null;
      setBusy(false);
    }
  };

  if (dialog.kind === 'devices' && dialog.id) {
    return (
      <DeviceDetails
        key={dialog.id}
        api={api}
        device={devices.find((d) => d.id === dialog.id)}
        pending={pendingScopes.includes(dialog.id)}
        notice={dialog.notice}
        usable={usable}
        close={close}
        navigate={setDialog}
      />
    );
  }

  if (dialog.kind === 'collaboration') {
    return (
      <CollaborationDialog
        key={dialog.id}
        api={api}
        device={devices.find((d) => d.id === dialog.id)}
        usable={usable && !pendingScopes.includes(dialog.id)}
        close={close}
        back={(notice) => setDialog({ kind: 'devices', id: dialog.focusedId, notice })}
      />
    );
  }

  if (dialog.kind === 'discovery') {
    const back = () => setDialog({ kind: 'devices', id: dialog.id });
    return editing?.discovery ? (
      <DiscoveryEditor
        key={editing.id}
        deviceName={editing.name}
        discovery={editing.discovery}
        busy={busy}
        usable={usable && !pendingScopes.includes(editing.id)}
        error={error || (!usable ? tr('remote.syncInterrupted') : '')}
        save={saveDiscovery}
        close={close}
        back={back}
      />
    ) : (
      <DeviceSettings title={tr('remote.discoveryScope')} busy={busy} close={close} back={back}>
        <p role="alert">{tr('remote.deviceUnavailableRefresh')}</p>
      </DeviceSettings>
    );
  }

  return (
    <Modal open onClose={close} title={titles[dialog.kind]}>
      <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
        {dialog.kind === 'devices' ? (
          <>
            {dialog.notice && (
              <p role="status" className="text-teal-d">
                {dialog.notice}
              </p>
            )}
            {!devices.length && <p>{tr('remote.noPairedDevices')}</p>}
            {devices.map((device) => (
              <DeviceListItem
                key={device.id}
                device={device}
                open={() => setDialog({ kind: 'devices', id: device.id })}
              />
            ))}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Button
                variant="primary"
                icon="link"
                disabled={!usable}
                onClick={() => setDialog({ kind: 'pair' })}
              >
                {tr('remote.pairDevice')}
              </Button>
              {!!devices.length && (
                <Button variant="ghost" size="sm" onClick={() => setDialog({ kind: 'all' })}>
                  {tr('remote.revokeAll')}
                </Button>
              )}
            </div>
          </>
        ) : dialog.kind === 'pair' ? (
          <>
            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <h3 className="font-medium text-ink">{tr('remote.installStep')}</h3>
                {release && (
                  <span className="mono text-code text-teal-d">
                    {os === 'macos' ? 'arm64' : 'x64'} · v{release.version}
                  </span>
                )}
              </div>
              <Field label={tr('remote.targetSystem')}>
                <Select
                  value={os}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value !== 'windows' && value !== 'linux' && value !== 'macos') return;
                    setOS(value);
                    setCopyStatus(undefined);
                  }}
                >
                  <option value="windows">Windows x64</option>
                  <option value="linux">{tr('remote.linuxWsl')}</option>
                  <option value="macos">macOS · Apple Silicon</option>
                </Select>
              </Field>
              {!origins ? (
                <p role="status">{tr('remote.secureOriginRequired')}</p>
              ) : release === undefined ? (
                <p role="status">{tr('remote.loadingInstallManifest')}</p>
              ) : os === 'macos' ? (
                <p role="status">
                  {tr('remote.macStartup', {
                    value: release
                      ? tr('remote.macInstallInstructions')
                      : tr('remote.macInstallerMissing'),
                  })}
                </p>
              ) : os === 'linux' ? (
                <p role="status">
                  {tr('remote.linuxStartup', {
                    value: release
                      ? tr('remote.linuxInstallInstructions')
                      : tr('remote.linuxInstallerMissing'),
                  })}
                </p>
              ) : release ? (
                <p>{tr('remote.windowsInstallInstructions')}</p>
              ) : (
                <p role="status">{tr('remote.windowsInstallerMissing')}</p>
              )}
              {install && (
                <>
                  {fixed ? (
                    <p>
                      {tr('remote.workspaceLimit', {
                        value:
                          release || unix
                            ? tr('remote.workspaceInput')
                            : tr('remote.replaceWorkspace'),
                      })}{' '}
                      <code>--workspace</code>
                      {tr('common.period')}
                    </p>
                  ) : (
                    <p>
                      {tr('remote.autoDiscoverIntro')}
                      {client === 'all'
                        ? tr('remote.allSupportedClients')
                        : clients.find((item) => item.id === client)?.label}
                      {tr('remote.autoDiscoverOutro')}
                    </p>
                  )}
                  {!release && (
                    <pre className="bg-inverse text-on-inverse mono text-code whitespace-pre-wrap p-3 select-all">
                      {install}
                    </pre>
                  )}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Button variant="primary" icon="copy" onClick={copyInstall}>
                      {tr('remote.copyInstall')}
                    </Button>
                    {release && (
                      <details ref={preview} className="min-w-0 max-w-full">
                        <summary className="cursor-pointer py-2 text-teal-d">
                          {tr('remote.showCommand')}
                        </summary>
                        <pre className="max-h-48 overflow-auto bg-inverse text-on-inverse mono text-code whitespace-pre-wrap p-3 select-all">
                          {install}
                        </pre>
                      </details>
                    )}
                    {copyStatus?.command === install && (
                      <span role="status">{copyStatus.message}</span>
                    )}
                  </div>
                  <details>
                    <summary className="cursor-pointer py-2 text-teal-d font-medium">
                      {tr('remote.advancedScope')}
                    </summary>
                    <div className="space-y-3 pb-3">
                      <Toggle
                        label={tr('remote.specifiedFolders')}
                        checked={fixed}
                        onChange={(value) => {
                          setFixed(value);
                          setCopyStatus(undefined);
                        }}
                      />
                      {clientField}
                    </div>
                  </details>
                  {!release && client === 'codex' && fixed && (
                    <p>
                      {tr('remote.temporaryPairingPrefix')} <code>install</code>{' '}
                      {tr('remote.replaceWith')} <code>pair</code>
                      {tr('remote.temporaryPairingSuffix')}
                    </p>
                  )}
                  <p>{tr('remote.localHistoryHint')}</p>
                  {unix && (
                    <p>
                      {tr('remote.joinTaskCodex')} <code>app-server</code>
                      {tr('remote.joinTaskKimi')} <code>kimi web</code>
                      {tr('remote.standaloneTui')}
                      {os === 'macos' ? (
                        <>
                          {tr('remote.preferDshDesktop')} <code>dsh web</code>
                          {tr('common.period')}
                        </>
                      ) : (
                        <>
                          {tr('remote.useDsh')} <code>dsh web</code>
                          {tr('common.period')}
                        </>
                      )}
                      {tr('remote.restartDsh')}
                    </p>
                  )}
                  {(client === 'all' || client === 'antigravity') &&
                    (os === 'linux' ? (
                      <p>{tr('remote.antigravityCli')}</p>
                    ) : (
                      <>
                        <p>{tr('remote.antigravityDesktop')}</p>
                        {client === 'antigravity' && <p>{tr('remote.antigravitySetup')}</p>}
                      </>
                    ))}
                  {!unix && (client === 'all' || client.includes('kimi-')) && (
                    <p>
                      {tr('remote.joinKimi')} <code>kimi web</code>
                      {tr('remote.kimiTuiUnavailable')}
                    </p>
                  )}
                  {!unix && (client === 'all' || client.includes('deepseek-harness')) && (
                    <p>{tr('remote.windowsRestartDsh')}</p>
                  )}
                  {(client === 'all' || client === 'claude-code') && (
                    <p>
                      {tr('remote.claudeHooks')} <code>claude</code>
                      {tr('remote.claudeHistory')}
                    </p>
                  )}
                </>
              )}
            </section>
            <section className="space-y-2 border-t border-line pt-4">
              <h3 className="font-medium text-ink">{tr('remote.confirmStep')}</h3>
              <p>{tr('remote.confirmInstructions')}</p>
              {release && (
                <p>
                  {tr('remote.connectorReinstall', { value: !unix && tr('remote.restartChatGpt') })}
                </p>
              )}
              <form
                className="flex flex-wrap items-start gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy || !usable) return;
                  const parsed = userCodeSchema.safeParse(code);
                  if (!parsed.success) {
                    setInvalidCode(true);
                    return;
                  }
                  setDialog({ kind: 'authorize', lookup: { userCode: parsed.data } });
                }}
              >
                <Field
                  className="flex-1 min-w-32"
                  label={tr('remote.shortCode')}
                  error={invalidCode ? tr('remote.shortCodeRequired') : undefined}
                >
                  <Input
                    className="mono uppercase tracking-code"
                    placeholder="ABC 234"
                    autoCapitalize="characters"
                    autoComplete="one-time-code"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="go"
                    value={code}
                    onChange={(event) => {
                      setCode(event.target.value);
                      setInvalidCode(false);
                    }}
                  />
                </Field>
                <Button
                  className="mt-6 shrink-0"
                  type="submit"
                  disabled={busy || !usable || !code.trim()}
                >
                  {tr('remote.viewRequest')}
                </Button>
              </form>
            </section>
            <DesktopInstructions key={os} os={os} client={client} />
          </>
        ) : dialog.kind === 'create' ? (
          <>
            {targets.length ? (
              <>
                <Field
                  label={tr('remote.devicesAndWorkspaces')}
                  hint={tr('remote.availableProjectsOnly')}
                >
                  <Select
                    value={target?.key ?? ''}
                    disabled={awaiting(commands.operations.create)}
                    onChange={(e) => {
                      setKey(e.target.value);
                      if (dialog.commandId) setDialog({ ...dialog, commandId: undefined });
                    }}
                  >
                    <option value="">{tr('remote.chooseWorkspace')}</option>
                    {targets.map((t) => (
                      <option key={t.key} value={t.key}>
                        {t.device.name} #{t.device.id.slice(0, 8)} ·{' '}
                        {clientName(t.workspace.harness)} · {t.workspace.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <CreateSession
                  key={JSON.stringify([target?.key, target?.workspace.createAccessModes, usable])}
                  target={target}
                  commands={commands}
                  usable={
                    usable &&
                    !(dialog.commandId && commands.operations.create?.result.state === 'applied')
                  }
                  onSubmitted={(commandId) => setDialog({ ...dialog, commandId })}
                />
              </>
            ) : (
              <p>{tr('remote.noOnlineWorkspaces')}</p>
            )}
            <AntigravityCreationHelp
              devices={devices}
              group={dialog.group}
              expanded={!targets.length}
            />
            <Receipt commands={commands} id="create" />
          </>
        ) : (
          <>
            {dialog.kind === 'clear' ? (
              <p>
                {tr('remote.clearCloudWarning', {
                  value: dialog.session.title || tr('remote.untitledSession'),
                })}
              </p>
            ) : (
              <p>
                {dialog.kind === 'all'
                  ? tr('remote.revokeAllWarning')
                  : tr('remote.revokeDeviceWarning', {
                      value:
                        devices.find((d) => d.id === dialog.device.id)?.name ?? dialog.device.name,
                      value2: dialog.device.id.slice(0, 8),
                    })}
                {tr('remote.pairAgainWarning')}
              </p>
            )}
            {dialog.kind !== 'clear' && (
              <p className="border-l-2 border-amber pl-3">{tr('remote.cloudRetentionWarning')}</p>
            )}
            <div className="flex flex-wrap gap-3">
              <Button
                disabled={busy}
                onClick={() => {
                  if (dialog.kind === 'revoke')
                    setDialog({ kind: 'devices', id: dialog.device.id });
                  else if (dialog.kind === 'all') setDialog({ kind: 'devices' });
                  else close();
                }}
              >
                {tr('common.cancel')}
              </Button>
              <Button variant="dark" loading={busy} onClick={confirm}>
                {dialog.kind === 'clear' ? tr('remote.confirmClear') : tr('common.confirmRevoke')}
              </Button>
            </div>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}

function DesktopInstructions({ client, os }: { client: string; os: InstallerOS }) {
  const tr = useUiText();
  const [action, setAction] = useState('status');
  const [notice, setNotice] = useState<{ command: string; text: string }>();
  const command = installerTargets[os].command + ' ' + action;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setNotice({ command, text: tr('remote.commandCopied', { value: action }) });
    } catch {
      setNotice({ command, text: tr('remote.copyCommandManually') });
    }
  };
  return (
    <details className="space-y-2 border-t border-line">
      <summary className="cursor-pointer py-3 text-teal-d font-medium">
        {tr('remote.connectionStep')}
      </summary>
      <p>{tr('remote.updateWhenIdle', { value: os === 'linux' && tr('remote.manualStartup') })}</p>
      <div className="flex items-center gap-2">
        <Select
          aria-label={tr('remote.managementCommand', { value: installerTargets[os].shell })}
          value={action}
          onChange={(event) => {
            const value = event.target.value;
            if (value !== 'status' && value !== 'update --check' && value !== 'update') return;
            setAction(value);
            setNotice(undefined);
          }}
        >
          <option value="status">{tr('remote.connectionStatus')}</option>
          <option value="update --check">{tr('remote.checkVersion')}</option>
          <option value="update">{tr('remote.requestUpdate')}</option>
        </Select>
        <IconButton
          className="shrink-0"
          name="copy"
          aria-label={tr('remote.copyManagementCommand')}
          title={tr('remote.copyManagementCommand')}
          onClick={copy}
        />
      </div>
      {notice?.command === command && <p role="status">{notice.text}</p>}
      <pre className="mono text-code whitespace-pre-wrap bg-inverse text-on-inverse p-3 select-all">
        {command}
      </pre>
      {os === 'windows' && (
        <p>
          {tr('remote.legacyStatus')} <code className="mono">.\chamber-connector.exe status</code>
          {tr('common.period')}
        </p>
      )}
      {os === 'windows' && (client === 'all' || client.includes('codex')) && (
        <p>
          {tr('remote.codexDesktopPrefix')} <code>waitingForDesktop</code>
          {tr('remote.codexDesktopWarning')}
        </p>
      )}
      {os === 'windows' && client === 'codex' && (
        <p>
          {tr('remote.afterTemporaryPairing')}{' '}
          <code className="mono">.\chamber-connector.exe desktop --once</code>{' '}
          {tr('remote.leaveTerminalOpen')}
        </p>
      )}
      <p>
        {tr('remote.installedPrefix')} <code>status</code> {tr('remote.replaceWith')}{' '}
        <code>stop</code> {tr('remote.pauseUntilLogin')} <code>start</code>{' '}
        {tr('remote.manualStartSuffix')} <code>uninstall</code> {tr('remote.uninstallEffect')}
      </p>
    </details>
  );
}
