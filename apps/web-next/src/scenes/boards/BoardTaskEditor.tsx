'use client';

/**
 * AGENT-CODE-HOOK | Web Next Boards，任务概览编辑与冲突恢复
 * 权威文档：DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Boards。
 * 任务编辑基线只来自同板详情；概览可隐藏但草稿仍在。保存确认与详情读回分开，冲突只用授权重读恢复。
 * 修改合同或归属时同步文档侧 Hook；回归入口 tests/board-task-editor.test.tsx。
 */
import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import {
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
  type ReactNode,
} from 'react';
import { Priority, TaskStatus } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import { readBoardTask, updateBoardTask, type BoardTaskDetail } from '../../lib/board-task-api';
import { HttpError } from '../../lib/http';
import { Button, Field, IconButton, Input, Loading, Select, Textarea } from '../../ui';
import { BoardTaskAssignee } from './BoardTaskAssignee';
import { TASK_STATUS_LABELS, taskStatusLabel } from './BoardTaskCard';
import {
  dateInputChange,
  dateInputValue,
  EDIT_FIELDS,
  rebaseTaskDraft,
  taskChanges,
  taskDraft,
  type EditField,
  type TaskDraft,
  type TaskSaved,
} from './board-task-edit';

export type EditExitState = 'clean' | 'dirty' | 'busy';
type ReadMode = 'rebase' | 'saved' | 'denied';
type EditPhase = 'editing' | 'saving' | ReadMode | `reading-${ReadMode}` | 'denied-unverified';
type Milestone = { id: string; name: string };
const emptyValue = () => uiText('boards.emptyValue');

function assigneeName(task: BoardTaskDetail) {
  if (!task.assigneeId) return null;
  return `${task.assigneeName ?? task.assigneeId}${task.assigneeDeletedAt ? uiText('common.deletedSuffix') : ''}`;
}

function LabelEditor({
  labels,
  input,
  onInput,
  onChange,
  readOnly,
}: {
  labels: string[];
  input: string;
  onInput: (input: string) => void;
  readOnly: boolean;
  onChange: (labels: string[]) => void;
}) {
  const tr = useUiText();
  function add() {
    const label = input.trim();
    if (label && !labels.includes(label)) onChange([...labels, label]);
    onInput('');
  }
  return (
    <div className="min-w-0 space-y-2">
      {labels.length > 0 && (
        <ul aria-label={tr('boards.selectedLabels')} className="flex flex-wrap gap-2">
          {labels.map((label, index) => (
            <li
              key={`${index}:${label}`}
              className="flex max-w-full items-center border border-line"
            >
              <span className="min-w-0 px-2 text-caption whitespace-pre-wrap [overflow-wrap:anywhere]">
                {label || tr('boards.legacyEmptyLabel')}
              </span>
              <IconButton
                name="close"
                disabled={readOnly}
                size={12}
                className="composite-control shrink-0 border-0 sm:size-7"
                aria-label={tr('boards.removeLabel', { value: label || tr('boards.emptyValue') })}
                onClick={() => onChange(labels.filter((_, position) => position !== index))}
              />
            </li>
          ))}
        </ul>
      )}
      <Field label={tr('boards.labels')}>
        <Input
          placeholder={tr('boards.enterLabel')}
          value={input}
          readOnly={readOnly}
          onChange={(event) => onInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!readOnly) add();
          }}
          wrapperClassName="gap-1 pr-0"
          trailing={
            <IconButton
              name="plus"
              aria-label={tr('boards.addLabel')}
              disabled={readOnly}
              className="composite-control border-0 sm:size-10"
              onClick={add}
            />
          }
        />
      </Field>
    </div>
  );
}

export function BoardTaskEditor({
  boardId,
  initial,
  milestones,
  exitState,
  onCancel,
  onDirty,
  onSaved,
  onRead,
  children,
}: {
  boardId: string;
  initial: BoardTaskDetail;
  milestones: readonly Milestone[];
  exitState: RefObject<EditExitState>;
  onCancel: () => void;
  onDirty: () => void;
  onSaved: (event: TaskSaved) => void;
  onRead: (task: BoardTaskDetail | null, outcome: 'saved' | 'read' | 'locked') => void;
  children: ReactNode;
}) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const [base, setBase] = useState(initial);
  const [draft, setDraft] = useState(() => taskDraft(initial));
  const [labelInput, setLabelInput] = useState('');
  const [actor, setActor] = useState<{ id: string; name: string }>();
  const [phase, setPhase] = useState<EditPhase>('editing');
  const [error, setError] = useState('');
  const [conflicts, setConflicts] = useState<EditField[]>([]);
  const scope = useRef<AbortController>(null);
  const running = useRef(false);
  const baseDraft = taskDraft(base);
  const label = labelInput.trim();
  const completedDraft =
    label && !draft.labels.includes(label) ? { ...draft, labels: [...draft.labels, label] } : draft;
  const changes = taskChanges(baseDraft, completedDraft);
  const dirty = Object.keys(changes).length > 0;
  const busy = phase === 'saving' || phase.startsWith('reading-');
  const saved = phase === 'saved' || phase === 'reading-saved';
  const locked = busy || saved || phase === 'denied' || phase === 'denied-unverified';
  const titleError =
    changes.title !== undefined
      ? !draft.title.trim()
        ? tr('boards.titleRequired')
        : Array.from(draft.title).length > 255
          ? tr('boards.titleTooLong')
          : undefined
      : undefined;
  const descriptionError =
    changes.description !== undefined && Array.from(draft.description).length > 5000
      ? tr('boards.descriptionTooLong')
      : undefined;

  useLayoutEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => {
      controller.abort();
      scope.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    exitState.current = busy ? 'busy' : dirty && !saved ? 'dirty' : 'clean';
    return () => {
      exitState.current = 'clean';
    };
  }, [busy, dirty, saved, exitState]);
  useLayoutEffect(() => {
    if (!busy && (!dirty || saved)) return;
    // 刷新、关闭和跨文档返回只能依赖浏览器的离页提示。
    function confirmUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', confirmUnload);
    return () => window.removeEventListener('beforeunload', confirmUnload);
  }, [busy, dirty, saved]);
  useLayoutEffect(() => {
    if (dirty) onDirty();
  }, [dirty, onDirty]);

  function set<K extends EditField>(key: K, value: TaskDraft[K]) {
    setDraft((previous) => ({ ...previous, [key]: value }));
  }

  /** Pin each action to its initiating credentials, including between PATCH and GET. */
  function requestScope(signal: AbortSignal) {
    let token = getAccessToken();
    const current = () => {
      if (signal.aborted) throw new HttpError('aborted', tr('common.canceled'));
      if (getAccessToken() !== token) throw new HttpError('aborted', tr('boards.sessionChanged'));
      return token;
    };
    return <T,>(request: (value: string) => Promise<T>) =>
      withAuthRetry(
        {
          getAccessToken: current,
          refreshAccessToken: async () => {
            current();
            token = await refreshAccessToken(signal);
            return current();
          },
        },
        request,
        signal,
      );
  }

  async function readLatest(mode: ReadMode, continuation?: ReturnType<typeof requestScope>) {
    const signal = scope.current?.signal;
    if (!signal || running.current) return;
    running.current = true;
    setPhase(`reading-${mode}`);
    setError('');
    try {
      const run = continuation ?? requestScope(signal);
      const task = await run((token) => readBoardTask(token, { boardId, taskId: base.id }, signal));
      if (signal.aborted) return;
      if (!task || mode === 'saved') {
        onRead(task, mode === 'saved' ? 'saved' : 'read');
        return;
      }
      if (mode === 'denied') {
        onRead({ ...task, canEdit: false }, 'locked');
        setPhase('denied');
        setError(tr('boards.editPermissionLost'));
        return;
      }
      const latest = taskDraft(task);
      const next = rebaseTaskDraft(baseDraft, completedDraft, latest);
      const keepDraft = !task.canEdit && Object.keys(taskChanges(latest, next.draft)).length > 0;
      onRead(task, keepDraft ? 'locked' : 'read');
      setBase(task);
      setDraft(next.draft);
      setLabelInput('');
      setConflicts(next.conflicts);
      setPhase(task.canEdit ? 'editing' : 'denied');
      if (!task.canEdit) setError(tr('boards.editPermissionLost'));
    } catch {
      if (signal.aborted) return;
      setPhase(mode === 'denied' ? 'denied-unverified' : mode);
      setError(
        mode === 'saved'
          ? tr('boards.saveResultUnavailable')
          : mode === 'denied'
            ? tr('boards.latestTaskLocked')
            : tr('boards.latestTaskUnavailable'),
      );
    } finally {
      running.current = false;
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const signal = scope.current?.signal;
    if (
      !signal ||
      running.current ||
      !dirty ||
      phase !== 'editing' ||
      titleError ||
      descriptionError
    )
      return;
    running.current = true;
    const run = requestScope(signal);
    const taskScope = { boardId, taskId: base.id };
    setPhase('saving');
    setError('');
    try {
      const receipt = await run((token) =>
        updateBoardTask(token, taskScope, changes, base.updatedAt, signal),
      );
      if (signal.aborted) return;
      onSaved({ before: { listId: base.listId, status: base.status }, after: receipt });
    } catch (failure) {
      if (signal.aborted) return;
      const status = failure instanceof HttpError ? failure.status : undefined;
      if (status === 403 || status === 404) {
        onRead({ ...base, canEdit: false }, 'locked');
        running.current = false;
        await readLatest('denied', run);
      } else if (status === 400 || status === 422) {
        setPhase('editing');
        setError(failure instanceof HttpError ? failure.message : tr('boards.checkTaskFields'));
      } else {
        setPhase('rebase');
        setError(status === 409 ? tr('boards.taskConflict') : tr('boards.saveNotConfirmed'));
      }
      return;
    } finally {
      running.current = false;
    }

    await readLatest('saved', run);
  }

  const currentAssignee =
    draft.assigneeId === base.assigneeId
      ? assigneeName(base)
      : draft.assigneeId && actor?.id === draft.assigneeId
        ? actor.name
        : draft.assigneeId;
  const milestoneLabel = (id: string | null) =>
    milestones.find((item) => item.id === id)?.name ??
    (base.milestoneId === id ? base.milestoneName : null) ??
    id;
  function valueText(record: TaskDraft, field: EditField) {
    if (field === 'assigneeId')
      return (record === baseDraft ? assigneeName(base) : currentAssignee) ?? emptyValue();
    if (field === 'milestoneId') return milestoneLabel(record.milestoneId) ?? emptyValue();
    if (field === 'status') return taskStatusLabel(record.status);
    if (field === 'priority') return record.priority.toUpperCase();
    if (field === 'labels') return JSON.stringify(record.labels);
    return record[field] || emptyValue();
  }

  return (
    <form
      className="min-w-0 space-y-5"
      aria-label={tr('boards.editTask')}
      onSubmit={(event) => void save(event)}
    >
      {error && (
        <p role="alert" className="text-body-small text-rose">
          {error}
        </p>
      )}
      {saved &&
        (error ? (
          <Button onClick={() => void readLatest('saved')}>{tr('boards.reloadTask')}</Button>
        ) : (
          <Loading label={tr('boards.savedLoadingDetails')} />
        ))}
      {(phase === 'rebase' ||
        phase === 'reading-rebase' ||
        phase === 'denied-unverified' ||
        phase === 'reading-denied') && (
        <Button
          onClick={() => void readLatest(phase === 'denied-unverified' ? 'denied' : 'rebase')}
          loading={busy}
        >
          {tr('boards.loadLatestTask')}
        </Button>
      )}
      {conflicts.length > 0 && (
        <section
          aria-label={tr('boards.concurrentChanges')}
          className="space-y-2 border-l border-amber pl-3 text-body-small"
        >
          <p>{tr('boards.checkConflictingFields')}</p>
          {conflicts.map((field) => (
            <dl key={field} className="min-w-0 space-y-1">
              <dt className="font-medium">{EDIT_FIELDS[field]}</dt>
              <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                {tr('boards.latestServerValue', { value: valueText(baseDraft, field) })}
              </dd>
              <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                {tr('boards.draftValue', { value: valueText(completedDraft, field) })}
              </dd>
            </dl>
          ))}
        </section>
      )}
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <Field label={tr('boards.description')} error={descriptionError}>
          <Textarea
            value={draft.description}
            readOnly={locked}
            className="composite-control min-h-36"
            onChange={(event) => set('description', event.target.value)}
          />
        </Field>
        <Field label={tr('boards.taskTitle')} error={titleError}>
          <Input
            readOnly={locked}
            value={draft.title}
            onChange={(event) => set('title', event.target.value)}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label={tr('boards.taskStatus')}>
            <Select
              disabled={locked}
              value={draft.status}
              onChange={(event) => set('status', event.target.value)}
            >
              {!Object.values(TaskStatus).some((value) => value === draft.status) && (
                <option value={draft.status}>{draft.status}</option>
              )}
              {Object.values(TaskStatus).map((value) => (
                <option key={value} value={value}>
                  {TASK_STATUS_LABELS[value]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={tr('boards.priority')}>
            <Select
              disabled={locked}
              value={draft.priority}
              onChange={(event) => set('priority', event.target.value)}
            >
              {!Object.values(Priority).some((value) => value === draft.priority) && (
                <option value={draft.priority}>{draft.priority}</option>
              )}
              {Object.values(Priority).map((value) => (
                <option key={value} value={value}>
                  {value.toUpperCase()}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <BoardTaskAssignee
          name={currentAssignee}
          disabled={locked}
          onChange={(candidate) => {
            if (candidate) setActor(candidate);
            set('assigneeId', candidate?.id ?? null);
          }}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={tr('boards.milestone')}>
            <Select
              disabled={locked}
              value={draft.milestoneId ?? ''}
              onChange={(event) => set('milestoneId', event.target.value || null)}
            >
              <option value="">{tr('common.unset')}</option>
              {draft.milestoneId &&
                !milestones.some((milestone) => milestone.id === draft.milestoneId) && (
                  <option value={draft.milestoneId} disabled>
                    {milestoneLabel(draft.milestoneId)}
                  </option>
                )}
              {milestones.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={tr('boards.dueUtc')}>
            <Input
              type="datetime-local"
              readOnly={locked}
              min="0001-01-01T00:00"
              max="9999-12-31T23:59"
              value={dateInputValue(draft.dueDate)}
              onChange={(event) => {
                if (event.target.validity.badInput) return;
                set('dueDate', dateInputChange(event.target.value, base.dueDate));
              }}
              wrapperClassName="min-w-0 gap-1 pr-0"
              trailing={
                !locked &&
                draft.dueDate && (
                  <IconButton
                    name="close"
                    aria-label={tr('boards.clearDueDate')}
                    className="composite-control border-0 sm:size-10"
                    onClick={() => set('dueDate', null)}
                  />
                )
              }
            />
          </Field>
        </div>
        <LabelEditor
          readOnly={locked}
          labels={draft.labels}
          input={labelInput}
          onInput={setLabelInput}
          onChange={(labels) => set('labels', labels)}
        />
      </fieldset>
      {children}
      <footer className="sticky -bottom-6 z-10 -mx-6 flex justify-end gap-2 border-t border-line bg-paper px-6 py-3">
        <Button variant="ghost" onClick={onCancel} disabled={busy || saved}>
          {tr('common.cancel')}
        </Button>
        <Button
          type="submit"
          variant="primary"
          loading={phase === 'saving'}
          loadingLabel={tr('common.saving')}
          disabled={!dirty || phase !== 'editing' || !!titleError || !!descriptionError}
        >
          {tr('common.save')}
        </Button>
      </footer>
    </form>
  );
}
