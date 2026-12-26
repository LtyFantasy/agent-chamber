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
 *            src/scenes/docs/DocSpacePanels.tsx — 共用授权动作 hook。
 * [修改检查]
 *   □ 已读 [权威文档]，确认作业状态机未被前端改写
 *   □ 分片上传与确认动作仍以服务端能力位为门
 *   □ 关闭抽屉后不再有轮询或迟到的 setState
 * =============================================================================
 */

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
import { useAuthorizedAction } from './DocSpacePanels';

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
    <Modal open onClose={close} title="批量上传文档" code="DOCSPACE.UPLOAD" className="max-w-2xl">
      <div className="space-y-4">
        <p className="text-body-small text-ink2">
          同名文档会先保留。核对两个版本后，可选择仅更新正文。
        </p>
        <label
          className={`flex flex-col items-center justify-center gap-1 border border-dashed border-line2 px-4 py-4 text-center focus-within:ring-2 focus-within:ring-teal ${busy ? 'cursor-wait' : 'cursor-pointer hover:border-teal'}`}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            if (!busy) void upload.addFiles(Array.from(event.dataTransfer.files));
          }}
        >
          <Icon name="upload" size={20} className="text-teal-d" />
          <span className="text-body-small text-ink">拖入 Markdown 文件，或点击选择</span>
          <span className="text-caption text-ink2">支持多选，每批最多 50 篇</span>
          <input
            type="file"
            multiple
            disabled={busy}
            accept=".md,.markdown"
            className="sr-only"
            aria-label="选择 Markdown 文件"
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
            aria-label="待上传文档"
            className="max-h-[32dvh] divide-y divide-line overflow-y-auto border border-line"
            data-scroll-container
          >
            {rows.map((row, index) => (
              <li key={row.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <Input
                  aria-label={`文档路径 ${index + 1}`}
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
                    核对版本
                  </Button>
                )}
                {row.state === 'unknown' ? (
                  <span className="border border-line px-2 py-1 text-caption text-ink">待确认</span>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => upload.change(row)}
                  >
                    移除
                  </Button>
                )}
                {row.message && (
                  <p className="w-full break-words text-caption text-ink">{row.message}</p>
                )}
                {row.input.writeMode === 'content' && row.state === 'ready' && (
                  <span className="w-full text-caption text-teal-d">已核对，将仅更新正文</span>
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
              已确认 {saved} 篇 · 新建 {counts.created} · 更新 {counts.updated} · 未变{' '}
              {counts.unchanged}
            </p>
            <p className="text-caption text-ink2">
              {!rows.length
                ? '上传完成。'
                : sending
                  ? `本轮剩余 ${rows.length} 篇`
                  : `待发送 ${unsent} · 失败 ${failed} · 结果未知 ${uncertain} · 待核对 ${conflicts}`}
            </p>
            {activity === 'pausing' && <p>当前批次完成后暂停，已确认的文档不会重传。</p>}
            {uncertain > 0 && <p>部分回执未收到。重试时使用原请求，避免重复写入。</p>}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
          <Button variant="ghost" onClick={close} disabled={busy && activity !== 'sending'}>
            {sending ? '本批结束后暂停' : '关闭'}
          </Button>
          <Button
            icon="upload"
            variant="primary"
            loading={busy}
            loadingLabel={
              activity === 'reading' ? '读取中' : activity === 'checking' ? '核对中' : '上传中'
            }
            disabled={rows.length === conflicts || !!problem}
            onClick={() => void upload.submit()}
          >
            {uncertain || failed ? '重试剩余文档' : '开始上传'}
          </Button>
        </div>
      </div>
      <Modal open={discard} onClose={() => setDiscard(false)} title="放弃核对上传结果？">
        <p className="text-body-small text-ink">
          有 {uncertain} 篇文档可能已经保存。关闭后将丢弃本次队列和重试凭据，已保存的文档仍会保留。
        </p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            关闭并清空队列
          </Button>
          <Button variant="primary" onClick={() => setDiscard(false)}>
            保留队列
          </Button>
        </div>
      </Modal>
      <Modal
        open={!!review}
        onClose={() => upload.resolveReview(false)}
        title="核对同路径文档"
        className="max-w-3xl"
      >
        {review && (
          <>
            <h3 className="break-words text-body text-ink">{review.title}</h3>
            <p className="break-all font-mono text-caption text-ink2">{review.row.input.path}</p>
            <div className="my-4 grid gap-4 sm:grid-cols-2">
              {[
                ['空间中的正文', review.content],
                ['本地文件', review.row.input.content],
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
            <p className="text-body-small text-ink">
              下次上传只替换正文，保留标题和摘要。版本再有变化时，需要重新核对。
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => upload.resolveReview(false)}>
                返回队列
              </Button>
              <Button variant="primary" onClick={() => upload.resolveReview(true)}>
                按此版本更新正文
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
  uploading: '上传中',
  queued: '排队中',
  running: '处理中',
  awaiting_confirmation: '待确认',
  completed: '已完成',
  completed_with_errors: '部分失败',
  failed: '失败',
  expired: '已过期',
};
const PHASE_LABEL: Record<string, string> = {
  upload: '上传',
  validate: '校验',
  snapshot: '快照',
  attachments: '附件',
  archive: '打包',
  categories: '分类',
  documents: '文档',
  bind_attachments: '绑定附件',
  routes: '路由',
  space_meta: '空间元信息',
  done: '完成',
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
  const total = job.counters.totalItems;
  const done = job.counters.succeededItems + job.counters.failedItems;
  return (
    <li className="space-y-2 border border-line px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className="mono min-w-0 truncate text-caption text-ink2"
          title={job.fileName ?? undefined}
        >
          {job.kind === 'export' ? '空间导出包' : (job.fileName ?? '导入文件')}
          {' · '}
          {new Date(job.createdAt).toLocaleString('zh-CN', { hour12: false })}
        </span>
        <Tag tone={statusTone(job.status)}>{STATUS_LABEL[job.status] ?? job.status}</Tag>
      </div>
      <p className="text-caption text-mute">
        阶段 {PHASE_LABEL[job.phase] ?? job.phase} · {done}/{total || '—'} 项
        {job.sizeBytes ? ` · ${formatBytes(job.sizeBytes)}` : ''}
        {job.error ? ` · ${job.error.message}` : ''}
      </p>
      {job.preview && (
        <p className="text-caption text-ink2">
          预览：新文档 {job.preview.newDocuments} · 已存在 {job.preview.existingDocuments} · 分类{' '}
          {job.preview.categories} · 附件 {job.preview.attachments}
          {job.preview.partial ? ' · 部分包' : ''}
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
            下载 ZIP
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
            确认导入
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
            重试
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
        setLoadError(error instanceof HttpError ? error.message : '传输记录读取失败。');
    } finally {
      if (activeRef.current) setLoading(false);
    }
  }, [getAccessToken, refreshAccessToken, space.id]);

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
      '导出任务已创建，正在后台打包。',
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
      toast(error instanceof HttpError ? error.message : '下载失败，请重试。', 'error');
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
      '已确认导入，正在写入空间。',
    );

  const retry = (job: TransferJob) =>
    run(
      `retry-${job.id}`,
      async (options) => {
        const next = await retryTransfer(space.id, job.id, job.kind, options);
        upsert(next);
        setWatching(next.id);
      },
      '已重新提交任务。',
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
      toast('上传完成，正在校验压缩包。', 'info');
    } catch (error) {
      toast(error instanceof HttpError ? error.message : '导入失败，请重试。', 'error');
    } finally {
      setWorking(null);
    }
  };

  const visible = jobs.filter((job) => job.kind === tab);
  const activeImport = jobs.find((job) => job.kind === 'import' && job.canConfirm);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="导入 / 导出"
      code="DOCSPACE.TRANSFER"
      className="max-w-xl"
    >
      <div className="space-y-5">
        <div role="group" aria-label="传输方向" className="flex gap-2">
          <Button
            size="sm"
            variant={tab === 'export' ? 'primary' : 'line'}
            onClick={() => onTabChange('export')}
          >
            导出
          </Button>
          {canWrite && (
            <Button
              size="sm"
              variant={tab === 'import' ? 'primary' : 'line'}
              onClick={() => onTabChange('import')}
            >
              导入
            </Button>
          )}
        </div>

        {tab === 'export' ? (
          <section aria-label="导出" className="space-y-3">
            <p className="text-body-small text-ink2">
              导出为 ZIP：包含文档、分类、路由与附件，可在另一个空间或实例回导。
            </p>
            <Button
              size="sm"
              icon="archive"
              loading={busy === 'create-export'}
              onClick={() => void createExport()}
            >
              创建导出
            </Button>
          </section>
        ) : (
          <section aria-label="导入" className="space-y-3">
            <p className="text-body-small text-ink2">
              上传 ZIP（或旧版 JSON）后，服务端会先校验并给出预览，确认后才写入空间。
            </p>
            <Field
              label="导入文件"
              hint={file ? `${file.name} · ${formatBytes(file.size)}` : '支持 .zip / .json'}
            >
              <input
                type="file"
                accept=".zip,.json,application/zip,application/json"
                aria-label="选择导入文件"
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
              开始导入
            </Button>
            {activeImport && (
              <div className="space-y-2 border border-line px-3 py-3">
                <p className="text-caption text-ink2">
                  存在待确认的导入任务；确认前可在下方列表查看预览。
                </p>
                <Toggle
                  checked={overwrite}
                  disabled={!activeImport.canOverwriteSpaceMeta}
                  onChange={setOverwrite}
                  label={
                    activeImport.canOverwriteSpaceMeta
                      ? '同时用包内元信息覆盖空间名称/说明'
                      : '当前权限不允许覆盖空间元信息'
                  }
                />
              </div>
            )}
          </section>
        )}

        <section aria-label="最近任务" className="space-y-2 border-t border-line pt-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="label">最近任务</h3>
            <Button
              size="sm"
              variant="ghost"
              icon="retry"
              loading={loading}
              onClick={() => void loadJobs()}
            >
              刷新
            </Button>
          </div>
          {loadError && (
            <p role="alert" className="text-caption text-rose">
              {loadError}
            </p>
          )}
          {!loadError && !loading && visible.length === 0 && (
            <EmptyState
              title="还没有传输任务"
              description={
                tab === 'export'
                  ? '创建后会在这里看到打包进度。'
                  : '上传压缩包后会在这里看到校验与确认。'
              }
            />
          )}
          <ul aria-label="传输任务列表" className="space-y-2">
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
