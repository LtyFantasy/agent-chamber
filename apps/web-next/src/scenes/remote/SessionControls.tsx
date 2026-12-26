import { useState, type ReactNode } from 'react';
import type {
  RemoteCreationMode,
  RemoteSettingChange as Change,
  RemoteControls as Controls,
  RemoteSession,
} from '@agent-chamber/remote-protocol';
import { Button, Field, Modal, Ring, Select } from '../../ui';
import { time } from './SessionInfo';
import { MobileSessionTools } from './MobileSessionTools';
import { compactionLabels } from './use-commands';

const effortLabels: Record<string, string> = {
  none: '关闭',
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};
function effortLabel(effort?: string, includeId = false) {
  if (!effort) return '未知';
  if (!Object.hasOwn(effortLabels, effort)) return effort;
  return effortLabels[effort] + (includeId ? ' · ' + effort : '');
}
// 新建与会话内设置共用文案。Kimi 模式没有对应的 Codex 沙箱，原生标识保留供核对。
export const accessLabels: Record<RemoteCreationMode, string> = {
  readOnly: '只读 · 按需审批',
  workspaceWrite: '工作区可写 · 按需审批',
  dangerFullAccess: '完全访问 · 从不审批',
  manual: '手动审批（manual）',
  auto: '自动审批（auto）',
  yolo: '全自动（yolo）',
  plan: '计划模式（plan）',
  acceptEdits: '自动接受编辑（acceptEdits）',
};

export function AccessWarning({ mode }: { mode?: RemoteCreationMode }) {
  if (mode === 'acceptEdits')
    return (
      <p className="border-l-2 border-amber pl-3">Claude Code 可直接编辑文件，无需逐次确认。</p>
    );
  if (mode !== 'dangerFullAccess' && mode !== 'yolo') return null;
  return (
    <p className="border-l-2 border-amber pl-3">
      {mode === 'yolo'
        ? 'Kimi 在 yolo 模式下执行操作可能跳过审批。'
        : '所选权限允许原生客户端完全访问电脑，无需逐次审批。'}
    </p>
  );
}

export function controlReason(s: RemoteSession, available: boolean) {
  if (s.capabilities.controls?.compaction?.status === 'running') return '正在压缩上下文。';
  if (s.phase === 'approval' || s.approvals.length) return '请先处理审批。';
  if (s.phase === 'input') return '请先在电脑上回答追问。';
  if (s.phase !== 'idle' || s.turnId !== null) return '需等原会话空闲后再操作。';
  if (!available) return '请等待设备连接并同步会话状态。';
  return '';
}

// 精度保留到单个 token，进度只取当前占用与有效窗口，绝不从累计消耗反推。
const tokens = (count: number) => count / 1000 + 'k';
export function contextUsage(usage?: Controls['usage']) {
  const { used, limit } = usage ?? {};
  if (used === undefined) return { label: '待同步' };
  if (!limit || limit <= 0) return { label: '已用 ' + tokens(used) + ' tokens' };
  const percent = Math.min(100, Math.max(0, (used * 100) / limit));
  const display =
    percent > 0 && percent < 1
      ? '<1%'
      : percent > 99 && percent < 100
        ? '>99%'
        : Math.round(percent) + '%';
  return {
    percent,
    display,
    label: '已用 ' + tokens(used) + ' / ' + tokens(limit) + ' tokens · ' + display,
    left: '剩余 ' + tokens(Math.max(0, limit - used)) + ' tokens',
  };
}

function Settings({
  controls: c,
  section,
  reason,
  apply,
}: {
  controls?: Controls;
  section: ControlPanel;
  reason: string;
  apply: (change: Change) => void;
}) {
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [access, setAccess] = useState('');
  const selected = c?.models?.find((m) => m.id === (model || c.model));
  const mode = c?.accessModes?.find((m) => m === access);
  const change: Change | undefined = mode
    ? { type: 'access', value: mode }
    : model && selected
      ? { type: 'model', value: model, ...(effort && { effort }) }
      : effort
        ? { type: 'effort', value: effort }
        : undefined;
  const modelSettings = section !== 'access' && !!c?.models?.length;
  const accessSettings =
    (section === 'access' || section === 'settings') && !!c?.accessModes?.length;
  if (!modelSettings && !accessSettings)
    return <p className="text-mute-strong">当前设备未提供可切换的会话设置。</p>;
  return (
    <>
      {modelSettings && (
        <div className="grid gap-3 sm:grid-cols-2">
          {section !== 'effort' && (
            <Field label="模型">
              <Select
                disabled={!!reason}
                value={model}
                onChange={(e) => {
                  setModel(e.target.value);
                  setEffort('');
                  setAccess('');
                }}
              >
                <option value="">保持当前模型</option>
                {c?.models?.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="思考等级">
            <Select
              disabled={!!reason || !selected?.efforts.length}
              value={effort}
              onChange={(e) => {
                setEffort(e.target.value);
                setAccess('');
              }}
            >
              <option value="">{model ? '使用模型默认值' : '保持当前等级'}</option>
              {selected?.efforts.map((v) => (
                <option key={v} value={v}>
                  {effortLabel(v, true)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      )}
      {accessSettings && (
        <Field label="权限模式" hint={modelSettings ? '一次只更改模型设置或权限模式。' : undefined}>
          <Select
            disabled={!!reason}
            value={access}
            onChange={(e) => {
              setAccess(e.target.value);
              setModel('');
              setEffort('');
            }}
          >
            <option value="">保持当前权限</option>
            {c?.accessModes?.map((v) => (
              <option key={v} value={v}>
                {accessLabels[v]}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <AccessWarning mode={mode} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p>{reason || '原生客户端确认后对后续输入生效。'}</p>
        <Button
          size="sm"
          variant="primary"
          disabled={!change || !!reason}
          onClick={() => change && apply(change)}
        >
          应用更改
        </Button>
      </div>
    </>
  );
}

const titles = {
  context: '上下文用量',
  settings: '会话设置',
  model: '切换模型',
  effort: '思考等级',
  access: '权限模式',
  info: '会话信息',
};
export type ControlPanel = keyof typeof titles;

/** 无观测值时只显示待同步标识，避免把未知当作空窗口。 */
export function MobileContext({ session, open }: { session: RemoteSession; open: () => void }) {
  const data = session.capabilities.controls?.usage;
  const usage = contextUsage(data);
  return (
    <button
      type="button"
      className="flex min-h-11 min-w-11 items-center shrink-0 text-code text-ink2 min-[380px]:pr-1 max-[380px]:flex-col max-[380px]:justify-center"
      aria-label={'上下文 · ' + usage.label}
      onClick={open}
    >
      <span aria-hidden="true" className="max-[380px]:-my-1.5 max-[380px]:scale-75">
        <Ring value={usage.percent ?? 0} size={44} label="" />
      </span>
      <span className="max-[380px]:max-w-11 max-[380px]:truncate max-[380px]:text-caption max-[380px]:leading-none">
        {usage.display ?? (data?.used === undefined ? '待同步' : tokens(data.used))}
      </span>
    </button>
  );
}

interface Props {
  panel?: ControlPanel;
  setPanel: (panel?: ControlPanel) => void;
  mobile?: { device: string; access: string; connection: string; clear: () => void };
  session: RemoteSession;
  /** 手机标题可能省略长路径，设置内始终展示完整目标和设备短标识。 */
  location: string;
  current: boolean;
  reason: string;
  compactReason: string;
  compact: () => void;
  permissions: ReactNode;
  nativeInfo: ReactNode;
  submit: (change: Change) => void;
}

export function SessionControls({
  session: s,
  panel,
  setPanel,
  mobile,
  location,
  current,
  reason,
  compactReason,
  compact,
  permissions,
  nativeInfo,
  submit,
}: Props) {
  const c = s.capabilities.controls;
  const usage = contextUsage(c?.usage);
  const claude = !!s.capabilities.claude;
  const source = c?.source === 'last' || (claude && !current && !!c?.model) ? '上次使用 · ' : '';
  const configuration = source + (c?.model || '模型未知') + ' · ' + effortLabel(c?.effort);
  const close = () => setPanel(undefined);
  const context = panel === 'context';
  const percent = usage.percent;
  return (
    <>
      {mobile ? (
        <MobileSessionTools
          readOnly={claude}
          show={setPanel}
          clear={mobile.clear}
          location={mobile.device}
          configuration={configuration}
          usage={
            c?.usage?.used !== undefined && usage.percent !== undefined && c.usage.limit
              ? tokens(c.usage.used) + ' / ' + tokens(c.usage.limit) + ' · ' + usage.display
              : usage.label
          }
          access={mobile.access}
        />
      ) : (
        <div className="@container">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] @[34rem]:grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-4 min-w-0 [&>p]:col-span-full @[34rem]:[&>p]:col-span-1 [&>p]:text-code [&>p]:my-0">
            <div className="flex items-center min-w-0">
              <Button
                size="sm"
                variant="ghost"
                icon="settings"
                className="min-w-0 max-w-full [&>span]:px-0 [&>span]:gap-1.5 [&>span]:tracking-normal [&>span]:text-body-small [&>span]:justify-start [&>span>span]:truncate [&_svg]:shrink-0 [&>span]:normal-case"
                aria-label={(claude ? '会话信息 · ' : '会话设置 · ') + configuration}
                title={configuration}
                onClick={() => setPanel(claude ? 'info' : 'settings')}
              >
                {configuration}
              </Button>
            </div>
            {permissions}
            <Button
              size="sm"
              variant="ghost"
              className="col-start-2 row-start-1 @[34rem]:col-start-3 [&>span]:normal-case [&>span]:tracking-normal [&>span]:p-0"
              aria-label={'上下文 · ' + usage.label}
              onClick={() => setPanel('context')}
            >
              <span className="flex items-center gap-1">
                <span aria-hidden="true">
                  <Ring value={percent ?? 0} size={34} label="" />
                </span>
                <span className="text-code text-ink2">
                  <span className="hidden sm:inline">上下文 </span>
                  {percent === undefined
                    ? c?.usage?.used === undefined
                      ? '待同步'
                      : tokens(c.usage.used)
                    : usage.display}
                </span>
              </span>
            </Button>
          </div>
        </div>
      )}
      {panel && (
        <Modal open className="min-w-0" title={titles[panel]} onClose={close}>
          <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
            <p className="mono text-code">{location}</p>
            <p className="text-label text-mute-strong">
              {s.title || '未命名会话'} · {current ? '会话已连接' : '仅供查看'} ·{' '}
              {context && c?.usage?.at
                ? '用量观测 · ' + time(c.usage.at)
                : '会话更新 · ' + time(s.updatedAt)}
            </p>
            {panel === 'info' && nativeInfo}
            {context ? (
              <>
                <div className="flex gap-3 items-center">
                  {percent !== undefined && (
                    <span aria-hidden="true">
                      <Ring value={percent} label={usage.display} accessibleLabel="上下文已用" />
                    </span>
                  )}
                  <div className="space-y-1">
                    <strong className="text-ink">{usage.label}</strong>
                    {usage.left && <p>{usage.left}</p>}
                    {c?.usage?.total !== undefined && (
                      <p className="text-mute-strong">累计消耗 {tokens(c.usage.total)} tokens</p>
                    )}
                  </div>
                </div>
                {c?.compaction && <p role="status">{compactionLabels[c.compaction.status]}</p>}
                {claude ? (
                  <p>网页只显示用量。请在电脑端压缩上下文。</p>
                ) : (
                  <>
                    <p>
                      {compactReason ||
                        '压缩当前线程的上下文，保留对话记录。也可以单独发送 /compact。'}
                    </p>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!!compactReason}
                      onClick={() => {
                        compact();
                        close();
                      }}
                    >
                      立即压缩
                    </Button>
                  </>
                )}
              </>
            ) : (
              <>
                <div className="space-y-1">
                  <p className="text-ink">
                    {source}模型 · {c?.model ?? '未知'}
                  </p>
                  <p>
                    {source}思考等级 · {effortLabel(c?.effort)}
                  </p>
                  {permissions}
                </div>
                {panel === 'info' ? (
                  <div className="space-y-2">
                    <p>{mobile?.connection}</p>
                    {claude && <p>模型、思考等级和权限仅供查看。请在电脑端更改。</p>}
                    <p>上下文 · {usage.label}</p>
                    <p className="text-mute-strong">会话 ID · {s.id}</p>
                  </div>
                ) : (
                  <Settings
                    section={panel}
                    key={JSON.stringify([
                      s.runtimeId,
                      s.capabilities.access,
                      c?.model,
                      c?.effort,
                      c?.models,
                      c?.accessModes,
                    ])}
                    controls={c}
                    reason={reason}
                    apply={(change) => {
                      submit(change);
                      close();
                    }}
                  />
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
