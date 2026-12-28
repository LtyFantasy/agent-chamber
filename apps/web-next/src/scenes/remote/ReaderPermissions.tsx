'use client';

/** AGENT-CODE-HOOK | Remote Harness §3.2–3.4、§8.2
 * 只编辑单个读者的草稿。未识别的范围必须阻止应用，不能降级为全部共同话题。 */
import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useState } from 'react';
import {
  permissionSchema,
  type RemoteSession,
  type SessionPermission,
} from '@agent-chamber/remote-protocol';
import { Button, Field, Input, Modal, Textarea, Toggle } from '../../ui';

type Props = {
  readerId: string;
  name: string;
  initial?: SessionPermission;
  session: RemoteSession;
  paused: boolean;
  apply: (next: SessionPermission) => void;
  close: () => void;
};

/** 只解析话题路径，避免把消息锚点、查询串或其他资源的 UUID 当作话题。 */
function readTopics(text: string) {
  const ids = new Set<string>();
  for (const entry of text.split(/[\s,，、;；]+/).filter(Boolean)) {
    let raw = entry;
    if (/^https?:\/\//i.test(entry) || entry.startsWith('/topics/')) {
      try {
        const url = new URL(entry, window.location.origin);
        raw = /^\/topics\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? '';
      } catch {
        raw = '';
      }
    }
    const checked = permissionSchema.shape.topicIds.element.safeParse(raw);
    if (!checked.success) return { error: uiText('remote.topicIdEach') };
    ids.add(checked.data);
    if (ids.size > 10) return { error: uiText('remote.topicLimit') };
  }
  if (text.trim() && !ids.size) return { error: uiText('remote.topicIdOrEmpty') };
  return { ids: [...ids] };
}

export function permissionSummary(p?: SessionPermission) {
  if (!p) return uiText('remote.statusOnly');
  const items = [
    p.activity && uiText('common.activity'),
    p.messageLimit > 0 && uiText('remote.recentCount', { value: p.messageLimit }),
    p.notify &&
      (p.topicIds.length
        ? uiText('remote.topicAlertCount', { value: p.topicIds.length })
        : uiText('remote.sharedTopicAlerts')),
    p.wake && uiText('remote.wakeWhenIdle'),
    p.steer && uiText('remote.busyAlerts'),
  ].filter(Boolean);
  return items.length ? items.join(' · ') : uiText('remote.statusOnly');
}

export function ReaderPermissions({
  readerId,
  name,
  initial,
  session,
  paused,
  apply,
  close,
}: Props) {
  const tr = useUiText();
  const [activity, setActivity] = useState(initial?.activity ?? false);
  const [limit, setLimit] = useState(String(initial?.messageLimit ?? 0));
  const [notify, setNotify] = useState(initial?.notify ?? false);
  const [wake, setWake] = useState(initial?.wake ?? false);
  const [steer, setSteer] = useState(initial?.steer ?? false);
  const [topics, setTopics] = useState(initial?.topicIds.join('\n') ?? '');
  const invalidLimit = !/^\d+$/.test(limit) || Number(limit) > 100;
  const scope = readTopics(notify ? topics : '');
  const access = session.capabilities.access;
  const busySend = session.capabilities.busySend;
  return (
    <Modal open title={tr('remote.collaborationPermissions')} onClose={close} className="min-w-0">
      <div className="min-w-0 space-y-3 text-body-small text-ink">
        <div className="space-y-1">
          <h3 className="break-all font-medium">{name}</h3>
          <p className="break-all font-mono text-code text-mute-strong">{readerId}</p>
          <p className="text-label text-ink2">{tr('remote.statusShared')}</p>
        </div>
        <Toggle
          label={tr('remote.viewActivity')}
          className="w-full justify-between"
          checked={activity}
          onChange={setActivity}
        />
        <Field
          label={tr('remote.messageReadLimit')}
          hint={tr('remote.messageReadHint')}
          error={invalidLimit ? tr('remote.messageLimitRange') : undefined}
        >
          <Input
            inputMode="numeric"
            value={limit}
            error={invalidLimit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </Field>
        <div className="space-y-2 border-t border-line pt-3">
          <Toggle
            label={tr('remote.receiveTopicAlerts')}
            className="w-full justify-between"
            checked={notify}
            onChange={(enabled) => {
              setNotify(enabled);
              if (!enabled) {
                setWake(false);
                setSteer(false);
              }
            }}
          />
          {paused && (
            <p role="status" className="text-label text-ink2">
              {tr('remote.alertsPaused')}
            </p>
          )}
          {notify && (
            <>
              <p className="text-label text-ink2">
                {tr('remote.alertContentHint', {
                  value: session.capabilities.claude && tr('remote.claudeExternalAlert'),
                })}
              </p>
              <Toggle
                label={tr('remote.allowIdleWake')}
                className="w-full justify-between"
                checked={wake}
                onChange={setWake}
              />
              <Toggle
                label={
                  busySend === 'steer' ? tr('remote.allowBusySteer') : tr('remote.allowBusyAlerts')
                }
                className="w-full justify-between"
                checked={steer}
                disabled={busySend === 'none' && !steer}
                onChange={setSteer}
              />
              {busySend !== 'steer' && (
                <p className="text-label text-ink2">
                  {busySend === 'queue'
                    ? tr('remote.busyAlertQueue')
                    : busySend === 'native'
                      ? tr('remote.clientAlertTiming')
                      : tr('remote.busyAlertsUnsupported')}
                </p>
              )}
              <p className="border-l-2 border-amber pl-2 text-label text-ink">
                {access?.sandbox === 'dangerFullAccess' && tr('remote.lastAccessFull')}
                {access?.nativeMode === 'yolo' && tr('remote.lastAccessYolo')}
                {access?.claudeMode === 'bypassPermissions' && tr('remote.lastAccessClaudeBypass')}
                {!wake && !steer
                  ? tr('remote.chooseAlertTiming')
                  : tr('remote.alertPermissionsHint')}
              </p>
              <Field
                label={tr('remote.allowedTopics')}
                hint={tr('remote.allowedTopicsHint')}
                error={scope.error}
              >
                <Textarea
                  value={topics}
                  rows={2}
                  spellCheck={false}
                  error={!!scope.error}
                  className="min-h-14 min-w-0 break-all"
                  onChange={(e) => setTopics(e.target.value)}
                />
              </Field>
            </>
          )}
        </div>
        <div className="sticky -bottom-6 -mx-2 flex flex-wrap items-center justify-end gap-2 border-t border-line bg-paper-raised px-2 py-3">
          <span className="mr-auto basis-full text-label text-mute-strong sm:basis-auto">
            {tr('remote.effectiveOnSave')}
          </span>
          <Button size="sm" onClick={close}>
            {tr('remote.back')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={invalidLimit || !!scope.error || (notify && !wake && !steer)}
            onClick={() => {
              if (invalidLimit || !scope.ids) return;
              apply({
                readerId,
                activity,
                messageLimit: Number(limit),
                notify,
                wake,
                steer,
                topicIds: scope.ids,
              });
            }}
          >
            {tr('remote.applyPermissions')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
