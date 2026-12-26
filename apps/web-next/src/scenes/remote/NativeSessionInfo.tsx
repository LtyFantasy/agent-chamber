/**
 * AGENT-CODE-HOOK | Agent Chamber / plans/remote-harness-sessions-prototype.md RH-22
 * 只消费当前会话原生事实。标题和目标的编辑基线不能跟随刷新，子 Agent 不读取正文。
 */
import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
  get active() {
    return uiText('remote.inProgress');
  },
  get paused() {
    return uiText('common.pausedStatus');
  },
  get blocked() {
    return uiText('common.blocked');
  },
  get usageLimited() {
    return uiText('remote.usageLimited');
  },
  get budgetLimited() {
    return uiText('remote.budgetLimited');
  },
  get complete() {
    return uiText('common.done');
  },
  get unknown() {
    return uiText('remote.unknownStatus');
  },
};

const goalAction: Record<GoalOperation, string> = {
  get pause() {
    return uiText('remote.pauseGoal');
  },
  get resume() {
    return uiText('remote.resumeGoal');
  },
  get cancel() {
    return uiText('remote.cancelGoal');
  },
};

type NativeProps = {
  session: RemoteSession;
  reason: string;
  submit: (action: RemoteAction) => void;
};

/** 手机拆到标题与状态两处，给权限摘要留空间。 */
export function GoalSummary({ session }: { session: RemoteSession }) {
  const tr = useUiText();
  const goal = session.capabilities.native?.goal;
  if (!goal) return null;
  return (
    <span className="ml-auto shrink-0 text-code text-teal-d">
      {tr('remote.goalStatus', { value: goalStatus[goal.status] })}
    </span>
  );
}

/** 有正在运行的才高亮运行数，零和未知均回到明确标注的派遣数。 */
export function SubagentSummary({ session }: { session: RemoteSession }) {
  const tr = useUiText();
  const agents = session.capabilities.native?.subagents;
  if (!agents) return null;
  const running = !!agents.running;
  const count = running ? agents.running : agents.dispatched;
  const label = running
    ? tr('remote.runningSubagents', { value: count })
    : tr('remote.delegatedSubagents', { value: count });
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
      {running ? count : tr('remote.dispatchedCount', { value: count })}
    </span>
  );
}

function GoalDetails({ goal, session, reason, submit }: NativeProps & { goal: NativeGoal }) {
  const tr = useUiText();
  const [confirm, setConfirm] = useState(false);
  const { tokensUsed, tokenBudget, timeUsedSeconds, turnsUsed } = goal;
  const stats = [
    tokensUsed !== undefined &&
      tr('remote.tokensUsed', { value: tokensUsed.toLocaleString(uiLocale()) }),
    tokenBudget !== undefined &&
      tr('remote.tokenBudget', { value: tokenBudget.toLocaleString(uiLocale()) }),
    timeUsedSeconds !== undefined && tr('remote.elapsedSeconds', { value: timeUsedSeconds }),
    turnsUsed !== undefined && tr('remote.turnCount', { value: turnsUsed }),
  ].filter(Boolean);
  const action = (operation: GoalOperation) =>
    ({ kind: 'goal', operation, expectedRevision: goal.revision }) as const;
  const allowed = goal.operations.filter((op) => supportsNative(session, action(op)));
  const apply = (op: GoalOperation) => {
    if (!reason && allowed.includes(op)) submit(action(op));
  };
  return (
    <section aria-label={tr('remote.nativeGoal')} className="space-y-2 border-l-2 border-teal pl-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <strong className="font-medium text-ink">{tr('remote.goal')}</strong>
        <span className="text-teal-d">{goalStatus[goal.status]}</span>
      </div>
      <p
        tabIndex={0}
        aria-label={tr('remote.goalDetails')}
        className="max-h-[30dvh] overflow-y-auto whitespace-pre-wrap text-ink"
      >
        {goal.objective}
      </p>
      {goal.truncated && <p>{tr('remote.truncatedGoal')}</p>}
      {!!stats.length && <p className="text-code text-mute-strong">{stats.join(' · ')}</p>}
      {allowed.includes('pause') && (
        <p className="text-code text-mute-strong">{tr('remote.pauseGoalHint')}</p>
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
        <p className="text-mute-strong">{tr('remote.readOnlyGoal')}</p>
      )}
      {confirm && !reason && allowed.includes('cancel') && (
        <Modal open title={tr('remote.cancelGoalPrompt')} onClose={() => setConfirm(false)}>
          <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
            <p className="text-ink">{session.title || tr('remote.untitledSession')}</p>
            <p className="max-h-[30dvh] overflow-y-auto whitespace-pre-wrap">{goal.objective}</p>
            {goal.truncated && <p>{tr('remote.goalPartial')}</p>}
            <p>{tr('remote.cancelGoalWarning')}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="sm" onClick={() => setConfirm(false)}>
                {tr('remote.keepGoal')}
              </Button>
              <Button size="sm" variant="primary" onClick={() => apply('cancel')}>
                {tr('remote.confirmCancelGoal')}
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
  const tr = useUiText();
  const { goal, subagents, rename: editable } = session.capabilities.native ?? {};
  return (
    <div className="space-y-3 border-y border-line py-3">
      {!current && (goal || subagents) && <p role="status">{tr('remote.lastSyncedState')}</p>}
      {editable && (
        <Button size="sm" icon="edit" disabled={!!reason} onClick={rename}>
          {tr('remote.renameSession')}
        </Button>
      )}
      {subagents && (
        <p>
          {tr('remote.subagentSummary', {
            value: subagents.dispatched,
            value2:
              subagents.running === undefined
                ? tr('remote.unknownRunState')
                : current
                  ? tr('remote.runningCount', { value: subagents.running })
                  : tr('remote.previouslyRunning', { value: subagents.running }),
          })}
        </p>
      )}
      {goal ? (
        <GoalDetails
          key={JSON.stringify([session.runtimeId, goal.revision, reason, goal.operations])}
          {...{ session, goal, reason, submit }}
        />
      ) : (
        <p className="text-mute-strong">{tr('remote.noSyncedGoal')}</p>
      )}
      {!editable && <p className="text-mute-strong">{tr('remote.renameUnsupported')}</p>}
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
  const tr = useUiText();
  const [title, setTitle] = useState(target.title);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const parsed = nativeTitleSchema.safeParse(title);
  // 原生配置的字节限额独立于协议字符上限。先去掉两端空白，与实际提交内容一致。
  const limit = session.capabilities.native?.titleMaxBytes;
  const bytes = limit ? new TextEncoder().encode(title.trim()).length : 0;
  const error =
    limit && bytes > limit
      ? tr('remote.nativeTitleTooLong')
      : !parsed.success && title !== target.title
        ? tr('remote.sessionNameRange')
        : undefined;
  const changed =
    target.id !== session.id ||
    target.runtimeId !== session.runtimeId ||
    target.endpointId !== session.endpointId ||
    target.installationId !== session.installationId ||
    target.workspaceId !== session.workspaceId ||
    target.title !== session.title;
  const blocked = changed
    ? tr('remote.sessionTitleChanged')
    : reason || (!session.capabilities.native?.rename ? tr('remote.renameUnsupported') : '');
  const disabled = !!blocked || !!error || !parsed.success || parsed.data === target.title;
  return (
    <Modal open title={tr('remote.renameSession')} onClose={close}>
      <form
        className="space-y-3 text-body-small text-ink2 [overflow-wrap:anywhere]"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !parsed.success) return;
          submit({ kind: 'rename', title: parsed.data, expectedTitle: target.title });
        }}
      >
        <Field
          label={tr('remote.sessionName')}
          hint={tr('remote.nativeTitleHint', {
            value: limit ? tr('remote.titleBytes', { value: bytes, value2: limit }) : '',
          })}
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
            {tr('common.cancel')}
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={disabled}>
            {tr('remote.saveName')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
