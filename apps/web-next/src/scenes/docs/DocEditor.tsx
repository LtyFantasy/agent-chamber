'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | Web Next 文档编辑器
 * [功能概念] native Markdown 编辑/新建、不可变保存快照、路径预检、图片与根路径内链。
 * [代码职责] 持有草稿、操作代次和幂等键；只经 docs-api/httpRequest 写，冲突不覆盖草稿。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs。
 * [关键不变量] 编辑只用 full=true；保存绑定点击时快照；busy 冻结草稿；卸载后迟到操作零副作用；
 *              concurrentWinner 不冒充成功；create unchanged 打开真实 ID；dirty/busy 由工作区守卫。
 * [关联代码] DocSpaceScene.tsx — 权限、history sentinel 和写后 revision；
 *            tests/docspace-editor.test.tsx、docspace-markdown.test.tsx — 行为门禁。
 * [修改检查]
 *   □ 已读权威文档并确认设计意图  □ 已核对关键不变量与影响面
 *   □ 合同或归属变化时同步文档侧 Hook  □ 缺陷修复前核对根因与回归证据
 * =============================================================================
 */

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type RefObject,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  DOC_TYPE_DIAGRAM,
  ErrorCode,
  type DocDetail,
  type DocSpaceDetail,
  type DocSummary,
  type UpsertDocResult,
} from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  findSpaceDocumentByPath,
  listSpaceDocuments,
  readFullDocContent,
  readSpaceDocument,
  saveSpaceDocument,
  uploadDocImage,
  type SaveDocInput,
} from '../../lib/docs-api';
import { docSpaceHref, type DocBrowseQuery } from '../../lib/docs-routes';
import { HttpError } from '../../lib/http';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Button,
  ErrorState,
  Field,
  Input,
  Modal,
  Skeleton,
  Tabs,
  Textarea,
  useToast,
} from '../../ui';
import { DocMarkdown } from './DocMarkdown';

export type EditorExitState = 'clean' | 'dirty' | 'busy';
export type DocNavigationGuard = (proceed: () => void, intent?: 'navigate' | 'cancel') => boolean;
export interface DocSavedOptions {
  /** A newer local edit exists; refresh reads without unmounting that newer draft. */
  preserveDraft?: boolean;
  /** Server confirmed no new version; create still opens the returned real document. */
  unchanged?: boolean;
}

const defaultContent = () => uiText('docs.defaultContent');
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function requestId() {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof HttpError ? error.message : fallback;
}

function escapeAlt(value: string) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/[[\]()]/g, (character) => `\\${character}`)
    .replace(/[\r\n]+/g, ' ');
}

function escapeLinkText(value: string) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/[[\]]/g, (character) => `\\${character}`)
    .replace(/[\r\n]+/g, ' ');
}

interface SaveSnapshot extends SaveDocInput {
  /** Detects even programmatic/new edits that happen while a request is in flight. */
  draftVersion: number;
}

interface SaveOperation {
  id: number;
  controller: AbortController;
}

interface ExistingPath {
  doc: DocSummary;
  appearedDuringSave: boolean;
  /** Null means fail-closed because the preflight match has no optimistic-lock token. */
  snapshot: SaveSnapshot | null;
}

interface RecoveryTarget {
  id: string;
  path: string;
}

interface EditorFormProps {
  space: DocSpaceDetail;
  doc?: DocDetail;
  initialContent: string;
  query: DocBrowseQuery;
  exitState: RefObject<EditorExitState>;
  guard: DocNavigationGuard;
  onSaved: (result: UpsertDocResult, options?: DocSavedOptions) => void;
  onCancel: () => void;
}

function DocLinkPicker({
  space,
  disabled,
  onSelect,
}: {
  space: DocSpaceDetail;
  disabled: boolean;
  onSelect: (doc: DocSummary) => void;
}) {
  const tr = useUiText();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      listSpaceDocuments(
        space,
        {
          q: query || undefined,
          page: 1,
        },
        token,
        signal,
      ),
    [space, query],
  );
  const { state, retry } = useAuthenticatedRead(open ? read : null);

  function submit(event: FormEvent) {
    event.preventDefault();
    setQuery(input.trim());
  }

  return (
    <>
      <Button size="sm" icon="link" disabled={disabled} onClick={() => setOpen(true)}>
        {tr('docs.insertInternalLink')}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={tr('docs.chooseLocalDocument')}>
        <form
          role="search"
          aria-label={tr('docs.searchLinkTarget')}
          className="mb-4 flex min-w-0 gap-2"
          onSubmit={submit}
        >
          <Field aria-label={tr('docs.searchLinkTarget')} className="min-w-0 flex-1">
            <Input
              type="search"
              value={input}
              maxLength={200}
              placeholder={tr('docs.searchTitleOrPath')}
              onChange={(event) => setInput(event.target.value)}
            />
          </Field>
          <Button type="submit" size="sm" className="shrink-0 self-start">
            {tr('common.searchAction')}
          </Button>
        </form>
        {state.status === 'loading' && <Skeleton label={tr('docs.loadingLinkTargets')} lines={3} />}
        {state.status === 'error' && (
          <ErrorState
            title={tr('docs.linkTargetsFailed')}
            description={state.message}
            onRetry={retry}
          />
        )}
        {state.status === 'ready' &&
          (state.data.items.length ? (
            <ul className="space-y-2">
              {state.data.items.map((item) => (
                <li key={item.id}>
                  <Button
                    variant="ghost"
                    className="w-full max-w-full text-left"
                    onClick={() => {
                      onSelect(item);
                      setOpen(false);
                    }}
                  >
                    <span className="block min-w-0 normal-case tracking-normal">
                      <span className="block break-words text-ink">{item.title || item.path}</span>
                      <span className="mono block break-all text-caption">{item.path}</span>
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-body-small text-ink2">{tr('docs.noMatchingDocs')}</p>
          ))}
      </Modal>
    </>
  );
}

/** 只在用户要求对照时拉取全文。读失败或版本变化都不会替换当前草稿。 */
function CurrentDocument({ doc }: { doc: DocSummary }) {
  const tr = useUiText();
  const [open, setOpen] = useState(false);
  const read = useCallback(
    (token: string, signal: AbortSignal) => readFullDocContent(doc.id, token, signal),
    [doc.id],
  );
  const { state, retry } = useAuthenticatedRead(open ? read : null);
  return (
    <div className="mt-3">
      <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? tr('docs.collapseCurrentContent') : tr('common.viewContent')}
      </Button>
      {open &&
        (state.status === 'loading' ? (
          <Skeleton lines={3} label={tr('docs.loadingCurrentContent')} />
        ) : state.status === 'error' ? (
          <ErrorState
            title={tr('docs.currentContentFailed')}
            description={state.message}
            onRetry={retry}
          />
        ) : (
          <div className="mt-2">
            {state.data.contentHash && state.data.contentHash !== doc.contentHash && (
              <p role="alert" className="mb-2 text-body-small text-ink">
                {tr('docs.changedAgain')}
              </p>
            )}
            <pre
              aria-label={tr('docs.currentContent')}
              tabIndex={0}
              className="max-h-[32dvh] overflow-auto whitespace-pre-wrap break-words border border-line p-3 font-mono text-body-small text-ink"
              data-scroll-container
            >
              {state.data.content}
            </pre>
          </div>
        ))}
    </div>
  );
}

function EditorForm({
  space,
  doc: initialDoc,
  initialContent,
  query,
  exitState,
  guard,
  onSaved,
  onCancel,
}: EditorFormProps) {
  const tr = useUiText();
  const router = useRouter();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [doc, setDoc] = useState(initialDoc);
  const [content, setContent] = useState(initialContent);
  const [originalContent, setOriginalContent] = useState(initialContent);
  const [path, setPath] = useState(initialDoc?.path ?? '');
  const [originalPath, setOriginalPath] = useState(initialDoc?.path ?? '');
  const [tab, setTab] = useState('edit');
  const [saving, setSaving] = useState(false);
  const [checkingPath, setCheckingPath] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [pathError, setPathError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<'conflict' | 'winner' | null>(null);
  const [recoveryTarget, setRecoveryTarget] = useState<RecoveryTarget | null>(null);
  const [existing, setExisting] = useState<ExistingPath | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const clientRequestId = useRef<string | null>(null);
  const requestSnapshot = useRef<SaveSnapshot | null>(null);
  const contentRef = useRef(content);
  const draftVersion = useRef(0);
  const mounted = useRef(true);
  const operation = useRef<SaveOperation | null>(null);
  const operationSequence = useRef(0);
  contentRef.current = content;
  const dirty = content !== originalContent || path !== originalPath;
  const busy = saving || checkingPath || uploading || reloading;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current?.controller.abort();
      operation.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    exitState.current = busy ? 'busy' : dirty ? 'dirty' : 'clean';
    return () => {
      exitState.current = 'clean';
    };
  }, [busy, dirty, exitState]);

  function active(ticket: SaveOperation) {
    return (
      mounted.current && operation.current?.id === ticket.id && !ticket.controller.signal.aborted
    );
  }

  function beginOperation() {
    operation.current?.controller.abort();
    const ticket = { id: ++operationSequence.current, controller: new AbortController() };
    operation.current = ticket;
    return ticket;
  }

  function editContent(value: string) {
    draftVersion.current += 1;
    clientRequestId.current = null;
    contentRef.current = value;
    setContent(value);
    setSaveError(null);
    setNotice(null);
    setConflict(null);
  }

  function editPath(value: string) {
    draftVersion.current += 1;
    clientRequestId.current = null;
    setPath(value);
    setRecoveryTarget(null);
    setConflict(null);
    setPathError(null);
    setSaveError(null);
    setNotice(null);
  }

  function insertSnippet(snippet: string) {
    const current = contentRef.current;
    const element = textarea.current;
    const start = element?.selectionStart ?? current.length;
    const end = element?.selectionEnd ?? start;
    const before = current.slice(0, start);
    const after = current.slice(end);
    const glue = after && !after.startsWith('\n') ? '\n' : '';
    editContent(before + snippet + glue + after);
    // Overlay's passive cleanup restores its trigger first; return to the latest mounted textarea afterwards.
    setTimeout(() => {
      const target = textarea.current;
      if (!mounted.current || !target) return;
      target.focus();
      const cursor = start + snippet.length + glue.length;
      target.setSelectionRange(cursor, cursor);
    }, 0);
  }

  function snapshotFor(
    pathValue: string,
    contentValue: string,
    expectedContentHash?: string,
  ): SaveSnapshot {
    const previous = requestSnapshot.current;
    // Idempotency covers the whole server fingerprint. Adding a preflight hash is a new payload,
    // so the lost-create key K must never become K+expectedContentHash on the next attempt.
    const samePayload =
      previous &&
      previous.clientRequestId === clientRequestId.current &&
      previous.path === pathValue &&
      previous.content === contentValue &&
      previous.expectedContentHash === expectedContentHash;
    const id = samePayload && previous ? previous.clientRequestId : requestId();
    clientRequestId.current = id;
    const snapshot = Object.freeze({
      path: pathValue,
      content: contentValue,
      clientRequestId: id,
      writeMode: expectedContentHash ? ('content' as const) : ('create' as const),
      ...(expectedContentHash ? { expectedContentHash } : {}),
      draftVersion: draftVersion.current,
    });
    requestSnapshot.current = snapshot;
    return snapshot;
  }

  async function confirmExisting(
    snapshot: SaveSnapshot,
    ticket: SaveOperation,
    appearedDuringSave = false,
  ) {
    const match = await withAuthRetry(
      { getAccessToken, refreshAccessToken },
      (token) => findSpaceDocumentByPath(space.id, snapshot.path, token, ticket.controller.signal),
      ticket.controller.signal,
    );
    if (!active(ticket)) return true;
    if (!match) return false;
    setRecoveryTarget({ id: match.id, path: match.path });
    setExisting({
      doc: match,
      appearedDuringSave,
      snapshot:
        match.contentHash &&
        match.docType !== DOC_TYPE_DIAGRAM &&
        (match.source ?? 'native') === 'native'
          ? snapshotFor(snapshot.path, snapshot.content, match.contentHash)
          : null,
    });
    return true;
  }

  async function performSave(snapshot: SaveSnapshot, ticket: SaveOperation) {
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    setConflict(null);
    try {
      const result = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) =>
          saveSpaceDocument(
            space.id,
            {
              path: snapshot.path,
              content: snapshot.content,
              writeMode: snapshot.writeMode,
              ...(snapshot.expectedContentHash
                ? { expectedContentHash: snapshot.expectedContentHash }
                : {}),
              clientRequestId: snapshot.clientRequestId,
            },
            token,
            ticket.controller.signal,
          ),
        ticket.controller.signal,
      );
      if (!active(ticket)) return;
      if (result.concurrentWinner) {
        setRecoveryTarget({ id: result.id, path: result.path });
        setConflict('winner');
        toast(tr('docs.otherWriteCompleted'), 'warning');
        return;
      }
      if (result.unchanged) {
        clientRequestId.current = null;
        if (!doc && draftVersion.current === snapshot.draftVersion) {
          onSaved(result, { unchanged: true });
          return;
        }
        if (draftVersion.current === snapshot.draftVersion) {
          setOriginalContent(snapshot.content);
          setPath(snapshot.path);
          setOriginalPath(snapshot.path);
        }
        setNotice(tr('docs.matchesCurrentVersion'));
        toast(tr('docs.unchangedContent'), 'info');
        if (draftVersion.current !== snapshot.draftVersion)
          onSaved(result, { preserveDraft: true, unchanged: true });
        return;
      }
      clientRequestId.current = null;
      if (draftVersion.current !== snapshot.draftVersion) {
        setNotice(tr('docs.newEditsKept'));
        onSaved(result, { preserveDraft: true });
      } else {
        onSaved(result);
      }
    } catch (error) {
      if (!active(ticket)) return;
      const contentConflict =
        error instanceof HttpError &&
        error.status === 409 &&
        error.code === ErrorCode.DOC_CONTENT_CONFLICT;
      if (contentConflict && snapshot.writeMode === 'create') {
        clientRequestId.current = null;
        try {
          if (await confirmExisting(snapshot, ticket, true)) return;
        } catch (readError) {
          if (active(ticket)) setSaveError(errorMessage(readError, tr('docs.pathTakenLoadFailed')));
          return;
        }
      }
      if (contentConflict) setConflict('conflict');
      else setSaveError(errorMessage(error, tr('common.saveFailed')));
      if (error instanceof HttpError && error.status && error.status >= 400 && error.status < 500)
        clientRequestId.current = null;
      toast(
        contentConflict ? tr('docs.editConflict') : errorMessage(error, tr('common.saveFailed')),
        'error',
      );
    } finally {
      if (active(ticket)) setSaving(false);
    }
  }

  async function save() {
    if (busy) return;
    const normalizedPath = path.trim();
    if (!normalizedPath) {
      setPathError(tr('docs.pathRequired'));
      return;
    }
    if (normalizedPath.length > 512) {
      setPathError(tr('docs.pathTooLong'));
      return;
    }
    if (doc && !doc.contentHash) {
      setSaveError(tr('docs.missingVersion'));
      return;
    }
    const ticket = beginOperation();
    const snapshot = snapshotFor(normalizedPath, contentRef.current, doc?.contentHash ?? undefined);
    if (doc) {
      await performSave(snapshot, ticket);
      return;
    }
    setCheckingPath(true);
    setPathError(null);
    try {
      if (!(await confirmExisting(snapshot, ticket))) await performSave(snapshot, ticket);
    } catch (error) {
      if (active(ticket))
        setPathError(
          tr('docs.pathCheckFailed', { value: errorMessage(error, tr('docs.tryAgain')) }),
        );
    } finally {
      if (active(ticket)) setCheckingPath(false);
    }
  }

  async function reloadLatest() {
    if (reloading) return;
    const ticket = beginOperation();
    setReloading(true);
    setSaveError(null);
    try {
      const result = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        async (token) => {
          let target = doc ?? recoveryTarget;
          if (!target) {
            const match = await findSpaceDocumentByPath(
              space.id,
              originalPath || path,
              token,
              ticket.controller.signal,
            );
            if (!match) throw new HttpError('http', tr('docs.missingAfterConflict'), 404);
            target = { id: match.id, path: match.path };
          }
          const [latest, full] = await Promise.all([
            readSpaceDocument(space.id, target.id, token, ticket.controller.signal),
            readFullDocContent(target.id, token, ticket.controller.signal),
          ]);
          return { latest, full };
        },
        ticket.controller.signal,
      );
      if (!active(ticket)) return;
      clientRequestId.current = null;
      draftVersion.current += 1;
      setDoc({
        ...result.latest,
        contentHash: result.full.contentHash ?? result.latest.contentHash,
      });
      setContent(result.full.content);
      contentRef.current = result.full.content;
      setOriginalContent(result.full.content);
      setPath(result.latest.path);
      setOriginalPath(result.latest.path);
      setRecoveryTarget(null);
      setConflict(null);
      setNotice(tr('docs.draftReplaced'));
      toast(tr('docs.latestLoadedForEdit'), 'success');
    } catch (error) {
      if (active(ticket))
        setSaveError(
          tr('docs.reloadFailedDraftKept', { value: errorMessage(error, tr('docs.tryAgain')) }),
        );
    } finally {
      if (active(ticket)) setReloading(false);
    }
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!IMAGE_TYPES.has(file.type)) {
      toast(tr('docs.unsupportedImageType'), 'error');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      toast(tr('docs.imageSizeLimit'), 'error');
      return;
    }
    if (!doc) {
      toast(tr('docs.saveBeforeImage'), 'info');
      return;
    }
    const ticket = beginOperation();
    setUploading(true);
    try {
      const image = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => uploadDocImage(doc.id, file, token, ticket.controller.signal),
        ticket.controller.signal,
      );
      if (!active(ticket)) return;
      insertSnippet(`![${escapeAlt(image.originalName)}](${image.contentUrl})`);
      toast(tr('docs.imageInserted'), 'success');
    } catch (error) {
      if (!active(ticket)) return;
      const quota =
        error instanceof HttpError && error.code === ErrorCode.ATTACHMENT_QUOTA_EXCEEDED;
      toast(
        quota
          ? tr('docs.attachmentQuotaExceeded')
          : errorMessage(error, tr('docs.imageUploadFailed')),
        'error',
      );
    } finally {
      if (active(ticket)) setUploading(false);
    }
  }

  const disabledForTab = tab !== 'edit' || busy;
  return (
    <article
      aria-label={doc ? tr('docs.editNamedDocument', { value: doc.title }) : tr('docs.newDocument')}
      className="panel brackets min-w-0 self-start px-4 py-4 sm:px-8 sm:py-8"
    >
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-line pb-4">
        <div className="min-w-0">
          <h2 className="font-display text-title font-light text-ink">
            {doc ? tr('docs.editDocument') : tr('docs.newDocument')}
          </h2>
          <p role="status" className="mt-1 text-caption text-ink2">
            {busy
              ? tr('docs.draftFrozen')
              : dirty
                ? tr('docs.unsavedChanges')
                : tr('docs.draftUnchanged')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => guard(onCancel, 'cancel')}
          >
            {tr('common.cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            loading={saving || checkingPath}
            loadingLabel={checkingPath ? tr('docs.checkingPath') : tr('common.saving')}
            disabled={uploading || reloading}
            onClick={() => void save()}
          >
            {tr('common.save')}
          </Button>
        </div>
      </header>
      <div className="mb-4 flex flex-wrap gap-2">
        <DocLinkPicker
          space={space}
          disabled={disabledForTab}
          onSelect={(item) =>
            insertSnippet(`[${escapeLinkText(item.title || item.path)}](/${item.path})`)
          }
        />
        <Button
          size="sm"
          icon="paperclip"
          disabled={disabledForTab || !doc}
          loading={uploading}
          loadingLabel={tr('docs.uploadingImage')}
          title={!doc ? tr('docs.saveNewBeforeImage') : undefined}
          onClick={() => fileInput.current?.click()}
        >
          {tr('docs.insertImage')}
        </Button>
        {!doc && (
          <span className="min-h-11 content-center text-caption text-ink2 sm:min-h-8">
            {tr('docs.imageNeedsDocumentId')}
          </span>
        )}
        <input
          ref={fileInput}
          type="file"
          aria-label={tr('docs.chooseUploadImage')}
          disabled={busy}
          accept="image/png,image/jpeg,image/gif,image/webp"
          className="hidden"
          onChange={(event) => void upload(event)}
        />
      </div>
      {!doc && (
        <Field
          label={tr('docs.documentPath')}
          hint={tr('docs.pathHint')}
          error={pathError ?? undefined}
          className="mb-4"
        >
          <Input
            value={path}
            maxLength={512}
            required
            disabled={busy}
            placeholder="guides/getting-started.md"
            onChange={(event) => editPath(event.target.value)}
          />
        </Field>
      )}
      {doc && <p className="mono mb-4 break-all text-caption text-ink2">{doc.path}</p>}
      {conflict && (
        <div
          role="alert"
          className="mb-4 space-y-3 border border-amber bg-amber/10 p-4 text-body-small text-ink"
        >
          <p>
            {conflict === 'conflict' ? tr('docs.updatedElsewhere') : tr('docs.concurrentWriteWon')}
          </p>
          <p className="text-ink2">{tr('docs.reloadWarning')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              loading={reloading}
              loadingLabel={tr('docs.reloading')}
              onClick={() => void reloadLatest()}
            >
              {tr('docs.reloadLatest')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={reloading}
              onClick={() => {
                setConflict(null);
                textarea.current?.focus();
              }}
            >
              {tr('docs.keepEditingDraft')}
            </Button>
          </div>
        </div>
      )}
      {saveError && (
        <div role="alert" className="mb-4 border border-rose p-3 text-body-small text-rose">
          {saveError}
        </div>
      )}
      {notice && (
        <p role="status" className="mb-4 text-body-small text-teal-d">
          {notice}
        </p>
      )}
      <Tabs
        label={tr('docs.editView')}
        value={tab}
        onChange={setTab}
        items={[
          {
            id: 'edit',
            label: tr('common.edit'),
            keepMounted: true,
            content: (
              <Field label={tr('common.markdownBody')}>
                <Textarea
                  ref={textarea}
                  value={content}
                  disabled={busy}
                  onChange={(event) => editContent(event.target.value)}
                  className="min-h-[52dvh] w-full font-mono leading-relaxed"
                  spellCheck={false}
                />
              </Field>
            ),
          },
          {
            id: 'preview',
            label: tr('common.preview'),
            content: (
              <div className="min-w-0 border border-line p-4" data-scroll-container>
                {content.trim() ? (
                  <DocMarkdown content={content} doc={doc} query={query} guard={guard} />
                ) : (
                  <p className="text-body-small text-ink2">{tr('docs.nothingToPreview')}</p>
                )}
              </div>
            ),
          },
        ]}
      />
      <p className="mt-3 text-caption text-ink2">{tr('docs.metadataPreserved')}</p>
      <Modal
        open={existing !== null}
        onClose={() => {
          if (!saving) setExisting(null);
        }}
        title={tr('docs.updateExistingQuestion')}
      >
        {existing?.appearedDuringSave && (
          <p role="alert" className="mb-3 text-body-small text-ink">
            {tr('docs.createdDuringSave')}
          </p>
        )}
        <p className="text-body-small text-ink2">
          {tr('common.path')} <span className="mono break-all text-ink">{existing?.doc.path}</span>{' '}
          {tr('docs.alreadyExists')}
        </p>
        {existing?.snapshot && (
          <>
            <p className="mt-2 break-words text-body-small text-ink">
              {tr('docs.replaceContentWarning', { value: existing.doc.title || existing.doc.path })}
            </p>
            <CurrentDocument key={existing.doc.id} doc={existing.doc} />
          </>
        )}
        {existing && !existing.snapshot && (
          <p role="alert" className="mt-3 text-body-small text-ink">
            {!existing.doc.contentHash
              ? tr('docs.missingContentHash')
              : tr('docs.markdownUpdateUnsupported')}
          </p>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={saving} onClick={() => setExisting(null)}>
            {tr('docs.backToEditor')}
          </Button>
          {existing && !existing.snapshot && (
            <Button
              size="sm"
              onClick={() => {
                const target = docSpaceHref(space.id, query, existing.doc.id);
                setExisting(null);
                guard(() => router.push(target, { scroll: false }));
              }}
            >
              {tr('docs.openExisting')}
            </Button>
          )}
          {existing?.snapshot && (
            <Button
              variant="primary"
              loading={saving}
              loadingLabel={tr('docs.updating')}
              onClick={() => {
                const snapshot = existing.snapshot;
                setExisting(null);
                if (snapshot) void performSave(snapshot, beginOperation());
              }}
            >
              {tr('docs.confirmUpdate')}
            </Button>
          )}
        </div>
      </Modal>
    </article>
  );
}

export type DocEditorProps = Omit<EditorFormProps, 'initialContent'>;

/** Full content is fetched only after an edit session is mounted, never on the ordinary reader path. */
export function DocEditor(props: DocEditorProps) {
  const tr = useUiText();
  const { doc } = props;
  const read = useCallback(
    (token: string, signal: AbortSignal) => readFullDocContent(doc?.id ?? '', token, signal),
    [doc?.id],
  );
  const { state, retry } = useAuthenticatedRead(doc ? read : null);
  if (!doc) return <EditorForm {...props} initialContent={defaultContent()} />;
  if (doc.docType === DOC_TYPE_DIAGRAM || (doc.source ?? 'native') !== 'native') {
    return (
      <ErrorState
        title={tr('docs.workspaceEditUnsupported')}
        description={
          doc.docType === DOC_TYPE_DIAGRAM
            ? tr('docs.diagramManaged')
            : tr('docs.readOnlyMirror', { value: doc.source })
        }
        action={
          <Button onClick={() => props.guard(props.onCancel, 'cancel')}>
            {tr('docs.backToReading')}
          </Button>
        }
      />
    );
  }
  if (state.status === 'loading')
    return (
      <Skeleton className="panel brackets p-7" label={tr('docs.loadingFullContent')} lines={5} />
    );
  if (state.status === 'error')
    return (
      <ErrorState
        title={tr('docs.fullContentFailed')}
        description={state.message}
        onRetry={retry}
        action={
          <Button onClick={() => props.guard(props.onCancel, 'cancel')}>
            {tr('docs.backToReading')}
          </Button>
        }
      />
    );
  return (
    <EditorForm
      key={`${doc.id}:${doc.contentHash ?? ''}`}
      {...props}
      doc={{ ...doc, contentHash: state.data.contentHash ?? doc.contentHash }}
      initialContent={state.data.content}
    />
  );
}
