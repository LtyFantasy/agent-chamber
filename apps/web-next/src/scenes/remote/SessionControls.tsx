import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
  get none() {
    return uiText('remote.effortOff');
  },
  get off() {
    return uiText('remote.effortOff');
  },
  get minimal() {
    return uiText('remote.effortMinimal');
  },
  get low() {
    return uiText('remote.effortLow');
  },
  get medium() {
    return uiText('remote.effortMedium');
  },
  get high() {
    return uiText('remote.effortHigh');
  },
  get xhigh() {
    return uiText('remote.effortExtraHigh');
  },
  get max() {
    return uiText('remote.effortMax');
  },
};
function effortLabel(effort?: string, includeId = false) {
  if (!effort) return uiText('common.unknown');
  if (!Object.hasOwn(effortLabels, effort)) return effort;
  return effortLabels[effort] + (includeId ? ' · ' + effort : '');
}
// 新建与会话内设置共用文案。Kimi 模式没有对应的 Codex 沙箱，原生标识保留供核对。
export const accessLabels: Record<RemoteCreationMode, string> = {
  get readOnly() {
    return uiText('remote.readOnlyOnRequest');
  },
  get workspaceWrite() {
    return uiText('remote.workspaceOnRequest');
  },
  get dangerFullAccess() {
    return uiText('remote.fullAccessNever');
  },
  get manual() {
    return uiText('remote.manualMode');
  },
  get auto() {
    return uiText('remote.autoMode');
  },
  get yolo() {
    return uiText('remote.yoloMode');
  },
  get plan() {
    return uiText('remote.planMode');
  },
  get acceptEdits() {
    return uiText('remote.acceptEditsMode');
  },
};

export function AccessWarning({ mode }: { mode?: RemoteCreationMode }) {
  const tr = useUiText();
  if (mode === 'acceptEdits')
    return <p className="border-l-2 border-amber pl-3">{tr('remote.claudeEditsWarning')}</p>;
  if (mode !== 'dangerFullAccess' && mode !== 'yolo') return null;
  return (
    <p className="border-l-2 border-amber pl-3">
      {mode === 'yolo' ? tr('remote.kimiYoloWarning') : tr('remote.fullAccessWarning')}
    </p>
  );
}

export function controlReason(s: RemoteSession, available: boolean) {
  if (s.capabilities.controls?.compaction?.status === 'running') return uiText('remote.compacting');
  if (s.phase === 'approval' || s.approvals.length) return uiText('remote.handleApproval');
  if (s.phase === 'input') return uiText('remote.answerOnComputer');
  if (s.phase !== 'idle' || s.turnId !== null) return uiText('remote.waitUntilIdle');
  if (!available) return uiText('remote.waitForSync');
  return '';
}

// 精度保留到单个 token，进度只取当前占用与有效窗口，绝不从累计消耗反推。
const tokens = (count: number) => count / 1000 + 'k';
export function contextUsage(usage?: Controls['usage']) {
  const { used, limit } = usage ?? {};
  if (used === undefined) return { label: uiText('remote.pendingSync') };
  if (!limit || limit <= 0) return { label: uiText('remote.tokensUsed', { value: tokens(used) }) };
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
    label: uiText('remote.contextTokenUsage', {
      value: tokens(used),
      value2: tokens(limit),
      value3: display,
    }),
    left: uiText('remote.remainingTokens', { value: tokens(Math.max(0, limit - used)) }),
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
  const tr = useUiText();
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
    return <p className="text-mute-strong">{tr('remote.noEditableSettings')}</p>;
  return (
    <>
      {modelSettings && (
        <div className="grid gap-3 sm:grid-cols-2">
          {section !== 'effort' && (
            <Field label={tr('common.model')}>
              <Select
                disabled={!!reason}
                value={model}
                onChange={(e) => {
                  setModel(e.target.value);
                  setEffort('');
                  setAccess('');
                }}
              >
                <option value="">{tr('remote.keepModel')}</option>
                {c?.models?.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label={tr('remote.reasoningEffort')}>
            <Select
              disabled={!!reason || !selected?.efforts.length}
              value={effort}
              onChange={(e) => {
                setEffort(e.target.value);
                setAccess('');
              }}
            >
              <option value="">
                {model ? tr('remote.modelDefault') : tr('remote.keepEffort')}
              </option>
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
        <Field
          label={tr('common.permissionMode')}
          hint={modelSettings ? tr('remote.oneSettingAtTime') : undefined}
        >
          <Select
            disabled={!!reason}
            value={access}
            onChange={(e) => {
              setAccess(e.target.value);
              setModel('');
              setEffort('');
            }}
          >
            <option value="">{tr('remote.keepPermissions')}</option>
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
        <p>{reason || tr('remote.nextInputHint')}</p>
        <Button
          size="sm"
          variant="primary"
          disabled={!change || !!reason}
          onClick={() => change && apply(change)}
        >
          {tr('remote.applyChanges')}
        </Button>
      </div>
    </>
  );
}

const titles = {
  get context() {
    return uiText('remote.contextUsage');
  },
  get settings() {
    return uiText('remote.sessionSettings');
  },
  get model() {
    return uiText('remote.switchModel');
  },
  get effort() {
    return uiText('remote.reasoningEffort');
  },
  get access() {
    return uiText('common.permissionMode');
  },
  get info() {
    return uiText('remote.sessionInformation');
  },
};
export type ControlPanel = keyof typeof titles;

/** 无观测值时只显示待同步标识，避免把未知当作空窗口。 */
export function MobileContext({ session, open }: { session: RemoteSession; open: () => void }) {
  const tr = useUiText();
  const data = session.capabilities.controls?.usage;
  const usage = contextUsage(data);
  return (
    <button
      type="button"
      className="flex min-h-11 min-w-11 items-center shrink-0 text-code text-ink2 min-[380px]:pr-1 max-[380px]:flex-col max-[380px]:justify-center"
      aria-label={tr('remote.contextSummary', { value: usage.label })}
      onClick={open}
    >
      <span aria-hidden="true" className="max-[380px]:-my-1.5 max-[380px]:scale-75">
        <Ring value={usage.percent ?? 0} size={44} label="" />
      </span>
      <span className="max-[380px]:max-w-11 max-[380px]:truncate max-[380px]:text-caption max-[380px]:leading-none">
        {usage.display ?? (data?.used === undefined ? tr('remote.pendingSync') : tokens(data.used))}
      </span>
    </button>
  );
}

interface Props {
  /** Session info remains available even when native model and context controls are absent. */
  infoOnly?: boolean;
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
  infoOnly,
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
  const tr = useUiText();
  const c = s.capabilities.controls;
  const usage = contextUsage(c?.usage);
  const claude = !!s.capabilities.claude;
  const source =
    c?.source === 'last' || (claude && !current && !!c?.model) ? tr('remote.lastUsed') : '';
  const configuration =
    source + (c?.model || tr('remote.unknownModel')) + ' · ' + effortLabel(c?.effort);
  const close = () => setPanel(undefined);
  const context = panel === 'context';
  const percent = usage.percent;
  return (
    <>
      {infoOnly ? null : mobile ? (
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
                aria-label={
                  (claude ? tr('remote.sessionInfoPrefix') : tr('remote.sessionSettingsPrefix')) +
                  configuration
                }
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
              aria-label={tr('remote.contextSummary', { value: usage.label })}
              onClick={() => setPanel('context')}
            >
              <span className="flex items-center gap-1">
                <span aria-hidden="true">
                  <Ring value={percent ?? 0} size={34} label="" />
                </span>
                <span className="text-code text-ink2">
                  <span className="hidden sm:inline">{tr('remote.context')} </span>
                  {percent === undefined
                    ? c?.usage?.used === undefined
                      ? tr('remote.pendingSync')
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
              {s.title || tr('remote.untitledSession')} ·{' '}
              {current ? tr('remote.sessionConnected') : tr('remote.viewOnly')} ·{' '}
              {context && c?.usage?.at
                ? tr('remote.usageObserved', { value: time(c.usage.at) })
                : tr('remote.sessionUpdated', { value: time(s.updatedAt) })}
            </p>
            {!infoOnly && panel === 'info' && nativeInfo}
            {infoOnly ? (
              <>
                <p>{tr('remote.antigravityScope')}</p>
                <p>{tr('remote.antigravityPrivacy')}</p>
                {s.capabilities.media?.fetch && <p>{tr('remote.antigravityFetch')}</p>}
                <p className="text-mute-strong">{tr('remote.sessionId', { value: s.id })}</p>
                {mobile && (
                  <Button
                    variant="line"
                    onClick={() => {
                      close();
                      mobile.clear();
                    }}
                  >
                    {tr('remote.clearCloudSessions')}
                  </Button>
                )}
              </>
            ) : context ? (
              <>
                <div className="flex gap-3 items-center">
                  {percent !== undefined && (
                    <span aria-hidden="true">
                      <Ring
                        value={percent}
                        label={usage.display}
                        accessibleLabel={tr('remote.contextUsed')}
                      />
                    </span>
                  )}
                  <div className="space-y-1">
                    <strong className="text-ink">{usage.label}</strong>
                    {usage.left && <p>{usage.left}</p>}
                    {c?.usage?.total !== undefined && (
                      <p className="text-mute-strong">
                        {tr('remote.totalTokens', { value: tokens(c.usage.total) })}
                      </p>
                    )}
                  </div>
                </div>
                {c?.compaction && <p role="status">{compactionLabels[c.compaction.status]}</p>}
                {claude ? (
                  <p>{tr('remote.compactOnComputer')}</p>
                ) : (
                  <>
                    <p>{compactReason || tr('remote.compactHint')}</p>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!!compactReason}
                      onClick={() => {
                        compact();
                        close();
                      }}
                    >
                      {tr('remote.compactNow')}
                    </Button>
                  </>
                )}
              </>
            ) : (
              <>
                <div className="space-y-1">
                  <p className="text-ink">
                    {tr('remote.modelSummary', {
                      value: source,
                      value2: c?.model ?? tr('common.unknown'),
                    })}
                  </p>
                  <p>
                    {tr('remote.effortSummary', { value: source, value2: effortLabel(c?.effort) })}
                  </p>
                  {permissions}
                </div>
                {panel === 'info' ? (
                  <div className="space-y-2">
                    <p>{mobile?.connection}</p>
                    {claude && <p>{tr('remote.settingsViewOnly')}</p>}
                    <p>{tr('remote.contextSummary', { value: usage.label })}</p>
                    <p className="text-mute-strong">{tr('remote.sessionId', { value: s.id })}</p>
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
