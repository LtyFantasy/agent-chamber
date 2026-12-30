'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 文档空间的批量上传与持久 ZIP 导入/导出面板。
 * [代码职责] 文件读取与路径推导、分片上传、作业轮询、预览确认、下载；不解释文档内容。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs；
 *           docs/api-definition.md §16（统一 ZIP 作业协议）；plans/docspace-unified-zip.md §3。
 * [关键不变量] ① 分片按 `nextPart × maxPartBytes` 顺序发送，服务端状态是唯一进度源；
 *            ② 确认导入前必须展示服务端 preview；`overwriteSpaceMeta` 只在服务端
 *            `canOverwriteSpaceMeta` 为真时可勾选；③ 轮询只认 status/canConfirm/canRetry，
 *            面板关闭立即停止；④ 批量上传每批 ≤50 篇，回执核对后逐批出队。
 * [关联代码] useDocUpload.ts — 队列、重试与同路径版本核对；
 *            src/lib/docs-admin-api.ts — 端点与回执校验；src/scenes/docs/DocSpaceAdmin.tsx — 入口；
 *            src/components/ResourceActions.tsx — 共用授权动作 hook。
 * [修改检查]
 *   □ 已读 [权威文档]，确认作业状态机未被前端改写
 *   □ 分片上传与确认动作仍以服务端能力位为门
 *   □ 关闭抽屉后不再有轮询或迟到的 setState
 * =============================================================================
 */

import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocSpaceDetail } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  completeTransferUpload,
  confirmTransfer,
  createTransferExport,
  createTransferImport,
  downloadTransferFile,
  listTransferJobs,
  readTransferJob,
  retryTransfer,
  transferFileName,
  uploadTransferPart,
  type TransferJob,
} from '../../lib/docs-admin-api';
import { HttpError } from '../../lib/http';
import {
  Button,
  Drawer,
  EmptyState,
  Field,
  Icon,
  Input,
  Modal,
  Tag,
  Toggle,
  useToast,
  type TagTone,
} from '../../ui';
import { useDocUpload } from './useDocUpload';
import { useAuthorizedAction } from '../../components/ResourceActions';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function requestId(prefix: string): string {
  const unique =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}:${unique}`;
}

/* ── Batch upload ────────────────────────────────────────────── */

interface UploadProps {
  onClose: () => void;
  space: DocSpaceDetail;
  onUploaded: () => void;
}

export function UploadModal({ open, ...props }: UploadProps & { open: boolean }) {
  // 关闭、换空间、失去权限都会销毁会话，迟到回执不能进入下一个空间。
  return open ? <UploadSession key={props.space.id} {...props} /> : null;
}

function UploadSession({ onClose, space, onUploaded }: UploadProps) {
  const tr = useUiText();
  const upload = useDocUpload(space.id, onUploaded);
  const { rows, busy, counts, uncertain, problem, activity, review } = upload;
  const [discard, setDiscard] = useState(false);
  const saved = counts.created + counts.updated + counts.unchanged;
  const unsent = rows.filter((row) => row.state === 'ready').length;
  const conflicts = rows.filter((row) => row.state === 'conflict').length;
  const failed = rows.length - uncertain - unsent - conflicts;
  const sending = activity === 'sending' || activity === 'pausing';

  function close() {
    if (review) upload.resolveReview(false);
    else if (discard) setDiscard(false);
    else if (sending) upload.requestPause();
    else if (busy) return;
    else if (uncertain) setDiscard(true);
    else onClose();
  }

  return (
    <Modal open onClose={close} title={tr('docs.uploadDocuments')} className="max-w-2xl">
      <div className="space-y-4">
        <p className="text-body-small text-ink2">{tr('docs.duplicateUploadHint')}</p>
        <label
          className={`flex flex-col items-center justify-center gap-1 border border-dashed border-line2 px-4 py-4 text-center focus-within:ring-2 focus-within:ring-teal ${busy ? 'cursor-wait' : 'cursor-pointer hover:border-teal'}`}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            if (!busy) void upload.addFiles(Array.from(event.dataTransfer.files));
          }}
        >
          <Icon name="upload" size={20} className="text-teal-d" />
          <span className="text-body-small text-ink">{tr('docs.dropMarkdown')}</span>
          <span className="text-caption text-ink2">{tr('docs.batchLimit')}</span>
          <input
            type="file"
            multiple
            disabled={busy}
            accept=".md,.markdown"
            className="sr-only"
            aria-label={tr('docs.selectMarkdown')}
            onChange={(event) => {
              void upload.addFiles(Array.from(event.target.files ?? []));
              event.target.value = '';
            }}
          />
        </label>
        {upload.notice && (
          <p role="alert" className="text-body-small text-ink">
            {upload.notice}
          </p>
        )}
        {rows.length > 0 && (
          <ul
            aria-label={tr('docs.pendingDocuments')}
            className="max-h-[32dvh] divide-y divide-line overflow-y-auto border border-line"
            data-scroll-container
          >
            {rows.map((row, index) => (
              <li key={row.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <Input
                  aria-label={tr('docs.namedPath', { value: index + 1 })}
                  value={row.input.path}
                  wrapperClassName="min-w-32 flex-1"
                  disabled={busy}
                  readOnly={row.state === 'unknown'}
                  maxLength={512}
                  onChange={(event) => upload.change(row, event.target.value)}
                />
                <span className="mono text-caption text-ink2">{formatBytes(row.size)}</span>
                {row.state === 'conflict' && (
                  <Button size="sm" disabled={busy} onClick={() => void upload.compare(row)}>
                    {tr('docs.compareVersions')}
                  </Button>
                )}
                {row.state === 'unknown' ? (
                  <span className="border border-line px-2 py-1 text-caption text-ink">
                    {tr('docs.awaitingConfirmation')}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => upload.change(row)}
                  >
                    {tr('common.remove')}
                  </Button>
                )}
                {row.message && (
                  <p className="w-full break-words text-caption text-ink">{row.message}</p>
                )}
                {row.input.writeMode === 'content' && row.state === 'ready' && (
                  <span className="w-full text-caption text-teal-d">
                    {tr('docs.contentOnlyConfirmed')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {problem && (
          <p role="alert" className="break-all text-body-small text-ink">
            {problem}
          </p>
        )}
        {(saved > 0 || rows.length > 0) && (
          <div role="status" className="space-y-1 text-body-small text-ink">
            <p>
              {tr('docs.uploadSummary', {
                value: saved,
                value2: counts.created,
                value3: counts.updated,
                value4: counts.unchanged,
              })}
            </p>
            <p className="text-caption text-ink2">
              {!rows.length
                ? tr('docs.uploadComplete')
                : sending
                  ? tr('docs.remainingCount', { value: rows.length })
                  : tr('docs.pendingSummary', {
                      value: unsent,
                      value2: failed,
                      value3: uncertain,
                      value4: conflicts,
                    })}
            </p>
            {activity === 'pausing' && <p>{tr('docs.pauseAfterBatchHint')}</p>}
            {uncertain > 0 && <p>{tr('docs.missingReceipts')}</p>}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
          <Button variant="ghost" onClick={close} disabled={busy && activity !== 'sending'}>
            {sending ? tr('docs.pauseAfterBatch') : tr('common.close')}
          </Button>
          <Button
            icon="upload"
            variant="primary"
            loading={busy}
            loadingLabel={
              activity === 'reading'
                ? tr('docs.reading')
                : activity === 'checking'
                  ? tr('docs.checking')
                  : tr('docs.uploading')
            }
            disabled={rows.length === conflicts || !!problem}
            onClick={() => void upload.submit()}
          >
            {uncertain || failed ? tr('docs.retryRemaining') : tr('docs.startUpload')}
          </Button>
        </div>
      </div>
      <Modal open={discard} onClose={() => setDiscard(false)} title={tr('docs.abandonReview')}>
        <p className="text-body-small text-ink">
          {tr('docs.discardQueueWarning', { value: uncertain })}
        </p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {tr('docs.closeAndClearQueue')}
          </Button>
          <Button variant="primary" onClick={() => setDiscard(false)}>
            {tr('docs.keepQueue')}
          </Button>
        </div>
      </Modal>
      <Modal
        open={!!review}
        onClose={() => upload.resolveReview(false)}
        title={tr('docs.reviewSamePath')}
        className="max-w-3xl"
      >
        {review && (
          <>
            <h3 className="break-words text-body text-ink">{review.title}</h3>
            <p className="break-all font-mono text-caption text-ink2">{review.row.input.path}</p>
            <div className="my-4 grid gap-4 sm:grid-cols-2">
              {[
                [tr('docs.spaceContent'), review.content],
                [tr('docs.localFile'), review.row.input.content],
              ].map(([label, content]) => (
                <div key={label} className="min-w-0">
                  <p className="mb-1 text-caption text-ink2">{label}</p>
                  <pre
                    tabIndex={0}
                    aria-label={label}
                    data-scroll-container
                    className="max-h-[32dvh] overflow-auto whitespace-pre-wrap break-words border border-line p-3 font-mono text-body-small text-ink"
                  >
                    {content}
                  </pre>
                </div>
              ))}
            </div>
            <p className="text-body-small text-ink">{tr('docs.contentUpdateHint')}</p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => upload.resolveReview(false)}>
                {tr('docs.backToQueue')}
              </Button>
              <Button variant="primary" onClick={() => upload.resolveReview(true)}>
                {tr('docs.useVersionContent')}
              </Button>
            </div>
          </>
        )}
      </Modal>
    </Modal>
  );
}

/* ── Transfer ────────────────────────────────────────────────── */

const STATUS_LABEL: Record<string, string> = {
  get uploading() {
    return uiText('docs.uploading');
  },
  get queued() {
    return uiText('docs.queued');
  },
  get running() {
    return uiText('docs.processing');
  },
  get awaiting_confirmation() {
    return uiText('docs.awaitingConfirmation');
  },
  get completed() {
    return uiText('common.done');
  },
  get completed_with_errors() {
    return uiText('docs.partialFailure');
  },
  get failed() {
    return uiText('common.failed');
  },
  get expired() {
    return uiText('common.expiredStatus');
  },
};
const PHASE_LABEL: Record<string, string> = {
  get upload() {
    return uiText('docs.upload');
  },
  get validate() {
    return uiText('docs.validate');
  },
  get snapshot() {
    return uiText('docs.snapshot');
  },
  get attachments() {
    return uiText('docs.attachments');
  },
  get archive() {
    return uiText('docs.pack');
  },
  get categories() {
    return uiText('docs.category');
  },
  get documents() {
    return uiText('common.document');
  },
  get bind_attachments() {
    return uiText('docs.linkAttachments');
  },
  get routes() {
    return uiText('docs.routes');
  },
  get space_meta() {
    return uiText('docs.spaceMetadata');
  },
  get done() {
    return uiText('common.finish');
  },
};

function statusTone(status: string): TagTone {
  if (status === 'completed') return 'teal';
  if (status === 'completed_with_errors' || status === 'failed' || status === 'expired')
    return 'rose';
  if (status === 'awaiting_confirmation') return 'amber';
  return 'line';
}

function JobRow({
  job,
  canWrite,
  busy,
  onDownload,
  onConfirm,
  onRetry,
}: {
  job: TransferJob;
  canWrite: boolean;
  busy: string | null;
  onDownload: (job: TransferJob) => void;
  onConfirm: (job: TransferJob) => void;
  onRetry: (job: TransferJob) => void;
}) {
  const tr = useUiText();
  const total = job.counters.totalItems;
  const done = job.counters.succeededItems + job.counters.failedItems;
  return (
    <li className="space-y-2 border border-line px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className="mono min-w-0 truncate text-caption text-ink2"
          title={job.fileName ?? undefined}
        >
          {job.kind === 'export'
            ? tr('docs.spaceArchive')
            : (job.fileName ?? tr('docs.importFile'))}
          {' · '}
          {new Date(job.createdAt).toLocaleString(uiLocale(), { hour12: false })}
        </span>
        <Tag tone={statusTone(job.status)}>{STATUS_LABEL[job.status] ?? job.status}</Tag>
      </div>
      <p className="text-caption text-mute">
        {tr('docs.transferProgress', {
          value: PHASE_LABEL[job.phase] ?? job.phase,
          value2: done,
          value3: total || '—',
          value4: job.sizeBytes ? ` · ${formatBytes(job.sizeBytes)}` : '',
          value5: job.error ? ` · ${job.error.message}` : '',
        })}
      </p>
      {job.preview && (
        <p className="text-caption text-ink2">
          {tr('docs.importPreview', {
            value: job.preview.newDocuments,
            value2: job.preview.existingDocuments,
            value3: job.preview.categories,
            value4: job.preview.attachments,
            value5: job.preview.partial ? tr('docs.partialArchive') : '',
          })}
        </p>
      )}
      <div className="flex flex-wrap gap-2 pt-1">
        {job.kind === 'export' && job.canDownload && (
          <Button
            size="sm"
            variant="line"
            icon="download"
            loading={busy === `download-${job.id}`}
            onClick={() => onDownload(job)}
          >
            {tr('docs.downloadZip')}
          </Button>
        )}
        {job.kind === 'import' && job.canConfirm && canWrite && (
          <Button
            size="sm"
            variant="primary"
            icon="check"
            loading={busy === `confirm-${job.id}`}
            onClick={() => onConfirm(job)}
          >
            {tr('docs.confirmImport')}
          </Button>
        )}
        {job.canRetry && (
          <Button
            size="sm"
            variant="ghost"
            icon="retry"
            loading={busy === `retry-${job.id}`}
            onClick={() => onRetry(job)}
          >
            {tr('common.retry')}
          </Button>
        )}
      </div>
    </li>
  );
}

export function TransferDrawer({
  open,
  tab,
  onTabChange,
  onClose,
  space,
  canWrite,
  onImported,
}: {
  open: boolean;
  tab: 'export' | 'import';
  onTabChange: (tab: 'export' | 'import') => void;
  onClose: () => void;
  space: DocSpaceDetail;
  canWrite: boolean;
  onImported: () => void;
}) {
  const tr = useUiText();
  const { toast } = useToast();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { busy, run } = useAuthorizedAction();
  const [jobs, setJobs] = useState<TransferJob[]>([]);
  const [loading, setLoading] = useState(false);
  const [watching, setWatching] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const activeRef = useRef(true);

  const upsert = useCallback((job: TransferJob) => {
    setJobs((current) => [job, ...current.filter((item) => item.id !== job.id)]);
  }, []);

  const loadJobs = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const items = await withAuthRetry({ getAccessToken, refreshAccessToken }, (token) =>
        listTransferJobs(space.id, { token, signal: new AbortController().signal }),
      );
      if (activeRef.current) setJobs(items);
    } catch (error) {
      if (activeRef.current)
        setLoadError(error instanceof HttpError ? error.message : tr('docs.transferHistoryFailed'));
    } finally {
      if (activeRef.current) setLoading(false);
    }
  }, [tr, getAccessToken, refreshAccessToken, space.id]);

  useEffect(() => {
    activeRef.current = open;
    if (!open) {
      setWatching(null);
      setFile(null);
      setOverwrite(false);
      return;
    }
    void loadJobs();
  }, [open, loadJobs]);

  useEffect(
    () => () => {
      activeRef.current = false;
    },
    [],
  );

  useEffect(() => {
    if (!open || !watching) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const job = await withAuthRetry(
          { getAccessToken, refreshAccessToken },
          (token) => readTransferJob(space.id, watching, { token, signal: controller.signal }),
          controller.signal,
        );
        if (controller.signal.aborted) return;
        upsert(job);
        if (
          [
            'completed',
            'completed_with_errors',
            'failed',
            'expired',
            'awaiting_confirmation',
          ].includes(job.status)
        ) {
          setWatching(null);
          return;
        }
      } catch {
        /* Keep the last known checkpoint; a transient poll failure must not fabricate state. */
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => {
          void tick();
        }, 1500);
    };
    timer = setTimeout(() => {
      void tick();
    }, 1200);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [open, watching, space.id, getAccessToken, refreshAccessToken, upsert]);

  const createExport = () =>
    run(
      'create-export',
      async (options) => {
        const job = await createTransferExport(space.id, requestId('web-export'), options);
        upsert(job);
        setWatching(job.id);
      },
      tr('docs.exportStarted'),
    );

  const download = async (job: TransferJob) => {
    setWorking(`download-${job.id}`);
    try {
      const blob = await withAuthRetry({ getAccessToken, refreshAccessToken }, (token) =>
        downloadTransferFile(space.id, job.id, { token, signal: new AbortController().signal }),
      );
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = transferFileName(job);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast(error instanceof HttpError ? error.message : tr('docs.downloadFailed'), 'error');
    } finally {
      setWorking(null);
    }
  };

  const confirm = (job: TransferJob) =>
    run(
      `confirm-${job.id}`,
      async (options) => {
        const next = await confirmTransfer(
          space.id,
          job.id,
          overwrite && job.canOverwriteSpaceMeta,
          options,
        );
        upsert(next);
        setWatching(next.id);
        onImported();
      },
      tr('docs.importConfirmed'),
    );

  const retry = (job: TransferJob) =>
    run(
      `retry-${job.id}`,
      async (options) => {
        const next = await retryTransfer(space.id, job.id, job.kind, options);
        upsert(next);
        setWatching(next.id);
      },
      tr('docs.jobResubmitted'),
    );

  const startImport = async () => {
    if (!file || working) return;
    setWorking('import');
    const controller = new AbortController();
    const call = <T,>(perform: (options: { token: string; signal: AbortSignal }) => Promise<T>) =>
      withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => perform({ token, signal: controller.signal }),
        controller.signal,
      );
    try {
      let job = await call((options) =>
        createTransferImport(
          space.id,
          {
            clientRequestId: requestId('web-import'),
            fileName: file.name,
            sizeBytes: file.size,
          },
          options,
        ),
      );
      upsert(job);
      if (job.status === 'uploading' || job.status === 'queued') {
        const partSize = job.maxPartBytes > 0 ? job.maxPartBytes : 8 * 1024 * 1024;
        const totalParts = Math.ceil(file.size / partSize);
        let guard = totalParts + 2;
        while (job.nextPart < totalParts && guard > 0) {
          guard -= 1;
          const start = job.nextPart * partSize;
          const part = file.slice(start, Math.min(file.size, start + partSize));
          const partIndex = job.nextPart;
          job = await call((options) =>
            uploadTransferPart(space.id, job.id, partIndex, part, options),
          );
          upsert(job);
        }
        job = await call((options) => completeTransferUpload(space.id, job.id, options));
        upsert(job);
      }
      setWatching(job.id);
      setFile(null);
      toast(tr('docs.validatingArchive'), 'info');
    } catch (error) {
      toast(error instanceof HttpError ? error.message : tr('docs.importFailed'), 'error');
    } finally {
      setWorking(null);
    }
  };

  const visible = jobs.filter((job) => job.kind === tab);
  const activeImport = jobs.find((job) => job.kind === 'import' && job.canConfirm);

  return (
    <Drawer open={open} onClose={onClose} title={tr('docs.transferTitle')} className="max-w-xl">
      <div className="space-y-5">
        <div role="group" aria-label={tr('docs.transferDirection')} className="flex gap-2">
          <Button
            size="sm"
            variant={tab === 'export' ? 'primary' : 'line'}
            onClick={() => onTabChange('export')}
          >
            {tr('docs.export')}
          </Button>
          {canWrite && (
            <Button
              size="sm"
              variant={tab === 'import' ? 'primary' : 'line'}
              onClick={() => onTabChange('import')}
            >
              {tr('docs.import')}
            </Button>
          )}
        </div>

        {tab === 'export' ? (
          <section aria-label={tr('docs.export')} className="space-y-3">
            <p className="text-body-small text-ink2">{tr('docs.exportDescription')}</p>
            <Button
              size="sm"
              icon="archive"
              loading={busy === 'create-export'}
              onClick={() => void createExport()}
            >
              {tr('docs.createExport')}
            </Button>
          </section>
        ) : (
          <section aria-label={tr('docs.import')} className="space-y-3">
            <p className="text-body-small text-ink2">{tr('docs.importDescription')}</p>
            <Field
              label={tr('docs.importFile')}
              hint={
                file
                  ? `${file.name} · ${formatBytes(file.size)}`
                  : tr('docs.acceptedArchiveFormats')
              }
            >
              <input
                type="file"
                accept=".zip,.json,application/zip,application/json"
                aria-label={tr('docs.selectImportFile')}
                className="block w-full text-caption"
                onChange={(event) => {
                  setFile(event.target.files?.[0] ?? null);
                  event.target.value = '';
                }}
              />
            </Field>
            <Button
              size="sm"
              icon="upload"
              loading={working === 'import'}
              disabled={!file}
              onClick={() => void startImport()}
            >
              {tr('docs.startImport')}
            </Button>
            {activeImport && (
              <div className="space-y-2 border border-line px-3 py-3">
                <p className="text-caption text-ink2">{tr('docs.importPending')}</p>
                <Toggle
                  checked={overwrite}
                  disabled={!activeImport.canOverwriteSpaceMeta}
                  onChange={setOverwrite}
                  label={
                    activeImport.canOverwriteSpaceMeta
                      ? tr('docs.overwriteSpaceMetadata')
                      : tr('docs.cannotOverwriteMetadata')
                  }
                />
              </div>
            )}
          </section>
        )}

        <section aria-label={tr('docs.recentJobs')} className="space-y-2 border-t border-line pt-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="label">{tr('docs.recentJobs')}</h3>
            <Button
              size="sm"
              variant="ghost"
              icon="retry"
              loading={loading}
              onClick={() => void loadJobs()}
            >
              {tr('common.refresh')}
            </Button>
          </div>
          {loadError && (
            <p role="alert" className="text-caption text-rose">
              {loadError}
            </p>
          )}
          {!loadError && !loading && visible.length === 0 && (
            <EmptyState
              title={tr('docs.noTransferJobs')}
              description={
                tab === 'export' ? tr('docs.exportProgressHint') : tr('docs.importProgressHint')
              }
            />
          )}
          <ul aria-label={tr('docs.transferList')} className="space-y-2">
            {visible.map((job) => (
              <JobRow
                key={job.id}
                job={job}
                canWrite={canWrite}
                busy={working ?? busy}
                onDownload={(target) => void download(target)}
                onConfirm={(target) => confirm(target)}
                onRetry={(target) => retry(target)}
              />
            ))}
          </ul>
        </section>
      </div>
    </Drawer>
  );
}
