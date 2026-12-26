/**
 * AGENT-CODE-HOOK | Agent Chamber / plans/remote-harness-sessions-prototype.md §3.2–3.4、RH-21
 * 只编辑本人未绑定会话的设备策略。发现范围和显式绑定各自独立，不打开会话。
 * 与 remote-api.ts、tests/remote.test.tsx 和 remote-protocol 协作策略同步维护。
 */
import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useRef, useState } from 'react';
import {
  collaborationProjectKey,
  type CollaborationAccess,
  type CollaborationPolicy,
  type RemoteEndpoint,
} from '@agent-chamber/remote-protocol';
import { HttpError } from '../../lib/http';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Field, Input, Modal, Select, Toggle } from '../../ui';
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
    access.wake && uiText('remote.idleAlerts'),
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

  return (
    <Modal
      open
      title={tr('remote.agentCollaboration')}
      className="min-w-0"
      onClose={() => {
        if (!write.current) close();
      }}
    >
      <div className="min-w-0 space-y-3 text-body-small text-ink2 [overflow-wrap:anywhere]">
        {device && (
          <p className="font-medium text-ink">
            <bdi>{device.name}</bdi>{' '}
            <span className="mono text-code text-mute-strong">#{device.id.slice(0, 8)}</span>
          </p>
        )}
        {!device || !usable || error ? (
          <>
            <p role="alert">
              {!device
                ? tr('remote.deviceNoLongerAvailable')
                : !usable
                  ? tr('remote.waitingForResync')
                  : error}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button disabled={saving} onClick={() => back()}>
                {tr('remote.backToDevices')}
              </Button>
              {device && usable && (
                <Button onClick={() => setReload((n) => n + 1)}>{tr('common.reloadData')}</Button>
              )}
            </div>
          </>
        ) : !initial ? (
          <p role="status">{tr('remote.loadingCollaboration')}</p>
        ) : (
          <PolicyEditor device={device} initial={initial} saving={saving} save={save} back={back} />
        )}
      </div>
    </Modal>
  );
}

function PolicyEditor({
  device,
  initial,
  saving,
  save,
  back,
}: {
  device: RemoteEndpoint;
  initial: CollaborationPolicy;
  saving: boolean;
  save: (draft: CollaborationPolicy) => void;
  back: Props['back'];
}) {
  const tr = useUiText();
  const [draft, setDraft] = useState(initial);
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

  return (
    <>
      <p>{tr('remote.unlinkedSessionScope')}</p>
      <fieldset className="min-w-0 space-y-3" disabled={saving}>
        <section className="border-l-2 border-teal bg-teal/5 px-3 py-2 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 className="font-medium text-ink">
              {changed ? tr('remote.afterSaving') : tr('remote.currentScope')} ·{' '}
              {draft.paused
                ? tr('remote.allPaused')
                : tr('remote.visibleProjectCount', {
                    value: visible.length,
                    value2: projects.size,
                  })}
            </h3>
            <Button
              size="sm"
              icon={draft.paused ? 'play' : 'pause'}
              onClick={() => setDraft({ ...draft, paused: !draft.paused })}
            >
              {draft.paused ? tr('remote.resumeCollaboration') : tr('remote.pauseCollaboration')}
            </Button>
          </div>
          <p className="text-label">
            {tr('remote.deviceDefaultSummary', {
              value: draft.paused && tr('remote.afterResuming'),
              value2: summary(draft.defaults),
            })}
          </p>
          <p className="text-label text-mute-strong">
            {tr('remote.customProjectCount', { value: draft.projects.length })}
          </p>
        </section>
        <Field label={tr('remote.setScope')}>
          <Select disabled={invalid} value={selected} onChange={(e) => setScope(e.target.value)}>
            <option value="">{tr('remote.deviceDefault')}</option>
            {Array.from(keys, (key) => (
              <option key={key} value={key}>
                {projects.get(key) ?? tr('remote.outsideScope')} · #
                {key.slice(key.indexOf(':') + 1).slice(0, 8)} ·{' '}
                {overrides.has(key) ? summary(overrides.get(key)!) : tr('remote.inherit')}
              </option>
            ))}
          </Select>
        </Field>
        {selected && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 basis-40 text-label">
              <bdi className="text-ink">
                {projects.get(selected) ?? tr('remote.projectOutsideScope')}
              </bdi>
              <p className="mono text-code text-mute-strong">
                <bdi>{selected}</bdi>
              </p>
              {custom ? summary(custom) : !stale && tr('remote.overrideDefault')}
            </div>
            {(custom || stale) && (
              <Button size="sm" onClick={() => update()}>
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
          <div className="space-y-3">
            <div>
              <Toggle
                className="w-full justify-between"
                label={tr('remote.viewDirectoryAndStatus')}
                checked={access.directory}
                onChange={(on) => update(directoryOnly(on))}
              />
              <p className="text-label text-mute-strong">{tr('remote.directoryPermissionHint')}</p>
            </div>
            {access.directory && (
              <>
                <Toggle
                  className="w-full justify-between"
                  label={tr('remote.viewWorkProgress')}
                  checked={access.activity}
                  onChange={(activity) => update({ ...access, activity })}
                />
                <Field
                  label={tr('remote.readableRecentMessages')}
                  hint={tr('remote.messageSharingHint')}
                  error={invalid ? tr('remote.messageLimitRange') : undefined}
                >
                  <Input
                    inputMode="numeric"
                    value={invalidLimit ?? String(access.messageLimit)}
                    error={invalid}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (!/^\d+$/.test(value) || Number(value) > 100) setInvalidLimit(value);
                      else {
                        setInvalidLimit(undefined);
                        update({ ...access, messageLimit: Number(value) });
                      }
                    }}
                  />
                </Field>
                <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
                  <Toggle
                    className="w-full justify-between"
                    label={tr('remote.idleTopicAlerts')}
                    checked={access.wake}
                    onChange={(wake) => update({ ...access, wake })}
                  />
                  <Toggle
                    className="w-full justify-between"
                    label={tr('remote.steerWhileBusy')}
                    checked={access.steer}
                    onChange={(steer) => update({ ...access, steer })}
                  />
                </div>
                {(access.wake || access.steer) && (
                  <p className="border-l-2 border-amber pl-2 text-label">
                    {tr('remote.topicAlertHint')}
                  </p>
                )}
              </>
            )}
          </div>
        )}
        <details className="border-t border-line">
          <summary className="cursor-pointer py-3 text-teal-d">
            {tr('remote.revokeCollaboration')}
          </summary>
          <p className="text-label">{tr('remote.replaceDraftWarning')}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => revoke(true)}>
              {tr('remote.keepDirectoryOnly')}
            </Button>
            <Button size="sm" onClick={() => revoke(false)}>
              {tr('remote.disableAllCollaboration')}
            </Button>
          </div>
        </details>
      </fieldset>
      <div className="sticky -bottom-6 -mx-2 flex flex-wrap items-center justify-end gap-2 border-t border-line bg-paper-raised px-2 py-3">
        {changed && (
          <span className="mr-auto text-label text-mute-strong" role="status">
            {tr('remote.effectiveOnSave')}
          </span>
        )}
        <Button size="sm" disabled={saving} onClick={() => back()}>
          {tr('remote.backToDevices')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          loadingLabel={tr('common.savingEllipsis')}
          disabled={invalid || !changed}
          onClick={() => save(draft)}
        >
          {tr('remote.saveSettings')}
        </Button>
      </div>
    </>
  );
}
