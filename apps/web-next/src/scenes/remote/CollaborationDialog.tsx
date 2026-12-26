/**
 * AGENT-CODE-HOOK | Agent Chamber / plans/remote-harness-sessions-prototype.md §3.2–3.4、RH-21
 * 只编辑本人未绑定会话的设备策略。发现范围和显式绑定各自独立，不打开会话。
 * 与 remote-api.ts、tests/remote.test.tsx 和 remote-protocol 协作策略同步维护。
 */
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
  if (!access.directory) return '已排除';
  const extra = [
    access.activity && '工作进展',
    access.messageLimit > 0 && '最近 ' + access.messageLimit + ' 条正文',
    access.wake && '空闲提醒',
    access.steer && '忙时插话',
  ].filter(Boolean);
  return extra.length ? ['目录', ...extra].join(' · ') : '仅目录和状态';
}

export function CollaborationDialog({ api, device, usable, close, back }: Props) {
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
          setError(denied(e) ? '此设备的协作设置不可用。' : '无法读取协作设置，请稍后重试。');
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
          '已保存「' + device.name + '」的 Agent 协作设置。' + (saved.paused ? '协作已暂停。' : ''),
        );
    } catch (e) {
      // 失败可能是回执丢失，不能重放旧权限；重新读取才允许编辑。
      if (!controller.signal.aborted)
        setError(
          e instanceof HttpError && e.status === 409
            ? '另一端已修改协作设置。未覆盖该修改，请重新读取后核对。'
            : '未确认保存结果。请重新读取，核对实际授权。',
        );
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  return (
    <Modal
      open
      title="Agent 协作"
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
              {!device ? '此设备已不可用。' : !usable ? '正在等待设备目录重新同步。' : error}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button disabled={saving} onClick={() => back()}>
                返回设备
              </Button>
              {device && usable && (
                <Button onClick={() => setReload((n) => n + 1)}>重新读取</Button>
              )}
            </div>
          </>
        ) : !initial ? (
          <p role="status">正在读取协作设置…</p>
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
      <p>
        仅向你名下的活跃 Agent 开放未绑定会话。已绑定会话单独授权。读取限已同步内容，不启动会话。
      </p>
      <fieldset className="min-w-0 space-y-3" disabled={saving}>
        <section className="border-l-2 border-teal bg-teal/5 px-3 py-2 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 className="font-medium text-ink">
              {changed ? '保存后' : '当前范围'} ·{' '}
              {draft.paused
                ? '全部暂停'
                : '可见 ' + visible.length + ' / ' + projects.size + ' 个项目'}
            </h3>
            <Button
              size="sm"
              icon={draft.paused ? 'play' : 'pause'}
              onClick={() => setDraft({ ...draft, paused: !draft.paused })}
            >
              {draft.paused ? '恢复协作' : '暂停协作'}
            </Button>
          </div>
          <p className="text-label">
            {draft.paused && '恢复后 · '}设备默认 · {summary(draft.defaults)}
          </p>
          <p className="text-label text-mute-strong">
            已单独设置 {draft.projects.length} 项。其他项目及新项目中的会话继承设备默认。
          </p>
        </section>
        <Field label="设置范围">
          <Select disabled={invalid} value={selected} onChange={(e) => setScope(e.target.value)}>
            <option value="">设备默认</option>
            {Array.from(keys, (key) => (
              <option key={key} value={key}>
                {projects.get(key) ?? '发现范围外'} · #{key.slice(key.indexOf(':') + 1).slice(0, 8)}{' '}
                · {overrides.has(key) ? summary(overrides.get(key)!) : '继承'}
              </option>
            ))}
          </Select>
        </Field>
        {selected && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 basis-40 text-label">
              <bdi className="text-ink">{projects.get(selected) ?? '此项目暂不在发现范围。'}</bdi>
              <p className="mono text-code text-mute-strong">
                <bdi>{selected}</bdi>
              </p>
              {custom ? summary(custom) : !stale && '当前继承设备默认，修改后将单独设置。'}
            </div>
            {(custom || stale) && (
              <Button size="sm" onClick={() => update()}>
                {stale ? (custom ? '移除旧设置' : '返回默认') : '恢复继承'}
              </Button>
            )}
          </div>
        )}
        {full && <p role="alert">已达 512 条项目设置上限，请先恢复其他项目的继承。</p>}
        {!stale && !full && (
          <div className="space-y-3">
            <div>
              <Toggle
                className="w-full justify-between"
                label="查看目录和状态"
                checked={access.directory}
                onChange={(on) => update(directoryOnly(on))}
              />
              <p className="text-label text-mute-strong">
                含设备、会话标题、工作目录、活跃时间和状态。关闭时一并清除当前范围的进展、正文和提醒权限。
              </p>
            </div>
            {access.directory && (
              <>
                <Toggle
                  className="w-full justify-between"
                  label="查看工作进展"
                  checked={access.activity}
                  onChange={(activity) => update({ ...access, activity })}
                />
                <Field
                  label="可读最近正文条数"
                  hint="0 不共享正文。最多 100 条对话，含期间的工具输入与输出，均按原文提供。"
                  error={invalid ? '请输入 0 至 100 的整数。' : undefined}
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
                    label="空闲时话题提醒"
                    checked={access.wake}
                    onChange={(wake) => update({ ...access, wake })}
                  />
                  <Toggle
                    className="w-full justify-between"
                    label="忙时插话"
                    checked={access.steer}
                    onChange={(steer) => update({ ...access, steer })}
                  />
                </div>
                {(access.wake || access.steer) && (
                  <p className="border-l-2 border-amber pl-2 text-label">
                    提醒需核实来源，沿用原会话权限，可能触发模型调用。不会自动启动已关闭的会话。
                  </p>
                )}
              </>
            )}
          </div>
        )}
        <details className="border-t border-line">
          <summary className="cursor-pointer py-3 text-teal-d">撤销协作授权</summary>
          <p className="text-label">
            以已保存的范围为准，替换当前草稿。保留目录只清除进展、正文和提醒权限，已排除的项目仍隐藏。
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => revoke(true)}>
              仅保留原目录
            </Button>
            <Button size="sm" onClick={() => revoke(false)}>
              关闭全部协作权限
            </Button>
          </div>
        </details>
      </fieldset>
      <div className="sticky -bottom-6 -mx-2 flex flex-wrap items-center justify-end gap-2 border-t border-line bg-paper-raised px-2 py-3">
        {changed && (
          <span className="mr-auto text-label text-mute-strong" role="status">
            保存后生效
          </span>
        )}
        <Button size="sm" disabled={saving} onClick={() => back()}>
          返回设备
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          loadingLabel="保存中…"
          disabled={invalid || !changed}
          onClick={() => save(draft)}
        >
          保存设置
        </Button>
      </div>
    </>
  );
}
