'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 空间内批量上传 Markdown。
 * [代码职责] 读取本地文件，冻结每个请求，逐批结算回执，核对同路径文档。
 * [权威文档] docs/frontend/frontend-architecture.md — Web Next Docs；docs/api-definition.md §16。
 * [关键不变量] 每批 ≤50，先确认先出队。结果未知只能原样重放；同路径须显式核对且带正文版本。
 * [修改检查]
 *   □ 已读权威文档并确认设计意图
 *   □ 核对关键不变量与关联代码
 *   □ 合同或归属变化时同步 AGENT-DOC-HOOK
 *   □ 缺陷修复先分析根因、影响面，再补回归与验证
 * =============================================================================
 */
import { uiText } from '../../i18n/format';
import { useEffect, useRef, useState } from 'react';
import {
  DOC_SOURCE_NATIVE,
  DOC_TITLE_MAX_LENGTH,
  DOC_TYPE_DIAGRAM,
  ErrorCode,
} from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import { batchUploadDocs, type BatchUploadInput } from '../../lib/docs-admin-api';
import { findSpaceDocumentByPath, readFullDocContent } from '../../lib/docs-api';
import { HttpError } from '../../lib/http';

type UploadRow = {
  id: string;
  size: number;
  input: BatchUploadInput;
  state: 'ready' | 'failed' | 'unknown' | 'conflict';
  message?: string;
};

interface VersionReview {
  row: UploadRow;
  title: string;
  content: string;
  hash: string;
}

function newKey() {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function titleFromContent(content: string, path: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return heading;
  const name = path.split('/').pop() ?? path;
  return name.replace(/\.(md|markdown)$/i, '');
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error(uiText('docs.fileReadFailed')));
    reader.readAsText(file);
  });
}

function pathFromFile(file: File): string {
  const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
  return (relative || file.name).replace(/\\/g, '/').replace(/^\.\//, '');
}

function newUpload(path: string, content: string): BatchUploadInput {
  const title = Array.from(titleFromContent(content, path)).slice(0, DOC_TITLE_MAX_LENGTH).join('');
  return { path, content, title, writeMode: 'create', clientRequestId: newKey() };
}

function pathIssue(rows: UploadRow[]) {
  const seen = new Set<string>();
  for (const row of rows) {
    const path = row.input.path.trim();
    if (!path || path.length > 512) return uiText('docs.pathLength');
    if (seen.has(path)) return uiText('docs.duplicatePath', { value: path });
    seen.add(path);
  }
  return null;
}

export function useDocUpload(spaceId: string, onUploaded: () => void) {
  const { getAccessToken, refreshAccessToken } = useAuth();
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [counts, setCounts] = useState({ created: 0, updated: 0, unchanged: 0 });
  const [notice, setNotice] = useState<string | null>(null);
  const [review, setReview] = useState<VersionReview | null>(null);
  const [activity, setActivity] = useState<'reading' | 'sending' | 'pausing' | 'checking' | null>(
    null,
  );
  const active = useRef<AbortController | null>(null);
  const pause = useRef(false);
  const uncertain = rows.filter((row) => row.state === 'unknown').length;
  const problem = pathIssue(rows);
  const busy = activity !== null;

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!busy && !uncertain) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy, uncertain]);

  function begin(kind: NonNullable<typeof activity>) {
    if (active.current || review) return;
    const controller = new AbortController();
    active.current = controller;
    setNotice(null);
    setActivity(kind);
    return controller.signal;
  }
  function finish(signal: AbortSignal) {
    if (signal.aborted || active.current?.signal !== signal) return;
    active.current = null;
    setActivity(null);
  }

  async function addFiles(files: File[]) {
    const signal = begin('reading');
    if (!signal) return;
    try {
      const accepted = files.filter((file) => /\.(md|markdown)$/i.test(file.name));
      if (accepted.length !== files.length) setNotice(uiText('docs.markdownOnly'));
      const loaded = await Promise.all(
        accepted.map(async (file): Promise<UploadRow> => {
          const input = newUpload(pathFromFile(file), await readFileText(file));
          return { input, id: input.clientRequestId, state: 'ready', size: file.size };
        }),
      );
      // 不按文件名覆盖：同名文件允许手工改目录，尤其不能替换一次结果未知的写入。
      if (!signal.aborted) setRows((current) => [...current, ...loaded]);
    } catch {
      if (!signal.aborted) setNotice(uiText('docs.unreadableSelection'));
    } finally {
      finish(signal);
    }
  }

  function change(row: UploadRow, path?: string) {
    if (active.current || review || row.state === 'unknown') return;
    setNotice(null);
    if (path === undefined) setRows((current) => current.filter((item) => item.id !== row.id));
    else
      setRows((current) =>
        current.map((item) =>
          item.id !== row.id
            ? item
            : {
                id: row.id,
                size: row.size,
                state: 'ready',
                input: newUpload(path, row.input.content),
              },
        ),
      );
  }

  async function compare(row: UploadRow) {
    const signal = begin('checking');
    if (!signal) return;
    try {
      const path = row.input.path;
      const current = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        async (token) => {
          const doc = await findSpaceDocumentByPath(spaceId, path, token, signal);
          if (
            !doc ||
            doc.docType === DOC_TYPE_DIAGRAM ||
            (doc.source ?? DOC_SOURCE_NATIVE) !== DOC_SOURCE_NATIVE
          )
            return null;
          const full = await readFullDocContent(doc.id, token, signal);
          if (!full.contentHash || full.contentHash !== doc.contentHash) return null;
          return { row, title: doc.title || path, content: full.content, hash: full.contentHash };
        },
        signal,
      );
      if (signal.aborted) return;
      if (current) setReview(current);
      else setNotice(uiText('docs.unsafePath'));
    } catch {
      if (!signal.aborted) setNotice(uiText('docs.existingVersionFailed'));
    } finally {
      finish(signal);
    }
  }

  function resolveReview(update: boolean) {
    if (update && review) {
      const { row, hash } = review;
      const input: BatchUploadInput = {
        writeMode: 'content',
        path: row.input.path,
        content: row.input.content,
        expectedContentHash: hash,
        clientRequestId: newKey(),
      };
      setRows((current) =>
        current.map((item) =>
          item.id !== row.id
            ? item
            : {
                id: row.id,
                size: row.size,
                state: 'ready',
                input,
              },
        ),
      );
    }
    setReview(null);
  }

  async function submit() {
    if (problem || !rows.some((row) => row.state !== 'conflict')) return;
    const signal = begin('sending');
    if (!signal) return;
    pause.current = false;
    // 改路径时就换键；从第一次发送起，相同键永远绑定同一份规范化正文、路径和版本。
    let remaining = rows.map((row) => ({
      ...row,
      input: { ...row.input, path: row.input.path.trim() },
    }));
    const queue = remaining.filter((row) => row.state !== 'conflict');
    const total = { ...counts };
    try {
      for (let index = 0; index < queue.length; index += 50) {
        if (signal.aborted || pause.current) return;
        const batch = queue.slice(index, index + 50);
        const docs = batch.map((row) => row.input);
        const ids = new Set(batch.map((row) => row.id));
        let results;
        try {
          results = await withAuthRetry(
            { getAccessToken, refreshAccessToken },
            (token) => batchUploadDocs(spaceId, docs, { token, signal }),
            signal,
          );
        } catch (error) {
          if (signal.aborted) return;
          // 断网、5xx 或损坏的回执不能证明没有提交。即使二次请求被拒也不能解锁原未知项。
          const rejected =
            error instanceof HttpError &&
            error.kind === 'http' &&
            error.status != null &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408;
          setRows(
            remaining.map((row): UploadRow => {
              if (!ids.has(row.id) || row.state === 'unknown') return row;
              return rejected
                ? { ...row, state: 'failed', message: error.message }
                : { ...row, state: 'unknown', message: undefined };
            }),
          );
          if (rejected) setNotice(uiText('docs.batchSubmitFailed'));
          return;
        }
        if (signal.aborted) return;
        const attempts = new Map(batch.map((row, i) => [row.id, results[i]]));
        const next: UploadRow[] = [];
        for (const row of remaining) {
          const item = attempts.get(row.id);
          if (!item) next.push(row);
          else if (item.status !== 'failed') total[item.status] += 1;
          else if (item.error?.code === ErrorCode.DOC_CONTENT_CONFLICT) {
            next.push({ ...row, state: 'conflict', message: uiText('docs.pathExistsOrChanged') });
          } else next.push({ ...row, state: 'failed', message: item.error?.message });
        }
        // 每批单独结算。后面的批次失败、暂停或失去连接均不回滚已确认的事实。
        const saved = next.length < remaining.length;
        remaining = next;
        setRows(next);
        setCounts({ ...total });
        if (saved) onUploaded();
      }
      if (remaining.length) setNotice(uiText('docs.processRemaining'));
    } finally {
      finish(signal);
    }
  }

  function requestPause() {
    if (activity !== 'sending') return;
    pause.current = true;
    setActivity('pausing');
  }

  return {
    rows,
    counts,
    review,
    notice,
    activity,
    busy,
    uncertain,
    problem,
    addFiles,
    change,
    compare,
    resolveReview,
    submit,
    requestPause,
  };
}
