/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace durable transfer UI
 * =============================================================================
 * [功能概念] One restorable ZIP export and server-previewed ZIP/legacy JSON import.
 * [代码职责] Original File upload, explicit confirmation, progress, receipts and recent-job recovery.
 * [权威文档] Agent Chamber docs/api-definition.md §16.25; plans/docspace-unified-zip.md §3/§6.
 * [关键不变量] Close aborts client work only. Scope includes visit generation, not just spaceId.
 *   Capabilities/checkpoints/preview are server-owned; recovery never auto-confirms or auto-downloads.
 * [关联代码] lib/docspace-transfer.ts; lib/api.ts docs.transfers; docs/[id]/page.tsx invalidation.
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import type {
  DocSpaceTransferKind,
  DocSpaceTransferSummary,
  Visibility,
} from '@agent-chamber/shared';
import { Api } from '@/lib/api';
import { errorMessageOf } from '@/lib/error-message';
import { confirm } from '@/lib/notify';
import {
  downloadTransferBlob,
  uploadTransferFile,
  type TransferItemsPage,
} from '@/lib/docspace-transfer';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

/** The historic component name is retained for its page integration; both entry buttons share it. */
interface ImportBundleDialogProps {
  /** Current authorized target space. */
  spaceId: string;
  /** Target display name for explicit source/target preview. */
  spaceName: string;
  /** Actual target visibility, used only when metadata overwrite changes it. */
  spaceVisibility: Visibility;
  /** Opening intent; recent jobs may include either kind. */
  initialKind?: DocSpaceTransferKind;
  /** Current write/editing gate; readers can still export. */
  canImport?: boolean;
  /** Controlled visibility. */
  open: boolean;
  /** Closing never cancels the background job. */
  onOpenChange: (open: boolean) => void;
  /** Existing full content/query invalidation closure. */
  onImported: () => void;
}

/** An object identity fences A→B→A, close/reopen and unmount even when IDs repeat. */
interface Visit {
  /** Authorized space captured at the committed visit. */
  spaceId: string;
  /** Abort every client request when the visit ends. */
  controller: AbortController;
  /** Selecting another job invalidates an earlier job's responses. */
  selection: number;
  /** A foreground action supersedes any already-issued status poll. */
  observation: number;
  /** Immediate operation mutex, independent of React's next render. */
  busy: boolean;
  /** Pending next status request; no idle interval while closed. */
  timer?: ReturnType<typeof setTimeout>;
  /** Stable create intent survives uncertain network responses. */
  intent?: { key: string; kind: DocSpaceTransferKind; fileName?: string; sizeBytes?: number };
  /** Original File exists only within this visit; recovery always asks the user again. */
  file?: File;
  /** Only an export initiated by this visit may download automatically once. */
  autoDownload?: string;
  /** Prevent multiple final-file downloads in the same visit. */
  downloading: boolean;
  /** Invalidated terminal import observations, including failed partial writes. */
  notified: Set<string>;
  /** Latest selected-job checkpoint rejects out-of-order refresh/poll replies. */
  updatedAt?: string;
  /** Freeze a sent confirmation choice even when its HTTP response is lost. */
  confirmation?: boolean;
}

/** Status polling is needed only while work is actually queued/running on the server. */
const isWorking = (job: DocSpaceTransferSummary) =>
  job.status === 'queued' || job.status === 'running';

/** Persistent transfers replace whole-bundle parsing; server preview always precedes confirmation. */
export function ImportBundleDialog({
  spaceId,
  spaceName,
  spaceVisibility,
  initialKind = 'import',
  canImport = true,
  open,
  onOpenChange,
  onImported,
}: ImportBundleDialogProps) {
  const t = useTranslations('docs.transfer');
  const visit = useRef<Visit | null>(null);
  const imported = useRef(onImported);
  const [jobs, setJobs] = useState<DocSpaceTransferSummary[]>([]);
  const [job, setJob] = useState<DocSpaceTransferSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [recentError, setRecentError] = useState('');
  const [itemsError, setItemsError] = useState('');
  const [items, setItems] = useState<TransferItemsPage | null>(null);
  const [page, setPage] = useState(1);
  const [failedOnly, setFailedOnly] = useState(false);
  const [itemsRevision, setItemsRevision] = useState(0);
  const [overwrite, setOverwrite] = useState(false);
  const [confirmationSent, setConfirmationSent] = useState(false);
  const [hasFile, setHasFile] = useState(false);

  /** Side effects are allowed only in the same committed visit and optional selected job. */
  const current = (v: Visit, selection?: number) =>
    visit.current === v &&
    !v.controller.signal.aborted &&
    (selection === undefined || v.selection === selection);

  useLayoutEffect(() => {
    imported.current = onImported;
  });

  /** Preserve safe domain errors while separating network failures from persisted job failures. */
  const describeError = (err: unknown) => {
    if (
      err instanceof Error &&
      (err.message === 'fileMismatch' || err.message === 'invalidCheckpoint')
    ) {
      return t(err.message);
    }
    return errorMessageOf(err, t('requestFailed'));
  };

  /** Refresh only this visit's own recent list; a late initial read cannot erase a just-created job. */
  const refreshRecent = async (v: Visit) => {
    setLoading(true);
    setRecentError('');
    try {
      const result = await Api.docs.transfers.recent(v.spaceId, v.controller.signal);
      if (!current(v)) return;
      setJobs((previous) => {
        const merged = new Map(previous.map((entry) => [entry.id, entry]));
        for (const entry of result.items) {
          const local = merged.get(entry.id);
          if (!local || entry.updatedAt >= local.updatedAt) merged.set(entry.id, entry);
        }
        return [...merged.values()]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 20);
      });
    } catch (err) {
      if (current(v)) setRecentError(errorMessageOf(err, t('recentFailed')));
    } finally {
      if (current(v)) setLoading(false);
    }
  };

  /** Authenticated final Blob is fetched independently from job creation and can be retried in place. */
  const deliver = async (v: Visit, next: DocSpaceTransferSummary, selection: number) => {
    if (v.downloading || !next.canDownload) return;
    v.downloading = true;
    setDownloading(true);
    try {
      const blob = await Api.docs.transfers.content(v.spaceId, next.id, v.controller.signal);
      if (current(v, selection)) downloadTransferBlob(blob, next.id);
    } catch (err) {
      if (current(v, selection)) setError(errorMessageOf(err, t('downloadFailed')));
    } finally {
      v.downloading = false;
      if (current(v, selection)) setDownloading(false);
    }
  };

  /** Accept a server checkpoint; never manufacture a failed status after a transport error. */
  const receive = async (v: Visit, next: DocSpaceTransferSummary, selection: number) => {
    if (!current(v, selection)) return;
    if (v.updatedAt && next.updatedAt < v.updatedAt) return;
    v.updatedAt = next.updatedAt;
    clearTimeout(v.timer);
    setJob(next);
    setJobs((previous) =>
      [next, ...previous.filter((entry) => entry.id !== next.id)]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 20),
    );
    if (next.kind === 'import' && next.businessWritesStarted && !isWorking(next)) {
      const receipt = `${next.id}:${next.updatedAt}`;
      if (!v.notified.has(receipt)) {
        v.notified.add(receipt);
        imported.current();
      }
    }
    if (next.canDownload && v.autoDownload === next.id) {
      // Consume before awaiting HTTP; failed download is manually retried against this same job.
      v.autoDownload = undefined;
      await deliver(v, next, selection);
    }
    if (!current(v, selection) || !isWorking(next)) return;
    clearTimeout(v.timer);
    v.timer = setTimeout(async () => {
      const observation = ++v.observation;
      try {
        const updated = await Api.docs.transfers.get(v.spaceId, next.id, v.controller.signal);
        if (v.observation === observation) await receive(v, updated, selection);
      } catch (err) {
        if (current(v, selection) && v.observation === observation) setError(describeError(err));
      }
    }, 1000);
  };

  /** Immediate mutex closes double-click gaps before React commits disabled state. */
  const execute = async (v: Visit, action: (selection: number) => Promise<void>) => {
    if (!current(v) || v.busy || v.downloading) return;
    v.busy = true;
    v.observation += 1;
    clearTimeout(v.timer);
    setBusy(true);
    setError('');
    const selection = v.selection;
    try {
      await action(selection);
    } catch (err) {
      if (current(v, selection)) setError(describeError(err));
    } finally {
      v.busy = false;
      if (current(v, selection)) setBusy(false);
    }
  };

  useLayoutEffect(() => {
    if (!open) return;
    const v: Visit = {
      spaceId,
      controller: new AbortController(),
      selection: 0,
      observation: 0,
      busy: false,
      downloading: false,
      notified: new Set(),
    };
    visit.current = v;
    setJob(null);
    setJobs([]);
    setItems(null);
    setError('');
    setRecentError('');
    setItemsError('');
    setBusy(false);
    setDownloading(false);
    setOverwrite(false);
    setConfirmationSent(false);
    setHasFile(false);
    setPage(1);
    setFailedOnly(false);
    void refreshRecent(v);
    return () => {
      v.controller.abort();
      clearTimeout(v.timer);
      if (visit.current === v) visit.current = null;
    };
    // Object identity must change only for a committed space/open visit, not every render/locale callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, spaceId, initialKind]);

  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onOpenChange(false);
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, onOpenChange]);

  useEffect(() => {
    const v = visit.current;
    if (!v || !job || job.spaceId !== v.spaceId || job.status === 'uploading' || isWorking(job))
      return;
    const selection = v.selection;
    let active = true;
    setItemsError('');
    void Api.docs.transfers
      .items(v.spaceId, job.id, page, failedOnly, v.controller.signal)
      .then((result) => {
        if (active && current(v, selection)) setItems(result);
      })
      .catch((err: unknown) => {
        if (active && current(v, selection)) setItemsError(errorMessageOf(err, t('itemsFailed')));
      });
    return () => {
      active = false;
    };
    // Selection/visit identity protects previous-space and previous-page responses.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, spaceId, job?.id, job?.updatedAt, job?.status, page, failedOnly, itemsRevision]);

  /** A selected recent job is observed only; no re-create, automatic confirmation or download. */
  const selectJob = (entry: DocSpaceTransferSummary) => {
    const v = visit.current;
    if (!v || v.busy || v.downloading) return;
    clearTimeout(v.timer);
    v.selection += 1;
    v.updatedAt = undefined;
    v.confirmation = undefined;
    v.intent = undefined;
    v.file = undefined;
    v.autoDownload = undefined;
    setOverwrite(false);
    setConfirmationSent(false);
    setHasFile(false);
    setItems(null);
    setPage(1);
    setJob(entry);
    void execute(v, async (selection) => {
      await receive(
        v,
        await Api.docs.transfers.get(v.spaceId, entry.id, v.controller.signal),
        selection,
      );
    });
  };

  /** Stable intent is retained on an uncertain create response and reused by the retry button. */
  const startExport = () => {
    const v = visit.current;
    if (!v) return;
    void execute(v, async (selection) => {
      if (!v.intent || v.intent.kind !== 'export')
        v.intent = { key: crypto.randomUUID(), kind: 'export' };
      const created = await Api.docs.transfers.createExport(
        v.spaceId,
        v.intent.key,
        v.controller.signal,
      );
      if (!current(v, selection)) return;
      v.autoDownload = created.id;
      await receive(v, created, selection);
    });
  };

  /** File input never reads text or unzips; restored uploads validate name/size before continuing. */
  const chooseFile = (file: File | undefined) => {
    const v = visit.current;
    if (!v || !file || !canImport || v.busy || v.downloading) return;
    if (
      job?.status === 'uploading' &&
      (job.fileName !== file.name || job.sizeBytes !== file.size)
    ) {
      setError(t('fileMismatch'));
      return;
    }
    if (!/\.(zip|json)$/i.test(file.name) || file.size < 1) {
      setError(t('invalidFile'));
      return;
    }
    v.file = file;
    setHasFile(true);
    void execute(v, async (selection) => {
      let uploading = job?.status === 'uploading' ? job : null;
      if (!uploading) {
        if (
          !v.intent ||
          v.intent.kind !== 'import' ||
          v.intent.fileName !== file.name ||
          v.intent.sizeBytes !== file.size
        ) {
          v.intent = {
            key: crypto.randomUUID(),
            kind: 'import',
            fileName: file.name,
            sizeBytes: file.size,
          };
        }
        uploading = await Api.docs.transfers.createImport(
          v.spaceId,
          { clientRequestId: v.intent.key, fileName: file.name, sizeBytes: file.size },
          v.controller.signal,
        );
      }
      if (!current(v, selection)) return;
      await receive(v, uploading, selection);
      // A replayed create may already be validating/confirmed; do not restart its upload.
      if (uploading.status !== 'uploading') return;
      await uploadTransferFile(v.spaceId, uploading.id, file, v.controller.signal, (checkpoint) => {
        if (current(v, selection)) {
          setJob(checkpoint);
        }
      }).then((next) => receive(v, next, selection));
    });
  };

  /** Resume an interrupted upload only from a fresh server checkpoint and the retained original File. */
  const resumeUpload = () => {
    const v = visit.current;
    if (!v?.file || !job || !canImport) return;
    const original = v.file;
    void execute(v, async (selection) => {
      const next = await uploadTransferFile(
        v.spaceId,
        job.id,
        original,
        v.controller.signal,
        (checkpoint) => {
          if (current(v, selection)) setJob(checkpoint);
        },
      );
      await receive(v, next, selection);
    });
  };

  /** Confirmation remains a distinct user action after authoritative preview. */
  const confirmImport = () => {
    const v = visit.current;
    if (!v || !job?.canConfirm || !canImport || !job.preview) return;
    const target = job;
    const overwriteMeta = v.confirmation ?? (overwrite && target.canOverwriteSpaceMeta);
    void execute(v, async (selection) => {
      if (
        v.confirmation === undefined &&
        overwriteMeta &&
        target.preview!.sourceVisibility !== spaceVisibility
      ) {
        const accepted = await confirm({
          title: t('visibilityConfirmTitle'),
          description: t('visibilityConfirm', {
            from: t(`visibility.${spaceVisibility}`),
            to: t(`visibility.${target.preview!.sourceVisibility}`),
          }),
          confirmText: t('confirmImport'),
          cancelText: t('cancel'),
          confirmVariant: 'danger',
        });
        if (!accepted || !current(v, selection)) return;
      }
      v.confirmation = overwriteMeta;
      setConfirmationSent(true);
      const next = await Api.docs.transfers.confirm(
        v.spaceId,
        target.id,
        overwriteMeta,
        v.controller.signal,
      );
      await receive(v, next, selection);
    });
  };

  const pending = busy || downloading;
  const preview = job?.preview;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <section role="dialog" aria-modal="true" aria-label={t('title')} className="space-y-4">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t('backgroundHint')}</p>
        {!job && initialKind === 'export' && (
          <Button disabled={pending} onClick={startExport}>
            {t('startExport')}
          </Button>
        )}
        {canImport && ((!job && initialKind === 'import') || job?.status === 'uploading') && (
          <div className="space-y-2">
            {job && (
              <p className="text-sm">
                {t('reselect', { name: job.fileName ?? '', bytes: job.sizeBytes ?? 0 })}
              </p>
            )}
            <label className="block text-sm">
              {t('chooseFile')}
              <input
                aria-label={t('chooseFile')}
                type="file"
                accept=".zip,.json"
                disabled={pending}
                className="mt-2 block w-full text-sm"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  chooseFile(file);
                }}
              />
            </label>
            {job?.status === 'uploading' && hasFile && (
              <Button disabled={pending} onClick={resumeUpload}>
                {t('resumeUpload')}
              </Button>
            )}
          </div>
        )}
        {error && (
          <div role="alert" className="rounded border border-destructive/40 p-3 text-sm">
            <p>{error}</p>
            {(error === t('requestFailed') || error === t('downloadFailed')) && (
              <p className="mt-1 text-muted-foreground">{t('networkHint')}</p>
            )}
          </div>
        )}
        {job && (
          <div
            className="space-y-3 rounded-lg border border-border/60 p-3"
            aria-live="polite"
            aria-busy={pending || isWorking(job)}
          >
            <p className="break-all font-mono text-xs">{job.id}</p>
            <p>
              {t(`kind.${job.kind}`)} · {t(`status.${job.status}`)} · {t(`phase.${job.phase}`)}
            </p>
            <p className="text-sm">
              {t('receipts', {
                succeeded: job.counters.succeededItems,
                failed: job.counters.failedItems,
                total: job.counters.totalItems,
              })}
            </p>
            <p className="text-sm text-muted-foreground">
              {t('bytes', {
                uploaded: job.counters.uploadedBytes,
                processed: job.counters.processedBytes,
              })}
            </p>
            {job.error && (
              <p role="alert" className="text-sm text-destructive">
                {job.error.message}
              </p>
            )}
            {preview && (
              <div
                className="space-y-2 border-t border-border/60 pt-3 text-sm"
                data-testid="transfer-preview"
              >
                <p>{t('source', { name: preview.sourceSpaceName })}</p>
                <p className="break-all">
                  {preview.sourceSpaceId
                    ? t('sourceId', { id: preview.sourceSpaceId })
                    : t('sourceUnknown')}
                </p>
                <p>{t('target', { name: spaceName, id: spaceId })}</p>
                <p>
                  {t('sourceVisibility', {
                    visibility: t(`visibility.${preview.sourceVisibility}`),
                  })}
                </p>
                <p>{t('targetVisibility', { visibility: t(`visibility.${spaceVisibility}`) })}</p>
                {preview.sourceSpaceId && preview.sourceSpaceId !== spaceId && (
                  <p>{t('differentSource')}</p>
                )}
                <p>
                  {t('documents', {
                    added: preview.newDocuments,
                    existing: preview.existingDocuments,
                  })}
                </p>
                <p>
                  {t('structure', {
                    categories: preview.categories,
                    routes: preview.routes,
                    attachments: preview.attachments,
                  })}
                </p>
                <p>
                  {t('references', {
                    omitted: preview.omitted,
                    external: preview.externalReferences,
                  })}
                </p>
                {preview.partial && <p className="text-amber-400">{t('partial')}</p>}
                {(preview.omitted > 0 || preview.externalReferences > 0) && (
                  <p>{t('referencesHint')}</p>
                )}
                {job.canConfirm && canImport && job.canOverwriteSpaceMeta && (
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={overwrite}
                      disabled={pending || confirmationSent}
                      onChange={(event) => setOverwrite(event.target.checked)}
                    />
                    {t('overwrite')}
                  </label>
                )}
                {job.canConfirm && canImport && (
                  <Button disabled={pending} onClick={confirmImport}>
                    {t('confirmImport')}
                  </Button>
                )}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  const v = visit.current;
                  if (v)
                    void execute(v, async (selection) =>
                      receive(
                        v,
                        await Api.docs.transfers.get(v.spaceId, job.id, v.controller.signal),
                        selection,
                      ),
                    );
                }}
              >
                {t('refresh')}
              </Button>
              {job.canDownload && (
                <Button
                  disabled={pending}
                  onClick={() => {
                    const v = visit.current;
                    if (v) void execute(v, (selection) => deliver(v, job, selection));
                  }}
                >
                  {t('download')}
                </Button>
              )}
              {job.canRetry && (job.kind === 'export' || canImport) && (
                <Button
                  disabled={pending}
                  onClick={() => {
                    const v = visit.current;
                    if (v)
                      void execute(v, async (selection) =>
                        receive(
                          v,
                          await Api.docs.transfers.retry(
                            v.spaceId,
                            job.id,
                            job.kind,
                            v.controller.signal,
                          ),
                          selection,
                        ),
                      );
                  }}
                >
                  {t(job.kind === 'export' ? 'retryExport' : 'retryFailed')}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  const v = visit.current;
                  if (!v) return;
                  clearTimeout(v.timer);
                  v.selection += 1;
                  v.updatedAt = undefined;
                  v.confirmation = undefined;
                  v.intent = undefined;
                  v.file = undefined;
                  v.autoDownload = undefined;
                  setJob(null);
                  setItems(null);
                  setOverwrite(false);
                  setConfirmationSent(false);
                  setHasFile(false);
                  setError('');
                }}
              >
                {t('newTransfer')}
              </Button>
            </div>
            {itemsError && (
              <div role="alert">
                <p>{itemsError}</p>
                <Button variant="outline" onClick={() => setItemsRevision((value) => value + 1)}>
                  {t('refresh')}
                </Button>
              </div>
            )}
            {items && (
              <div className="space-y-2 border-t border-border/60 pt-3 text-sm">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={failedOnly}
                    onChange={(event) => {
                      setFailedOnly(event.target.checked);
                      setItems(null);
                      setPage(1);
                    }}
                  />
                  {t('failedOnly')}
                </label>
                <p>
                  {items.total === 0
                    ? t('noItems')
                    : t('itemsPage', {
                        page: items.page,
                        pages: items.totalPages,
                        total: items.total,
                      })}
                </p>
                <ul className="max-h-56 space-y-2 overflow-auto">
                  {items.items.map((item) => (
                    <li key={item.id} className="break-words rounded border border-border/40 p-2">
                      <p>
                        {t(`phase.${item.phase}`)} · {item.sourceKey ?? '—'} ·{' '}
                        {t(`itemStatus.${item.status}`)}
                      </p>
                      {item.error && <p className="text-destructive">{item.error.message}</p>}
                    </li>
                  ))}
                </ul>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    disabled={!items.hasPrev}
                    onClick={() => {
                      setPage(items.page - 1);
                      setItemsRevision((value) => value + 1);
                    }}
                  >
                    {t('previous')}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={!items.hasNext}
                    onClick={() => {
                      setPage(items.page + 1);
                      setItemsRevision((value) => value + 1);
                    }}
                  >
                    {t('next')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
        <section className="space-y-2">
          <h3 className="text-sm font-medium">{t('recent')}</h3>
          {loading && <p role="status">{t('loading')}</p>}
          {recentError && <p role="alert">{recentError}</p>}
          <Button
            variant="outline"
            disabled={loading}
            onClick={() => {
              const v = visit.current;
              if (v) void refreshRecent(v);
            }}
          >
            {t('refreshRecent')}
          </Button>
          {!loading && !recentError && jobs.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('noRecent')}</p>
          )}
          <ul className="max-h-48 space-y-1 overflow-auto">
            {jobs.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  disabled={pending}
                  aria-pressed={job?.id === entry.id}
                  onClick={() => selectJob(entry)}
                  className="w-full rounded border border-border/40 p-2 text-left text-sm hover:bg-muted/40 disabled:opacity-50"
                >
                  <span>
                    {t(`kind.${entry.kind}`)} · {t(`status.${entry.status}`)}
                  </span>
                  <span className="block break-all text-xs text-muted-foreground">
                    {entry.fileName ?? entry.id}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('close')}
          </Button>
        </DialogFooter>
      </section>
    </Dialog>
  );
}
