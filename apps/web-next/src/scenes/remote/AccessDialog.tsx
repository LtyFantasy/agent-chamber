import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  userCodeSchema,
  type DiscoveryPolicy,
  type Pairing,
  type RemoteEndpoint,
  type RemoteSession,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { Button, Field, IconButton, Input, Modal, Select, StatusDot, Toggle } from '../../ui';
import { HttpError } from '../../lib/http';
import {
  installerTargets,
  useConnectorInstaller,
  unixInstallCommand,
  windowsInstallCommand,
  type InstallerOS,
} from './connector-install';
import { DiscoveryEditor, clientId, clientName, clientNames } from './DiscoveryEditor';
import { CollaborationDialog } from './CollaborationDialog';
import { ConnectorStatus } from './ConnectorStatus';
import type { RemoteApi } from '../../lib/remote-api';
import { failure, type useDirectory } from './use-remote';
import { awaiting, type Commands } from './use-commands';
import { Receipt, time } from './SessionInfo';
import { AccessWarning, accessLabels } from './SessionControls';

export type Dialog =
  | { kind: 'devices'; notice?: string; id?: string }
  | { kind: 'rename'; id: string; expectedName: string; focusedId?: string }
  | { kind: 'discovery'; id: string }
  | { kind: 'collaboration'; id: string; focusedId?: string }
  | { kind: 'pair' }
  | { kind: 'authorize'; lookup: Parameters<RemoteApi['previewAuthorization']>[0] }
  | { kind: 'create'; group?: string }
  | { kind: 'all' }
  | { kind: 'revoke'; device: RemoteEndpoint }
  | { kind: 'clear'; session: RemoteSession };
const titles = {
  devices: '管理设备',
  discovery: '发现范围',
  pair: '配对设备',
  create: '新建会话',
  revoke: '撤销设备授权',
  all: '撤销全部授权',
  clear: '清除云端会话',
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

// 选择属于当前目标和在线能力。切换目标、能力变化或掉线时由 key 重置，避免沿用上次的高权限。
function CreateSession({
  target,
  commands,
  usable,
}: Pick<Props, 'commands' | 'usable'> & { target?: Props['targets'][number] }) {
  const [choice, setChoice] = useState('native');
  const modes = target?.workspace.createAccessModes;
  const claude = target && clientId(target.workspace.harness) === 'claude-code';
  const mode = modes?.find((item) => item === choice);
  const disabled = !target || !usable || (claude && !modes) || awaiting(commands.operations.create);
  const create = () => {
    if (!target || disabled || (choice !== 'native' && !mode)) return;
    commands.submit(target.device.id, {
      kind: 'create',
      installationId: target.workspace.installationId,
      workspaceId: target.workspace.workspaceId,
      // 老设备只认识裸 create。新设备显式选择原生默认，不从上次会话推测实际权限。
      ...(modes && { access: mode ?? ('native' as const) }),
    });
  };
  return (
    <>
      {target && (
        <p className="[overflow-wrap:anywhere]">
          {target.device.name} #{target.device.id.slice(0, 8)} ·{' '}
          {clientName(target.workspace.harness)} · {target.workspace.label}
        </p>
      )}
      {modes ? (
        <>
          <Field label="初始权限">
            <Select value={choice} disabled={disabled} onChange={(e) => setChoice(e.target.value)}>
              <option value="native">跟随原生设置</option>
              {modes.map((item) => (
                <option key={item} value={item}>
                  {claude && item === 'manual' ? '手动审批（default）' : accessLabels[item]}
                </option>
              ))}
            </Select>
          </Field>
          <AccessWarning mode={mode} />
        </>
      ) : target ? (
        <p>
          {clientId(target.workspace.harness) === 'codex'
            ? '此设备使用旧版连接器，新建 Codex 会话从只读开始。'
            : clientId(target.workspace.harness) === 'deepseek-harness'
              ? '新会话跟随 DeepSeek Harness 的原生设置。请在创建后核对权限。'
              : '此设备不支持选择初始权限。请在创建后核对原生权限。'}
        </p>
      ) : null}
      {claude && (
        <p>由电脑上的 Claude Code 在后台新建会话。若尚未信任项目，请先在电脑端打开并确认。</p>
      )}
      <Button variant="primary" disabled={disabled} onClick={create}>
        创建会话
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
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pair, setPair] = useState<Pairing>();
  const [code, setCode] = useState('');
  const [invalidCode, setInvalidCode] = useState(false);
  const [expired, setExpired] = useState(false);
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
  const editing = dialog.kind === 'discovery' ? devices.find((d) => d.id === dialog.id) : undefined;
  const [copyStatus, setCopyStatus] = useState<{ command: string; message: string }>();
  // 从分组进入时仍用实时目录中的工作区。仅首次且唯一可选时预选，绝不自动提交。
  const [key, setKey] = useState(() =>
    dialog.kind === 'create' && dialog.group && targets.length === 1 ? targets[0].key : '',
  );
  const focusedId = dialog.kind === 'devices' ? dialog.id : undefined;
  const managed = focusedId ? devices.filter((d) => d.id === focusedId) : devices;
  const target = targets.find((t) => t.key === key);
  // 原目标随租约下线后，即使新目录出现同名同 ID 的工作区，也要求用户重新选择。
  useEffect(() => {
    if (key && !target) setKey('');
  }, [key, target]);
  const operation = useRef<AbortController | null>(null);
  const initial = useRef(devices.map((d) => d.id));
  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    if (!pair) return;
    const timer = setTimeout(
      () => {
        setExpired(true);
        setPair(undefined);
      },
      Date.parse(pair.expiresAt) - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [pair]);
  // 目录只报告新增设备，不能据此断言本次码已消费或提前隐藏尚可使用的码。
  const joined = pair && devices.filter((d) => !initial.current.includes(d.id));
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
          fixed && !unix && !release ? '已复制安装命令，请替换项目目录。' : '已复制安装命令。',
      });
    } catch {
      if (preview.current) preview.current.open = true;
      setCopyStatus({ command: install, message: '无法访问剪贴板，请选中命令手动复制。' });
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
        notice: '已保存「' + editing.name + '」的发现范围。设备连接后将按新范围同步。',
      });
    } catch (e) {
      if (controller.signal.aborted) return;
      // 可能已提交但回执丢失。重新读取目录核实，不重放 PUT。
      scopeChanged(editing.id);
      setError(
        e instanceof HttpError && e.status === 409
          ? '设置已变更，未覆盖其他修改。请返回设备列表核对。'
          : '未能确认保存结果。请检查连接，返回设备列表核对后再操作。',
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
      if (dialog.kind === 'pair') {
        initial.current = devices.map((d) => d.id);
        const code = await api.pair(signal);
        if (!signal.aborted) {
          setPair(code);
          setExpired(false);
        }
      } else if (dialog.kind === 'clear') {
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
            {managed.length === 0 && <p>{focusedId ? '此设备已不可用。' : '还没有配对的设备。'}</p>}
            {managed.map((d) => (
              <div key={d.id} className="border-b border-line pb-4 space-y-2">
                <div className="flex items-center gap-2">
                  <StatusDot status={d.online ? 'online' : 'offline'} />
                  <strong className="min-w-0 text-ink">
                    <bdi>{d.name}</bdi>
                  </strong>
                  <IconButton
                    name="edit"
                    title="重命名设备"
                    aria-label={'重命名设备 ' + d.name + ' #' + d.id.slice(0, 8)}
                    className="shrink-0 border-transparent text-teal-d"
                    size={17}
                    disabled={!usable}
                    onClick={() =>
                      setDialog({ kind: 'rename', id: d.id, expectedName: d.name, focusedId })
                    }
                  />
                  <span className="ml-auto shrink-0">{d.online ? '在线' : '离线'}</span>
                </div>
                <ConnectorStatus device={d} />
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mono text-code" title={d.id}>
                    #{d.id.slice(0, 8)}
                  </span>
                  <Button
                    size="sm"
                    className="ml-auto shrink-0"
                    disabled={!usable || pendingScopes.includes(d.id)}
                    onClick={() => setDialog({ kind: 'collaboration', id: d.id, focusedId })}
                  >
                    Agent 协作
                  </Button>
                  <Button
                    size="sm"
                    className="shrink-0"
                    onClick={() => setDialog({ kind: 'revoke', device: d })}
                  >
                    断开并撤销
                  </Button>
                </div>
                {d.lastSeenAt && (
                  <p className="text-mute-strong">最近连接 · {time(d.lastSeenAt)}</p>
                )}
                {pendingScopes.includes(d.id) ? (
                  <p role="status">
                    {usable ? '正在刷新发现范围…' : '同步中断，请关闭窗口后刷新。'}
                  </p>
                ) : d.discovery ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span>
                      {d.discovery.mode === 'selected' ? '仅最初授权的目录' : '自动发现'}
                      {' · '}
                      {d.workspaces.length} 个工作区
                    </span>
                    <Button
                      size="sm"
                      className="ml-auto"
                      onClick={() => setDialog({ kind: 'discovery', id: d.id })}
                    >
                      设置发现范围
                    </Button>
                    {!!(
                      d.discovery.excludedHarnesses.length + d.discovery.excludedProjects.length
                    ) && (
                      <p className="w-full">
                        已排除 {d.discovery.excludedHarnesses.length} 个客户端、
                        {d.discovery.excludedProjects.length} 个项目
                      </p>
                    )}
                  </div>
                ) : (
                  <p>升级 Connector 并连接后可设置自动发现。</p>
                )}
                {!!d.workspaces.length && (
                  <details>
                    <summary className="cursor-pointer py-2 text-teal-d">查看已授权工作区</summary>
                    <div className="max-h-48 space-y-1 overflow-y-auto">
                      {d.workspaces.map((w) => (
                        <p
                          className="mono text-code"
                          key={JSON.stringify([w.installationId, w.workspaceId])}
                        >
                          <bdi>{clientName(w.harness)}</bdi> · <bdi>{w.label}</bdi>
                        </p>
                      ))}
                    </div>
                  </details>
                )}
                {!d.online && (
                  <details>
                    <summary className="cursor-pointer py-2 text-teal-d">在电脑上检查连接</summary>
                    Windows · PowerShell
                    <code className="mono block select-all break-all">
                      {installerTargets.windows.command} status
                    </code>
                    Linux · 终端
                    <code className="mono block select-all break-all">
                      {installerTargets.linux.command} status
                    </code>
                    macOS · 终端
                    <code className="mono block select-all break-all">
                      {installerTargets.macos.command} status
                    </code>
                  </details>
                )}
              </div>
            ))}
            {focusedId ? (
              <Button onClick={() => setDialog({ kind: 'devices' })}>查看全部设备</Button>
            ) : (
              <div className="flex flex-wrap gap-3 justify-between">
                <Button
                  variant="primary"
                  icon="link"
                  disabled={!usable}
                  onClick={() => setDialog({ kind: 'pair' })}
                >
                  配对设备
                </Button>
                <Button size="sm" onClick={() => setDialog({ kind: 'all' })}>
                  撤销全部授权
                </Button>
              </div>
            )}
          </>
        ) : dialog.kind === 'discovery' ? (
          editing?.discovery ? (
            <>
              <p className="text-ink font-medium">
                <bdi>{editing.name}</bdi> · #{editing.id.slice(0, 8)}
              </p>
              <DiscoveryEditor
                discovery={editing.discovery}
                busy={busy}
                usable={usable && !pendingScopes.includes(editing.id)}
                error={error}
                save={saveDiscovery}
                back={() => setDialog({ kind: 'devices' })}
              />
              {!usable && <p role="alert">同步中断，请关闭窗口后刷新。</p>}
            </>
          ) : (
            <p role="alert">此设备不可用，请关闭窗口后刷新。</p>
          )
        ) : dialog.kind === 'pair' ? (
          <>
            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <h3 className="font-medium text-ink">1 · 在电脑上安装</h3>
                {release && (
                  <span className="mono text-code text-teal-d">
                    {os === 'macos' ? 'arm64' : 'x64'} · v{release.version}
                  </span>
                )}
              </div>
              <Field label="安装目标系统">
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
                  <option value="linux">Linux x64 · 含 WSL</option>
                  <option value="macos">macOS · Apple Silicon</option>
                </Select>
              </Field>
              {!origins ? (
                <p role="status">
                  请通过 HTTPS 访问网页和 API，或在本机使用回环地址。仍可在下方配对。
                </p>
              ) : release === undefined ? (
                <p role="status">正在读取本站安装清单…</p>
              ) : os === 'macos' ? (
                <p role="status">
                  {release
                    ? '在 Apple Silicon Mac 的原生终端粘贴命令，使用 curl 下载并校验 SHA-256。'
                    : '本站暂无 macOS 安装包。已有程序可在它所在的目录中运行下方命令。'}
                  安装后通过 LaunchAgent 随当前用户登录启动。
                </p>
              ) : os === 'linux' ? (
                <p role="status">
                  {release
                    ? '在目标电脑的 Linux 终端粘贴命令，使用 curl 下载并校验安装包。'
                    : '本站暂无 Linux 安装包。已有程序可在它所在的目录中运行下方命令。'}
                  有 systemd 用户服务时随登录启动。WSL 需要保持发行版运行。
                </p>
              ) : release ? (
                <p>
                  在要连接的电脑上打开 PowerShell，粘贴命令并回车。命令从本站下载并校验 SHA-256，
                  安装后每次登录 Windows 自动启动。
                </p>
              ) : (
                <p role="status">
                  本站暂时没有可用的安装包。已有 Connector 的用户可在程序所在目录打开 PowerShell，
                  运行下方命令。也可直接用六位码配对。
                </p>
              )}
              {install && (
                <>
                  {fixed ? (
                    <p>
                      {release || unix
                        ? '按终端提示输入设备名和项目绝对路径，无需引号。'
                        : '请替换设备名和项目绝对路径。'}
                      只授权指定目录，不含子目录。可重复添加 <code>--workspace</code>。
                    </p>
                  ) : (
                    <p>
                      新设备自动发现
                      {client === 'all'
                        ? '所有支持的客户端'
                        : clients.find((item) => item.id === client)?.label}
                      中所有项目的会话。配对后可在「设备」中排除项目。
                    </p>
                  )}
                  {!release && (
                    <pre className="bg-inverse text-on-inverse mono text-code whitespace-pre-wrap p-3 select-all">
                      {install}
                    </pre>
                  )}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Button variant="primary" icon="copy" onClick={copyInstall}>
                      复制安装命令
                    </Button>
                    {release && (
                      <details ref={preview} className="min-w-0 max-w-full">
                        <summary className="cursor-pointer py-2 text-teal-d">查看完整命令</summary>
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
                      高级设置 · 限制客户端或项目
                    </summary>
                    <div className="space-y-3 pb-3">
                      <Toggle
                        label="仅授权指定目录"
                        checked={fixed}
                        onChange={(value) => {
                          setFixed(value);
                          setCopyStatus(undefined);
                        }}
                      />
                      <Field
                        label="连接的客户端"
                        hint={
                          unix
                            ? installerTargets[os].shell + ' 通过 kimi web 接入 Kimi Code。'
                            : '手动指定 Kimi 时请选择 Desktop 或 Web 中的一种。'
                        }
                      >
                        <Select
                          value={client}
                          onChange={(event) => {
                            const value = event.target.value;
                            if (
                              (!fixed && value === 'all') ||
                              availableClients.some((c) => c.id === value)
                            )
                              setClient(value);
                            setCopyStatus(undefined);
                          }}
                        >
                          {!fixed && <option value="all">自动发现所有支持的客户端</option>}
                          {availableClients.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.label}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    </div>
                  </details>
                  {!release && client === 'codex' && fixed && (
                    <p>
                      仅临时配对可将 <code>install</code> 换成 <code>pair</code>，再手动启动连接。
                    </p>
                  )}
                  <p>
                    电脑和连接器在线时，无需预先打开客户端即可查看支持的本地历史。继续对话时，连接器会尝试复用或启动原生服务。旧版连接器可能需要手动启动客户端。
                  </p>
                  {unix && (
                    <p>
                      加入正在执行的任务需要可共享的原生服务。Codex CLI 用 <code>app-server</code>
                      ，Kimi 用 <code>kimi web</code>。独立 TUI 会话无法接管。
                      {os === 'macos' ? (
                        <>
                          DeepSeek Harness 优先连接桌面版，也支持已运行的 <code>dsh web</code>。
                        </>
                      ) : (
                        <>
                          DeepSeek Harness 用 <code>dsh web</code>。
                        </>
                      )}
                      首次启用插件后，请保存工作并重开已运行的 DeepSeek Harness 客户端。
                    </p>
                  )}
                  {!unix && (client === 'all' || client.includes('kimi-')) && (
                    <p>
                      加入正在执行的 Kimi 任务时，请使用 Desktop 或支持 KAP 的 <code>kimi web</code>
                      。无法接管终端 TUI 会话。
                    </p>
                  )}
                  {!unix && (client === 'all' || client.includes('deepseek-harness')) && (
                    <p>
                      在 Windows 上使用 DeepSeek Harness 时，首次配对后请保存工作，退出并重新打开
                      DeepSeek Harness Desktop 一次，让插件生效。
                    </p>
                  )}
                  {(client === 'all' || client === 'claude-code') && (
                    <p>
                      连接器会为当前用户一次性配置 Claude Code hooks。 之后照常运行{' '}
                      <code>claude</code>。若无法实时接入，可先查看历史。
                    </p>
                  )}
                </>
              )}
            </section>
            <section className="space-y-2 border-t border-line pt-4">
              <h3 className="font-medium text-ink">2 · 首次连接，在浏览器确认一次</h3>
              <p>
                在自动打开的页面核对账号、设备和范围后同意授权。也可用手机扫描终端二维码，或输入终端显示的六位码。
              </p>
              {release && (
                <p>
                  连接器会自动升级，重装时会沿用本机保存的有效配对。如需重新授权，请核对后恢复原设备。
                  {!unix && '仅在提示时保存工作并重开 ChatGPT。'}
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
                  label="六位码"
                  error={invalidCode ? '请输入终端显示的 6 位字母或数字。' : undefined}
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
                  查看请求
                </Button>
              </form>
            </section>
            <details className="space-y-2 border-t border-line">
              <summary className="cursor-pointer py-3 text-teal-d font-medium">
                旧版 Connector · 生成长配对码
              </summary>
              <p>
                仅用于等待输入配对码的旧版或 <code>--legacy</code> 模式。 配对码 5
                分钟内有效，请勿分享或写入命令行。配对后同步会话摘要，
                打开会话时消息和工具输出也会同步到 Chamber。
              </p>
              {pair ? (
                <div className="bg-teal/10 py-5 text-center space-y-2">
                  <output
                    aria-label="一次性配对码"
                    className="mono text-title text-teal-d tracking-code select-all"
                  >
                    {pair.code}
                  </output>
                  <p>{time(pair.expiresAt)} 到期 · 仅可使用一次</p>
                </div>
              ) : (
                <>
                  {expired && <p role="status">配对码已过期。</p>}
                  <Button variant="primary" loading={busy} disabled={!usable} onClick={confirm}>
                    生成配对码
                  </Button>
                </>
              )}
              {!!joined?.length && (
                <div className="space-y-2">
                  <p role="status">
                    检测到新设备 · {joined.map((d) => d.name + ' #' + d.id.slice(0, 8)).join('、')}
                    。 请以电脑端的配对结果为准，并核对设备标识。
                  </p>
                  <Button onClick={() => setDialog({ kind: 'devices' })}>核对设备</Button>
                </div>
              )}
            </details>
            <DesktopInstructions key={os} os={os} client={client} expanded={!!joined?.length} />
          </>
        ) : dialog.kind === 'create' ? (
          <>
            {targets.length ? (
              <>
                <Field label="设备与工作区" hint="仅列出在线设备允许新建会话的项目。">
                  <Select value={target?.key ?? ''} onChange={(e) => setKey(e.target.value)}>
                    <option value="">选择工作区</option>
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
                  usable={usable}
                />
              </>
            ) : (
              <p>暂无允许新建会话的在线工作区。可先在电脑上打开授权目录中的会话。</p>
            )}
            <Receipt commands={commands} id="create" />
          </>
        ) : (
          <>
            {dialog.kind === 'clear' ? (
              <p>
                将清除「{dialog.session.title || '未命名会话'}
                」的云端记录，并禁止当前设备再次同步该会话。电脑上的原始记录保留。恢复同步需要重新配对。
              </p>
            ) : (
              <p>
                {dialog.kind === 'all'
                  ? '所有设备将断开，未使用的配对码也会失效。'
                  : '将断开「' +
                    (devices.find((d) => d.id === dialog.device.id)?.name ?? dialog.device.name) +
                    ' #' +
                    dialog.device.id.slice(0, 8) +
                    '」并撤销其授权。'}
                重新连接需要再次配对。已提交的任务可能仍在电脑上执行。
              </p>
            )}
            {dialog.kind !== 'clear' && (
              <p className="border-l-2 border-amber pl-3">
                撤权不会清除云端记录。如需清除，请先逐个打开会话，选择「清除云端会话」再撤权。
                紧急情况可直接撤权。
              </p>
            )}
            <div className="flex flex-wrap gap-3">
              <Button disabled={busy} onClick={close}>
                取消
              </Button>
              <Button variant="dark" loading={busy} onClick={confirm}>
                {dialog.kind === 'clear' ? '确认清除' : '确认撤销'}
              </Button>
            </div>
          </>
        )}
        {error && dialog.kind !== 'discovery' && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}

function DesktopInstructions({
  expanded = false,
  client,
  os,
}: {
  expanded?: boolean;
  client: string;
  os: InstallerOS;
}) {
  const [action, setAction] = useState('status');
  const [notice, setNotice] = useState<{ command: string; text: string }>();
  const command = installerTargets[os].command + ' ' + action;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setNotice({ command, text: '已复制 ' + action + ' 命令。' });
    } catch {
      setNotice({ command, text: '无法访问剪贴板，请手动复制下方命令。' });
    }
  };
  return (
    <details open={expanded} className="space-y-2 border-t border-line">
      <summary className="cursor-pointer py-3 text-teal-d font-medium">3 · 检查连接和升级</summary>
      <p>
        新版会自动检查更新，在当前交互结束后切换。
        {os === 'linux' && '未启用 systemd 用户服务时，请在登录后手动启动。'}
      </p>
      <div className="flex items-center gap-2">
        <Select
          aria-label={installerTargets[os].shell + ' 管理命令'}
          value={action}
          onChange={(event) => {
            const value = event.target.value;
            if (value !== 'status' && value !== 'update --check' && value !== 'update') return;
            setAction(value);
            setNotice(undefined);
          }}
        >
          <option value="status">查看连接状态</option>
          <option value="update --check">检查版本</option>
          <option value="update">请求升级</option>
        </Select>
        <IconButton
          className="shrink-0"
          name="copy"
          aria-label="复制管理命令"
          title="复制管理命令"
          onClick={copy}
        />
      </div>
      {notice?.command === command && <p role="status">{notice.text}</p>}
      <pre className="mono text-code whitespace-pre-wrap bg-inverse text-on-inverse p-3 select-all">
        {command}
      </pre>
      {os === 'windows' && (
        <p>
          旧版请在程序目录运行 <code className="mono">.\chamber-connector.exe status</code>。
        </p>
      )}
      {os === 'windows' && (client === 'all' || client.includes('codex')) && (
        <p>
          连接桌面 Codex 时，看到 <code>waitingForDesktop</code> 后，保存工作、退出
          ChatGPT，再从原图标打开。 桌面共享是实验性功能，会临时设置用户级
          CODEX_APP_SERVER_WS_URL，部分桌面工具可能不可用。
        </p>
      )}
      {os === 'windows' && client === 'codex' && (
        <p>
          临时配对后请先运行 <code className="mono">.\chamber-connector.exe desktop --once</code>{' '}
          并保持终端打开。
        </p>
      )}
      <p>
        已安装时，可将 <code>status</code> 换成 <code>stop</code> 暂停到下次登录，或用{' '}
        <code>start</code> 手动启动。
        <code>uninstall</code> 停止连接并取消自启，保留配对。彻底撤权请在网页的「设备」中操作。
      </p>
    </details>
  );
}
