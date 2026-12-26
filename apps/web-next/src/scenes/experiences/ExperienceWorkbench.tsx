'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 经验录入与并发编辑
 * [功能概念] 经验创建、乐观锁编辑与冲突后的知情覆盖。
 * [代码职责] 维护草稿、创建幂等键、写请求在途保护和最新服务端快照。
 * [权威文档] DocSpace `Agent Chamber` → `docs/frontend/frontend-architecture.md`
 *   → `Web Next Experiences：目录、详情与治理`。
 * [关键不变量] 在途写请求不可经关闭卸载；409 后必须重读全字段并显式确认才可再写。
 * [关联代码] `src/lib/experience-api.ts`、`tests/experience-form.test.tsx`。
 * [修改检查]
 *   □ 已读权威文档并核对权限、幂等与字段合同
 *   □ 已核对关联代码与真实并发路径
 *   □ 行为、合同、不变量或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复已完成根因、影响面、风险匹配测试与验证
 * =============================================================================
 */
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  EXPERIENCE_CONTENT_MAX_LENGTH,
  EXPERIENCE_ENV_KEYS,
  EXPERIENCE_INTENTS,
  EXPERIENCE_SUMMARY_MAX_LENGTH,
  EXPERIENCE_TITLE_MAX_LENGTH,
  type ExperienceDetail,
  type ExperienceEnvKey,
  type RecordExperienceResponse,
} from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { createExperience, readExperience, updateExperience } from '../../lib/experience-api';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError } from '../../lib/http';
import {
  EXPERIENCE_ELEMENT_MAX_LENGTH,
  EXPERIENCE_ENV_VALUE_MAX_LENGTH,
  EXPERIENCE_SOURCE_PROJECT_MAX_LENGTH,
} from '../../lib/experience-routes';
import {
  Button,
  Drawer,
  Field,
  IconButton,
  Input,
  Modal,
  Select,
  Tag,
  Textarea,
  useToast,
} from '../../ui';
import { ExperienceJudgment } from './ExperienceJudgment';
import { EXPERIENCE_INTENT_LABELS, EXPERIENCE_QUALITY_LABELS } from './experience-display';
import {
  createExperiencePayload,
  editExperiencePayload,
  emptyExperienceDraft,
  experienceDraftFrom,
  experiencePayloadSignature,
  newExperienceRequestId,
  changedExperienceExpiryIsPast,
  validateExperienceChip,
  type ExperienceDraft,
} from './experience-form';

export interface ExperienceWorkbenchProps {
  open: boolean;
  onClose: () => void;
  entry?: ExperienceDetail;
  onSaved: () => void;
}

function ChipEditor({
  label,
  values,
  onChange,
  disabled,
  draft,
  onDraft,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  disabled: boolean;
  draft: string;
  onDraft: (value: string) => void;
}) {
  const tr = useUiText();
  const [error, setError] = useState('');
  function add() {
    const reason = validateExperienceChip(draft, values);
    if (reason) {
      setError(
        reason === 'empty'
          ? tr('experiences.termRequired')
          : reason === 'comma'
            ? tr('experiences.noComma')
            : reason === 'too_long'
              ? tr('experiences.termLength', { value: EXPERIENCE_ELEMENT_MAX_LENGTH })
              : tr('experiences.maxTerms'),
      );
      return;
    }
    const value = draft.trim().toLowerCase();
    if (!values.includes(value)) onChange([...values, value]);
    onDraft('');
    setError('');
  }
  return (
    <div className="space-y-2">
      <Field label={label} hint={tr('experiences.termEntryHint')} error={error || undefined}>
        <Input
          value={draft}
          disabled={disabled}
          maxLength={EXPERIENCE_ELEMENT_MAX_LENGTH + 1}
          onChange={(event) => onDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            add();
          }}
          trailing={
            <IconButton
              name="plus"
              aria-label={tr('experiences.addTerm', { value: label })}
              disabled={disabled}
              className="border-0"
              onClick={add}
            />
          }
        />
      </Field>
      {values.length > 0 && (
        <ul
          className="flex flex-wrap gap-2"
          aria-label={tr('experiences.enteredTerms', { value: label })}
        >
          {values.map((value) => (
            <li key={value}>
              <Tag className="max-w-full whitespace-normal break-all">
                {value}
                <button
                  type="button"
                  className="ml-2 min-h-6 min-w-6 disabled:opacity-45"
                  disabled={disabled}
                  aria-label={tr('experiences.removeTerm', { value: label, value2: value })}
                  onClick={() => onChange(values.filter((item) => item !== value))}
                >
                  ×
                </button>
              </Tag>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SnapshotList({ values }: { values: string[] }) {
  return values.length ? <span className="break-all">{values.join(' · ')}</span> : <>—</>;
}

/** Conflict reread must expose every writable field, not just title/summary/content. */
function ExperienceSnapshot({
  latest,
  draft,
}: {
  latest: ExperienceDetail;
  draft: ExperienceDraft;
}) {
  const tr = useUiText();
  const sameList = (server: string[], local: string[]) =>
    server
      .map((value) => value.trim().toLowerCase())
      .sort()
      .join('\u0000') ===
    local
      .map((value) => value.trim().toLowerCase())
      .sort()
      .join('\u0000');
  const rows: { field: string; label: string; changed: boolean; value: ReactNode }[] = [
    {
      field: 'title',
      label: tr('common.title'),
      changed: latest.title !== draft.title.trim(),
      value: latest.title,
    },
    {
      field: 'summary',
      label: tr('experiences.summary'),
      changed: latest.summary !== draft.summary.trim(),
      value: latest.summary,
    },
    {
      field: 'content',
      label: tr('common.markdownBody'),
      changed: latest.content !== draft.content,
      value: (
        <pre className="whitespace-pre-wrap break-words font-mono text-code text-ink2">
          {latest.content}
        </pre>
      ),
    },
    {
      field: 'intent',
      label: tr('experiences.intent'),
      changed: latest.intent !== draft.intent,
      value: EXPERIENCE_INTENT_LABELS[latest.intent],
    },
    {
      field: 'signals',
      label: tr('experiences.signals'),
      changed: !sameList(latest.signals, draft.signals),
      value: <SnapshotList values={latest.signals} />,
    },
    {
      field: 'domains',
      label: tr('experiences.domain'),
      changed: !sameList(latest.domains, draft.domains),
      value: <SnapshotList values={latest.domains} />,
    },
    ...EXPERIENCE_ENV_KEYS.map((key) => ({
      field: `env.${key}`,
      label: `env.${key}`,
      changed:
        (draft.env[key] ?? '').trim().toLowerCase() !==
        (latest.env[key] ?? '').trim().toLowerCase(),
      value: latest.env[key] ?? '—',
    })),
    {
      field: 'sourceProject',
      label: tr('experiences.sourceProject'),
      changed: draft.sourceProject.trim() !== (latest.sourceProject ?? ''),
      value: latest.sourceProject ?? '—',
    },
    {
      field: 'expiresAt',
      label: tr('experiences.expiresAt'),
      changed: draft.expiresAt !== (latest.expiresAt ? String(latest.expiresAt).slice(0, 10) : ''),
      value: latest.expiresAt ? String(latest.expiresAt) : tr('experiences.neverExpires'),
    },
  ];
  return (
    <dl
      className="grid gap-x-4 gap-y-2 border-t border-line pt-3 text-body-small sm:grid-cols-2"
      data-testid="experience-latest-snapshot"
    >
      {rows.map((row) => (
        <div
          key={row.field}
          data-field={row.field}
          data-testid={`experience-latest-${row.field}`}
          className="min-w-0"
        >
          <dt className="label">{row.label}</dt>
          <dd className="break-words text-ink2">
            {row.value}
            {row.changed && (
              <span className="ml-2 text-caption text-amber">
                {tr('experiences.differsFromDraft')}
              </span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function CreateResult({
  result,
  onClose,
}: {
  result: RecordExperienceResponse;
  onClose: () => void;
}) {
  const tr = useUiText();
  return (
    <div className="space-y-4" data-testid="experience-form-result">
      <p role="status" className="text-body text-teal-d">
        {tr('experiences.savedWithNotices')}
      </p>
      <Link
        className="inline-flex text-body-small text-teal-d underline"
        href={`/experiences/${result.id}`}
      >
        {tr('experiences.openNewEntry')}
      </Link>
      {result.warnings && result.warnings.length > 0 && (
        <section className="border border-amber/60 bg-amber/10 p-3">
          <h3 className="label text-amber">{tr('experiences.serverWarnings')}</h3>
          <ul className="mt-2 list-disc pl-5 text-body-small text-ink2">
            {result.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </section>
      )}
      {result.possibleDuplicates && result.possibleDuplicates.length > 0 && (
        <section>
          <h3 className="label">{tr('experiences.possibleDuplicates')}</h3>
          <ul className="mt-2 space-y-2">
            {result.possibleDuplicates.map((duplicate) => (
              <li key={duplicate.id}>
                <Link href={`/experiences/${duplicate.id}`} className="text-teal-d underline">
                  {duplicate.title}
                </Link>
                <span className="ml-2 text-caption text-mute-strong">
                  {EXPERIENCE_QUALITY_LABELS[duplicate.quality]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {result.judgment && (
        <ExperienceJudgment
          judgment={result.judgment}
          title={tr('experiences.creationAssessment')}
        />
      )}
      <Button onClick={onClose}>{tr('common.finish')}</Button>
    </div>
  );
}

function WorkbenchBody({
  entry,
  onClose,
  onSaved,
  closeControl,
}: Omit<ExperienceWorkbenchProps, 'open'> & { closeControl: RefObject<(() => void) | null> }) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [draft, setDraft] = useState<ExperienceDraft>(() =>
    entry ? experienceDraftFrom(entry) : emptyExperienceDraft(),
  );
  const [signalDraft, setSignalDraft] = useState('');
  const [domainDraft, setDomainDraft] = useState('');
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(() =>
    entry ? String(entry.updatedAt) : '',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<ExperienceDetail | null>(null);
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [result, setResult] = useState<RecordExperienceResponse | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const scope = useRef<AbortController | null>(null);
  const idempotency = useRef({ signature: '', key: '' });
  const initial = useRef(draft);
  const dirty =
    Boolean(signalDraft.trim() || domainDraft.trim()) ||
    experiencePayloadSignature(createExperiencePayload(draft)) !==
      experiencePayloadSignature(createExperiencePayload(initial.current));

  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => {
      controller.abort();
      scope.current = null;
    };
  }, []);

  function set<K extends keyof ExperienceDraft>(key: K, value: ExperienceDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }
  function setEnv(key: ExperienceEnvKey, value: string) {
    setDraft((current) => ({ ...current, env: { ...current.env, [key]: value } }));
  }
  function requestClose() {
    // The create request may already have reached the server. Closing now would abort the read,
    // unmount the idempotency key and make a retry create a duplicate.
    if (busy) return;
    if (dirty && !result) setConfirmClose(true);
    else onClose();
  }
  useLayoutEffect(() => {
    closeControl.current = requestClose;
  });
  function discardAndClose() {
    if (busy) return;
    scope.current?.abort();
    setConfirmClose(false);
    onClose();
  }
  function requestScope() {
    const controller = scope.current;
    if (!controller || controller.signal.aborted)
      throw new HttpError('aborted', tr('common.canceled'));
    return {
      controller,
      run: <T,>(call: (token: string) => Promise<T>) =>
        withAuthRetry({ getAccessToken, refreshAccessToken }, call, controller.signal),
    };
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const payload = createExperiencePayload(draft);
    if (!payload.title || !payload.summary || !payload.content.trim() || !payload.signals.length) {
      setError(tr('experiences.requiredFields'));
      return;
    }
    if (entry && changedExperienceExpiryIsPast(draft, entry)) {
      setError(tr('experiences.invalidExpiry'));
      return;
    }
    if (conflict && !latest) {
      setError(tr('experiences.reloadBeforeSave'));
      return;
    }
    if (conflict && !overwriteConfirmed) {
      setError(tr('experiences.reviewBeforeOverwrite'));
      return;
    }
    const { controller, run } = requestScope();
    setBusy(true);
    setError('');
    try {
      if (entry) {
        await run((token) =>
          updateExperience(
            entry.id,
            editExperiencePayload(draft, expectedUpdatedAt, entry),
            token,
            controller.signal,
          ),
        );
        if (controller.signal.aborted) return;
        onSaved();
        toast(tr('experiences.savedRefreshing'), 'success');
        onClose();
      } else {
        const signature = experiencePayloadSignature(payload);
        if (idempotency.current.signature !== signature)
          idempotency.current = { signature, key: newExperienceRequestId() };
        const created = await run((token) =>
          createExperience(
            { ...payload, clientRequestId: idempotency.current.key },
            token,
            controller.signal,
          ),
        );
        if (controller.signal.aborted) return;
        onSaved();
        // Always retain a persisted receipt, including the no-warning path.
        setResult(created);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (entry && failure instanceof HttpError && failure.status === 409) {
        setConflict(true);
        setLatest(null);
        setOverwriteConfirmed(false);
        setError(tr('experiences.concurrentEdit'));
      } else
        setError(failure instanceof HttpError ? failure.message : tr('experiences.saveFailed'));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function rereadLatest() {
    if (!entry || busy) return;
    const { controller, run } = requestScope();
    setBusy(true);
    setError('');
    setLatest(null);
    setOverwriteConfirmed(false);
    try {
      const value = await run((token) => readExperience(entry.id, token, controller.signal));
      if (controller.signal.aborted) return;
      setLatest(value);
      setExpectedUpdatedAt(String(value.updatedAt));
      setConflict(true);
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(
          failure instanceof HttpError
            ? tr('experiences.reloadError', { value: failure.message })
            : tr('experiences.reloadFailed'),
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (result) return <CreateResult result={result} onClose={onClose} />;
  return (
    <>
      <form
        aria-label={entry ? tr('experiences.editExperience') : tr('experiences.addExperience')}
        onSubmit={submit}
        className="space-y-5"
      >
        <p className="border border-amber/60 bg-amber/10 p-3 text-body-small text-amber">
          {tr('experiences.visibilityWarning')}
        </p>
        {entry?.quality === 'verified' && (
          <p className="text-body-small text-ink2">{tr('experiences.qualityResetHint')}</p>
        )}
        {entry?.quality === 'suspect' && (
          <p className="text-body-small text-ink2">{tr('experiences.suspectPreserved')}</p>
        )}
        {entry?.expired && (
          <p className="text-body-small text-amber" data-testid="experience-expired-edit-hint">
            {tr('experiences.expiryHint')}
          </p>
        )}
        <fieldset disabled={busy} className="space-y-5 disabled:opacity-70">
          <Field label={tr('experiences.titleHint')}>
            <Input
              required
              value={draft.title}
              maxLength={EXPERIENCE_TITLE_MAX_LENGTH}
              onChange={(event) => set('title', event.target.value)}
            />
          </Field>
          <Field label={tr('experiences.summaryRequired')} hint={tr('experiences.summaryHint')}>
            <Textarea
              required
              rows={3}
              value={draft.summary}
              maxLength={EXPERIENCE_SUMMARY_MAX_LENGTH}
              onChange={(event) => set('summary', event.target.value)}
            />
          </Field>
          <Field label={tr('experiences.intent')}>
            <Select
              value={draft.intent}
              onChange={(event) => set('intent', event.target.value as ExperienceDraft['intent'])}
            >
              {EXPERIENCE_INTENTS.map((intent) => (
                <option key={intent} value={intent}>
                  {EXPERIENCE_INTENT_LABELS[intent]}
                </option>
              ))}
            </Select>
          </Field>
          <ChipEditor
            label={tr('experiences.signals')}
            values={draft.signals}
            disabled={busy}
            draft={signalDraft}
            onDraft={setSignalDraft}
            onChange={(signals) => set('signals', signals)}
          />
          <ChipEditor
            label={tr('experiences.domain')}
            values={draft.domains}
            disabled={busy}
            draft={domainDraft}
            onDraft={setDomainDraft}
            onChange={(domains) => set('domains', domains)}
          />
          <Field label={tr('common.markdownBody')} hint={tr('experiences.contentHint')}>
            <Textarea
              required
              rows={14}
              value={draft.content}
              maxLength={EXPERIENCE_CONTENT_MAX_LENGTH}
              onChange={(event) => set('content', event.target.value)}
            />
          </Field>
          <fieldset className="space-y-3">
            <legend className="label">{tr('experiences.environment')}</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              {EXPERIENCE_ENV_KEYS.map((key) => (
                <Field key={key} label={key}>
                  <Input
                    value={draft.env[key]}
                    maxLength={EXPERIENCE_ENV_VALUE_MAX_LENGTH}
                    onChange={(event) => setEnv(key, event.target.value)}
                  />
                </Field>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={tr('experiences.sourceProject')}>
              <Input
                value={draft.sourceProject}
                maxLength={EXPERIENCE_SOURCE_PROJECT_MAX_LENGTH}
                onChange={(event) => set('sourceProject', event.target.value)}
              />
            </Field>
            <Field label={tr('experiences.expiryDate')} hint={tr('experiences.expiryDateHint')}>
              <Input
                type="date"
                value={draft.expiresAt}
                onChange={(event) => set('expiresAt', event.target.value)}
              />
            </Field>
          </div>
        </fieldset>
        {latest && (
          <section
            className="space-y-3 border border-teal/60 bg-teal/10 p-3"
            aria-label={tr('experiences.latestVersion')}
          >
            <p role="status" className="text-body-small text-ink2">
              {tr('experiences.latestVersionHint', { value: String(latest.updatedAt) })}
            </p>
            <Link
              href={`/experiences/${latest.id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex text-body-small text-teal-d underline"
            >
              {tr('experiences.openLatestTab')}
            </Link>
            <div className="max-h-64 space-y-3 overflow-y-auto border border-line bg-input p-3">
              <ExperienceSnapshot latest={latest} draft={draft} />
            </div>
            <Button
              size="sm"
              onClick={() => {
                setOverwriteConfirmed(true);
                setError('');
              }}
              disabled={overwriteConfirmed}
            >
              {overwriteConfirmed
                ? tr('experiences.overwriteConfirmed')
                : tr('experiences.confirmOverwrite')}
            </Button>
          </section>
        )}
        {error && (
          <div role="alert" className="border border-rose/60 p-3 text-body-small text-rose">
            {error}
            {conflict && (
              <Button className="ml-3" size="sm" loading={busy} onClick={() => void rereadLatest()}>
                {tr('experiences.reloadLatest')}
              </Button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-line pt-4">
          {busy && (
            <p
              role="status"
              data-testid="experience-close-wait"
              className="mr-auto text-body-small text-ink2"
            >
              {tr('experiences.awaitingReceipt')}
            </p>
          )}
          <Button onClick={requestClose}>{tr('common.cancel')}</Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            loadingLabel={entry ? tr('common.saving') : tr('experiences.submitting')}
          >
            {entry ? tr('experiences.saveEdits') : tr('experiences.addExperience')}
          </Button>
        </div>
      </form>
      <Modal
        open={confirmClose}
        onClose={() => setConfirmClose(false)}
        title={tr('common.discardDraft')}
      >
        <p className="text-body-small text-ink2">{tr('experiences.discardDraftWarning')}</p>
        <div className="mt-5 flex justify-end gap-3">
          <Button onClick={() => setConfirmClose(false)}>{tr('common.keepEditing')}</Button>
          <Button variant="primary" onClick={discardAndClose}>
            {tr('common.discardAndClose')}
          </Button>
        </div>
      </Modal>
    </>
  );
}

export function ExperienceWorkbench({ open, entry, onClose, onSaved }: ExperienceWorkbenchProps) {
  const tr = useUiText();
  const closeControl = useRef<(() => void) | null>(null);
  return (
    <Drawer
      open={open}
      onClose={() => (closeControl.current ?? onClose)()}
      title={entry ? tr('experiences.editExperience') : tr('experiences.addExperience')}
      className="max-w-2xl"
    >
      {open && (
        <WorkbenchBody
          key={entry?.id ?? 'create'}
          entry={entry}
          onClose={onClose}
          onSaved={onSaved}
          closeControl={closeControl}
        />
      )}
    </Drawer>
  );
}
