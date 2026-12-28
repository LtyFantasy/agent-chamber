/**
 * AGENT-CODE-HOOK | Agent Chamber / plans/remote-harness-sessions-prototype.md §3.2–3.4、RH-21、§12.42
 * 只编辑本人未绑定会话的设备策略。发现范围和显式绑定各自独立，不打开会话。
 * 与 remote-api.ts、tests/remote.test.tsx 和 remote-protocol 协作策略同步维护。
 */
import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useRef, useState } from 'react';
import {
  collaborationProjectKey,
  initialCollaboration,
  MAX_COLLABORATION_MESSAGES,
  type CollaborationAccess,
  type CollaborationPolicy,
  type RemoteEndpoint,
} from '@agent-chamber/remote-protocol';
import { HttpError } from '../../lib/http';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Input, Modal, Select, Toggle } from '../../ui';
import { DeviceSettings, SettingsSummary, settingToggle } from './DeviceSettings';
import { denied } from './use-remote';

type Props = {
  api: RemoteApi;
  device?: RemoteEndpoint;
  usable: boolean;
  close: () => void;
  back: (notice?: string) => void;
};

function directoryOnly(directory: boolean): CollaborationAccess {
  return { directory, activity: false, messageLimit: 0, wake: false, steer: false };
}

function summary(access: CollaborationAccess) {
  if (!access.directory) return uiText('remote.excluded');
  const extra = [
    access.activity && uiText('remote.workProgress'),
    access.messageLimit > 0 && uiText('remote.recentMessageCount', { value: access.messageLimit }),
    access.wake && uiText('remote.wakeWhenIdle'),
    access.steer && uiText('remote.steerWhileBusy'),
  ].filter(Boolean);
  return extra.length
    ? [uiText('common.directory'), ...extra].join(' · ')
    : uiText('remote.directoryAndStatusOnly');
}

export function CollaborationDialog({ api, device, usable, close, back }: Props) {
  const tr = useUiText();
  const id = device?.id;
  const [initial, setInitial] = useState<CollaborationPolicy>();
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const write = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const { signal } = controller;
    setInitial(undefined);
    setError('');
    api
      .collaboration(id, signal)
      .then((value) => {
        if (!signal.aborted) setInitial(value);
      })
      .catch((e) => {
        if (!signal.aborted)
          setError(
            denied(e)
              ? tr('remote.deviceCollaborationUnavailable')
              : tr('remote.retryCollaboration'),
          );
      });
    return () => controller.abort();
  }, [api, id, reload]);
  useEffect(() => () => write.current?.abort(), []);

  const save = async (draft: CollaborationPolicy) => {
    if (!device || !usable || write.current || error) return;
    const controller = new AbortController();
    write.current = controller;
    setSaving(true);
    try {
      const saved = await api.collaboration(device.id, controller.signal, draft);
      if (!controller.signal.aborted)
        back(
          tr('remote.collaborationSaved', {
            value: device.name,
            value2: saved.paused ? tr('remote.collaborationPaused') : '',
          }),
        );
    } catch (e) {
      // 失败可能是回执丢失，不能重放旧权限；重新读取才允许编辑。
      if (!controller.signal.aborted)
        setError(
          e instanceof HttpError && e.status === 409
            ? tr('remote.collaborationConflict')
            : tr('remote.checkActualPermissions'),
        );
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  if (!device || !usable || error || !initial) {
    return (
      <DeviceSettings
        title={tr('remote.agentCollaboration')}
        deviceName={device?.name}
        busy={saving}
        back={back}
        close={close}
      >
        {!device || !usable || error ? (
          <div className="space-y-3">
            <p role="alert">
              {!device
                ? tr('remote.deviceNoLongerAvailable')
                : !usable
                  ? tr('remote.waitingForResync')
                  : error}
            </p>
            {device && usable && (
              <Button onClick={() => setReload((n) => n + 1)}>{tr('common.reloadData')}</Button>
            )}
          </div>
        ) : (
          <p role="status">{tr('remote.loadingCollaboration')}</p>
        )}
      </DeviceSettings>
    );
  }

  return (
    <PolicyEditor
      device={device}
      initial={initial}
      saving={saving}
      save={save}
      back={back}
      close={close}
    />
  );
}

function PermissionGroup({ title }: { title: string }) {
  return (
    <h3 className="mt-3 flex items-center gap-3 text-label font-medium text-teal-d">
      {title}
      <span className="h-px bg-line flex-1" />
    </h3>
  );
}

function PolicyEditor({
  device,
  initial,
  saving,
  save,
  back,
  close,
}: {
  device: RemoteEndpoint;
  initial: CollaborationPolicy;
  saving: boolean;
  save: (draft: CollaborationPolicy) => void;
  back: Props['back'];
  close: Props['close'];
}) {
  const tr = useUiText();
  const [draft, setDraft] = useState(initial);
  const [revoking, setRevoking] = useState(false);
  const [scope, setScope] = useState('');
  const [invalidLimit, setInvalidLimit] = useState<string>();
  // 只投影当前获准工作区；同一项目下多个客户端共用一条例外。失效的例外仍可移除。
  const projects = new Map(device.workspaces.map((w) => [collaborationProjectKey(w), w.label]));
  const overrides = new Map(draft.projects.map(({ projectKey, access }) => [projectKey, access]));
  const keys = new Set([...overrides.keys(), ...projects.keys()]);
  const visible = Array.from(projects.keys()).filter(
    (key) => (overrides.get(key) ?? draft.defaults).directory,
  );
  const selected = scope;
  if (selected) keys.add(selected);
  const custom = overrides.get(selected);
  const access = custom ?? draft.defaults;
  const stale = !!selected && !projects.has(selected);
  const full = !!selected && !custom && overrides.size >= 512;
  const changed = JSON.stringify(draft) !== JSON.stringify(initial);
  const invalid = invalidLimit !== undefined;
  const recommended = initialCollaboration();
  const canRecommend =
    draft.paused ||
    invalid ||
    JSON.stringify(draft.defaults) !== JSON.stringify(recommended.defaults);

  // 只替换设备默认值。项目例外和用于并发校验的版本随草稿保留，仍须本人保存。
  const applyRecommended = () => {
    setDraft({ ...draft, paused: false, defaults: recommended.defaults });
    setScope('');
    setInvalidLimit(undefined);
  };
  const update = (next?: CollaborationAccess) => {
    if (!next?.directory) setInvalidLimit(undefined);
    if (!selected) {
      if (next) setDraft({ ...draft, defaults: next });
      return;
    }
    if (next) overrides.set(selected, next);
    else overrides.delete(selected);
    setDraft({
      ...draft,
      projects: Array.from(overrides, ([projectKey, access]) => ({ projectKey, access })),
    });
    if (stale) setScope('');
  };

  // 从已保存的范围收紧。即使草稿曾允许更多项目，也绝不顺带开放先前隐藏的目录。
  const revoke = (keepDirectory: boolean) => {
    setRevoking(false);
    const reduce = (a: CollaborationAccess) => directoryOnly(keepDirectory && a.directory);
    setDraft({
      ...initial,
      defaults: reduce(initial.defaults),
      projects: initial.projects.map(({ projectKey, access }) => ({
        projectKey,
        access: reduce(access),
      })),
    });
    setScope('');
    setInvalidLimit(undefined);
  };

  const enabled = !draft.paused && (projects.size ? visible.length > 0 : draft.defaults.directory);
  const state = draft.paused
    ? tr('common.pausedStatus')
    : enabled
      ? tr('remote.collaborating')
      : tr('remote.collaborationOff');
  const reset = () => {
    setDraft(initial);
    setScope('');
    setInvalidLimit(undefined);
  };

  return (
    <DeviceSettings
      title={tr('remote.agentCollaboration')}
      deviceName={device.name}
      back={back}
      close={close}
      busy={saving}
      actions={[
        {
          label: tr('remote.useRecommendedSettings'),
          run: applyRecommended,
          disabled: !canRecommend,
        },
        { label: tr('remote.revokeCollaboration'), run: () => setRevoking(true), danger: true },
      ]}
      editor={{
        dirty: changed || invalid,
        disabled: invalid,
        reset,
        notice: invalid ? tr('remote.messageLimitRange') : undefined,
        save: () => save(draft),
        saveLabel: tr('remote.saveSettings'),
      }}
    >
      <fieldset className="min-w-0" disabled={saving}>
        <SettingsSummary
          active={enabled}
          title={changed ? tr('remote.afterSaving') + ' · ' + state : state}
          action={
            <Button size="sm" onClick={() => setDraft({ ...draft, paused: !draft.paused })}>
              {draft.paused ? tr('remote.resumeCollaboration') : tr('remote.pauseCollaboration')}
            </Button>
          }
        >
          <p>
            {draft.paused && tr('remote.afterResuming')}
            {tr('remote.visibleProjectCount', { value: visible.length, value2: projects.size })}
          </p>
          <p>{tr('remote.unlinkedSessionScope')}</p>
        </SettingsSummary>

        <label className="flex min-h-11 items-center justify-between gap-2 text-ink">
          {tr('remote.setScope')}
          <Select
            className="min-w-0 w-3/5 max-w-64 truncate sm:min-h-9"
            disabled={invalid}
            value={selected}
            onChange={(e) => setScope(e.target.value)}
          >
            <option value="">{tr('remote.deviceDefault')}</option>
            {Array.from(keys, (key) => (
              <option key={key} value={key}>
                {projects.get(key) ?? tr('remote.outsideScope')} · #
                {key.slice(key.indexOf(':') + 1).slice(0, 8)} ·{' '}
                {overrides.has(key) ? summary(overrides.get(key)!) : tr('remote.inherit')}
              </option>
            ))}
          </Select>
        </label>
        {!selected && draft.projects.length > 0 && (
          <p className="mt-1 text-label text-mute-strong">
            {tr('remote.customProjectCount', { value: draft.projects.length })}
          </p>
        )}
        {selected && (
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-label text-mute-strong">
            <div className="min-w-0 flex-1">
              {stale
                ? tr('remote.projectOutsideScope')
                : custom
                  ? tr('remote.projectOverride')
                  : tr('remote.overrideDefault')}
              <p className="mono text-code">
                <bdi>{selected}</bdi>
              </p>
            </div>
            {(custom || stale) && (
              <Button size="sm" variant="ghost" onClick={() => update()}>
                {stale
                  ? custom
                    ? tr('remote.removePreviousSettings')
                    : tr('remote.backToDefaults')
                  : tr('remote.restoreInheritance')}
              </Button>
            )}
          </div>
        )}
        {full && <p role="alert">{tr('remote.overrideLimit')}</p>}
        {!stale && !full && (
          <>
            <PermissionGroup title={tr('remote.visibleContent')} />
            <Toggle
              className={settingToggle}
              label={tr('remote.viewDirectoryAndStatus')}
              checked={access.directory}
              onChange={(on) => update(directoryOnly(on))}
            />
            {!access.directory ? (
              <p className="text-label text-mute-strong">{tr('remote.directoryPermissionHint')}</p>
            ) : (
              <>
                <Toggle
                  className={settingToggle}
                  label={tr('remote.viewWorkProgress')}
                  checked={access.activity}
                  onChange={(activity) => update({ ...access, activity })}
                />
                <label className="flex min-h-11 items-center justify-between gap-2">
                  {tr('remote.readableRecentMessages')}
                  <Input
                    wrapperClassName="w-24 shrink-0 sm:min-h-9"
                    className="text-right tabular-nums"
                    trailing={
                      <span className="text-label text-mute-strong">
                        {tr('remote.messageUnit')}
                      </span>
                    }
                    aria-label={tr('remote.readableRecentMessages')}
                    aria-describedby="collaboration-limit-hint"
                    inputMode="numeric"
                    value={invalidLimit ?? String(access.messageLimit)}
                    error={invalid}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (!/^\d+$/.test(value) || Number(value) > MAX_COLLABORATION_MESSAGES) {
                        setInvalidLimit(value);
                      } else {
                        setInvalidLimit(undefined);
                        update({ ...access, messageLimit: Number(value) });
                      }
                    }}
                  />
                </label>
                <p id="collaboration-limit-hint" className="mt-1 text-label text-mute-strong">
                  {tr('remote.messageSharingHint', { value: MAX_COLLABORATION_MESSAGES })}
                </p>
                <PermissionGroup title={tr('remote.messagesAndWake')} />
                <Toggle
                  className={settingToggle}
                  label={tr('remote.idleTopicAlerts')}
                  checked={access.wake}
                  onChange={(wake) => update({ ...access, wake })}
                />
                <Toggle
                  className={settingToggle}
                  label={tr('remote.steerWhileBusy')}
                  checked={access.steer}
                  onChange={(steer) => update({ ...access, steer })}
                />
                {(access.wake || access.steer) && (
                  <p className="text-label text-mute-strong">{tr('remote.topicAlertHint')}</p>
                )}
              </>
            )}
          </>
        )}
      </fieldset>
      {revoking && (
        <Modal open title={tr('remote.revokeCollaboration')} onClose={() => setRevoking(false)}>
          <p className="text-body-small text-ink2">{tr('remote.replaceDraftWarning')}</p>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setRevoking(false)}>
              {tr('common.cancel')}
            </Button>
            <Button size="sm" onClick={() => revoke(true)}>
              {tr('remote.keepDirectoryOnly')}
            </Button>
            <Button size="sm" onClick={() => revoke(false)}>
              {tr('remote.disableAllCollaboration')}
            </Button>
          </div>
        </Modal>
      )}
    </DeviceSettings>
  );
}
