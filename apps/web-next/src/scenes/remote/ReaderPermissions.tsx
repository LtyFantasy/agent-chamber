'use client';

/** AGENT-CODE-HOOK | Remote Harness §3.2–3.4、§8.2
 * 只编辑单个读者的草稿。未识别的范围必须阻止应用，不能降级为全部共同话题。 */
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
    if (!checked.success) return { error: '请逐项填写完整的话题 ID 或话题链接。' };
    ids.add(checked.data);
    if (ids.size > 10) return { error: '最多指定 10 个话题。' };
  }
  if (text.trim() && !ids.size) return { error: '请填写话题 ID 或链接，或清空此栏。' };
  return { ids: [...ids] };
}

export function permissionSummary(p?: SessionPermission) {
  if (!p) return '仅状态';
  const items = [
    p.activity && '活动',
    p.messageLimit > 0 && '最近 ' + p.messageLimit + ' 条',
    p.notify && (p.topicIds.length ? p.topicIds.length + ' 个话题提醒' : '共同话题提醒'),
    p.wake && '空闲唤醒',
    p.steer && '忙时提醒',
  ].filter(Boolean);
  return items.length ? items.join(' · ') : '仅状态';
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
    <Modal open title="协作权限" onClose={close} className="min-w-0">
      <div className="min-w-0 space-y-3 text-body-small text-ink">
        <div className="space-y-1">
          <h3 className="break-all font-medium">{name}</h3>
          <p className="break-all font-mono text-code text-mute-strong">{readerId}</p>
          <p className="text-label text-ink2">
            已共享状态。可按下方设置读取已同步的原文和工具详情。
          </p>
        </div>
        <Toggle
          label="查看活动摘要"
          className="w-full justify-between"
          checked={activity}
          onChange={setActivity}
        />
        <Field
          label="可读取最近消息条数"
          hint="0 关闭正文共享。最近 1 至 100 条对话内的工具输入和输出一并提供，不占对话条数。"
          error={invalidLimit ? '请输入 0 至 100 的整数。' : undefined}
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
            label="接收话题提醒"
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
              本会话已暂停接收所有提醒。
            </p>
          )}
          {notify && (
            <>
              <p className="text-label text-ink2">
                只发送固定提醒，原文留在话题中。提醒不能代替人类审批。
                {session.capabilities.claude &&
                  '仅当 Claude Code 已接入且权限已知时，才会以外部消息投递。受理不代表已读。'}
              </p>
              <Toggle
                label="允许空闲唤醒"
                className="w-full justify-between"
                checked={wake}
                onChange={setWake}
              />
              <Toggle
                label={busySend === 'steer' ? '允许忙时插话' : '允许忙时提醒'}
                className="w-full justify-between"
                checked={steer}
                disabled={busySend === 'none' && !steer}
                onChange={setSteer}
              />
              {busySend !== 'steer' && (
                <p className="text-label text-ink2">
                  {busySend === 'queue'
                    ? '忙时提醒将进入原生队列，等待下一轮。'
                    : busySend === 'native'
                      ? '忙时由原客户端决定发送时机，提醒可能排队到下一轮。'
                      : '当前会话不支持忙时提醒。'}
                </p>
              )}
              <p className="border-l-2 border-amber pl-2 text-label text-ink">
                {access?.sandbox === 'dangerFullAccess' && '上次同步为完全访问。'}
                {access?.nativeMode === 'yolo' && '上次同步为 Kimi yolo，操作可能跳过审批。'}
                {access?.claudeMode === 'bypassPermissions' &&
                  '上次同步为 Claude Code 跳过审批模式。'}
                {!wake && !steer
                  ? '请选择允许提醒的时机。'
                  : '提醒会沿用原会话权限，可能触发模型调用。'}
              </p>
              <Field
                label="允许提醒的话题"
                hint="留空允许全部共同话题。最多填 10 个 ID 或链接。"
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
          <span className="min-w-0 flex-1 text-label text-mute-strong">保存后生效</span>
          <Button size="sm" onClick={close}>
            返回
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
            应用权限
          </Button>
        </div>
      </div>
    </Modal>
  );
}
