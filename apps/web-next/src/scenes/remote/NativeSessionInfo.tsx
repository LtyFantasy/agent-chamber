/**
 * AGENT-CODE-HOOK | Agent Chamber / plans/remote-harness-sessions-prototype.md RH-22
 * 只消费当前会话原生事实。标题和目标的编辑基线不能跟随刷新，子 Agent 不读取正文。
 */
import { useEffect, useRef, useState } from 'react';
import {
  nativeTitleSchema,
  supportsNative,
  type GoalOperation,
  type NativeGoal,
  type RemoteAction,
  type RemoteSession,
} from '@agent-chamber/remote-protocol';
import { Button, Field, Icon, Input, Modal } from '../../ui';

const goalStatus: Record<NativeGoal['status'], string> = {
  active: '执行中',
  paused: '已暂停',
  blocked: '受阻',
  usageLimited: '用量受限',
  budgetLimited: '预算受限',
  complete: '已完成',
  unknown: '状态未知',
};

const goalAction: Record<GoalOperation, string> = {
  pause: '暂停目标',
  resume: '继续目标',
  cancel: '取消目标',
};

type NativeProps = {
  session: RemoteSession;
  reason: string;
  submit: (action: RemoteAction) => void;
};

/** 手机拆到标题与状态两处，给权限摘要留空间。 */
export function GoalSummary({ session }: { session: RemoteSession }) {
  const goal = session.capabilities.native?.goal;
  if (!goal) return null;
  return (
    <span className="ml-auto shrink-0 text-code text-teal-d">目标{goalStatus[goal.status]}</span>
  );
}

/** 有正在运行的才高亮运行数，零和未知均回到明确标注的派遣数。 */
export function SubagentSummary({ session }: { session: RemoteSession }) {
  const agents = session.capabilities.native?.subagents;
  if (!agents) return null;
  const running = !!agents.running;
  const count = running ? agents.running : agents.dispatched;
  const label = running ? count + ' 个子 Agent 运行中' : '已派遣 ' + count + ' 个子 Agent';
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={
        'inline-flex items-center gap-1 shrink-0 ' + (running ? 'text-teal-d' : 'text-mute-strong')
      }
    >
      <Icon name="bot" size={13} />
      {running ? count : '已派 ' + count}
    </span>
  );
}

function GoalDetails({ goal, session, reason, submit }: NativeProps & { goal: NativeGoal }) {
  const [confirm, setConfirm] = useState(false);
  const { tokensUsed, tokenBudget, timeUsedSeconds, turnsUsed } = goal;
  const stats = [
    tokensUsed !== undefined && '已用 ' + tokensUsed.toLocaleString('zh-CN') + ' tokens',
    tokenBudget !== undefined && '预算 ' + tokenBudget.toLocaleString('zh-CN') + ' tokens',
    timeUsedSeconds !== undefined && '已用 ' + timeUsedSeconds + ' 秒',
    turnsUsed !== undefined && turnsUsed + ' 轮',
  ].filter(Boolean);
  const action = (operation: GoalOperation) =>
    ({ kind: 'goal', operation, expectedRevision: goal.revision }) as const;
  const allowed = goal.operations.filter((op) => supportsNative(session, action(op)));
  const apply = (op: GoalOperation) => {
    if (!reason && allowed.includes(op)) submit(action(op));
  };
  return (
    <section aria-label="原生目标" className="space-y-2 border-l-2 border-teal pl-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <strong className="font-medium text-ink">目标 · Goal</strong>
        <span className="text-teal-d">{goalStatus[goal.status]}</span>
      </div>
      <p
        tabIndex={0}
        aria-label="目标内容"
        className="max-h-[30dvh] overflow-y-auto whitespace-pre-wrap text-ink"
      >
        {goal.objective}
      </p>
      {goal.truncated && <p>仅显示部分目标，请在电脑端查看全文。</p>}
      {!!stats.length && <p className="text-code text-mute-strong">{stats.join(' · ')}</p>}
      {allowed.includes('pause') && (
        <p className="text-code text-mute-strong">暂停后，当前轮次是否继续由原生客户端决定。</p>
      )}
      {allowed.length ? (
        <div className="flex flex-wrap gap-2">
          {allowed.map((op) => (
            <Button
              key={op}
              size="sm"
              variant={op === 'cancel' ? 'line' : 'primary'}
              disabled={!!reason}
              onClick={() => (op === 'cancel' ? setConfirm(true) : apply(op))}
            >
              {goalAction[op]}
            </Button>
          ))}
        </div>
      ) : (
        <p className="text-mute-strong">当前原生目标仅供查看。</p>
      )}
      {confirm && !reason && allowed.includes('cancel') && (
        <Modal open title="取消原生目标？" onClose={() => setConfirm(false)}>
          <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
            <p className="text-ink">{session.title || '未命名会话'}</p>
            <p className="max-h-[30dvh] overflow-y-auto whitespace-pre-wrap">{goal.objective}</p>
            {goal.truncated && <p>这里只显示了部分目标。</p>}
            <p>将清除电脑端的这个目标。当前轮次仍可能继续执行，具体由原生客户端决定。</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="sm" onClick={() => setConfirm(false)}>
                保留目标
              </Button>
              <Button size="sm" variant="primary" onClick={() => apply('cancel')}>
                确认取消目标
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

export function NativeSessionInfo({
  session,
  reason,
  submit,
  rename,
  current,
}: NativeProps & { rename: () => void; current: boolean }) {
  const { goal, subagents, rename: editable } = session.capabilities.native ?? {};
  return (
    <div className="space-y-3 border-y border-line py-3">
      {!current && (goal || subagents) && (
        <p role="status">以下为上次同步的记录，当前状态待确认。</p>
      )}
      {editable && (
        <Button size="sm" icon="edit" disabled={!!reason} onClick={rename}>
          重命名会话
        </Button>
      )}
      {subagents && (
        <p>
          已派遣 {subagents.dispatched} 个子 Agent ·{' '}
          {subagents.running === undefined
            ? '运行状态未知'
            : current
              ? subagents.running + ' 个运行中'
              : '上次运行中 ' + subagents.running + ' 个'}
        </p>
      )}
      {goal ? (
        <GoalDetails
          key={JSON.stringify([session.runtimeId, goal.revision, reason, goal.operations])}
          {...{ session, goal, reason, submit }}
        />
      ) : (
        <p className="text-mute-strong">未同步到原生目标。</p>
      )}
      {!editable && <p className="text-mute-strong">当前会话未提供原生改名。</p>}
      {reason && (editable || !!goal?.operations.length) && <p role="status">{reason}</p>}
    </div>
  );
}

export function RenameSessionDialog({
  target,
  session,
  reason,
  submit,
  close,
}: NativeProps & { target: RemoteSession; close: () => void }) {
  const [title, setTitle] = useState(target.title);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const parsed = nativeTitleSchema.safeParse(title);
  // 原生配置的字节限额独立于协议字符上限。先去掉两端空白，与实际提交内容一致。
  const limit = session.capabilities.native?.titleMaxBytes;
  const bytes = limit ? new TextEncoder().encode(title.trim()).length : 0;
  const error =
    limit && bytes > limit
      ? '超过原生标题上限，请缩短名称。'
      : !parsed.success && title !== target.title
        ? '请输入 1–200 个字符的单行名称。'
        : undefined;
  const changed =
    target.id !== session.id ||
    target.runtimeId !== session.runtimeId ||
    target.endpointId !== session.endpointId ||
    target.installationId !== session.installationId ||
    target.workspaceId !== session.workspaceId ||
    target.title !== session.title;
  const blocked = changed
    ? '会话或标题已变化，请关闭后重新核对。'
    : reason || (!session.capabilities.native?.rename ? '当前会话未提供原生改名。' : '');
  const disabled = !!blocked || !!error || !parsed.success || parsed.data === target.title;
  return (
    <Modal open title="重命名会话" onClose={close}>
      <form
        className="space-y-3 text-body-small text-ink2 [overflow-wrap:anywhere]"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !parsed.success) return;
          submit({ kind: 'rename', title: parsed.data, expectedTitle: target.title });
        }}
      >
        <Field
          label="会话名称"
          hint={
            '直接修改电脑端的原生标题。' +
            (limit ? '已用 ' + bytes + ' / ' + limit + ' 字节（UTF-8）。' : '')
          }
          error={error}
        >
          <Input
            ref={input}
            autoFocus
            autoComplete="off"
            enterKeyHint="done"
            value={title}
            error={!!error}
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        {blocked && <p role="status">{blocked}</p>}
        <div className="flex flex-wrap justify-end gap-3">
          <Button size="sm" onClick={close}>
            取消
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={disabled}>
            保存名称
          </Button>
        </div>
      </form>
    </Modal>
  );
}
