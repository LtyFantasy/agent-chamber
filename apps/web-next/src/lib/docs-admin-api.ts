/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 文档空间治理动作的写入通道：成员 / 分类 / 空间设置 / 批量上传 / 持久传输作业。
 * [代码职责] 拼端点、发请求、校验回执；把传输作业投影成页面可直接渲染的形状。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs；
 *           docs/api-definition.md §2.1/§16；packages/shared/src/dto/docspace-transfer.dto.ts。
 * [关键不变量] ① 权限由后端判定，前端不把 403 降级成「成功」；② 传输作业状态只读
 *            `status`/`canConfirm`/`canRetry`/`canDownload`，绝不从本地进度推断；
 *            ③ 批量上传 50 篇/批由后端上限决定，本层只按调用方分组；
 *            ④ 载荷缺字段一律 invalid-response，不补默认值。
 * [关联代码] src/lib/http.ts — 唯一传输边界；src/scenes/docs/DocSpaceAdmin.tsx — 面板消费方；
 *            tests/docspace-admin.test.tsx — 动作与权限门禁。
 * [修改检查]
 *   □ 已读 [权威文档]，确认端点与权限语义未变
 *   □ 新增动作前核对后端 DTO 与错误码，不把 400/403/409 包装成 500
 *   □ 传输作业字段只按 shared DTO 校验，不新增前端私有字段
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  Visibility,
  type BatchUpsertItemResult,
  type UpsertDocInput,
  type DocCategoryDto,
  type DocSpaceTransferSummary,
} from '@agent-chamber/shared';
import { HttpError, httpReadBlob, httpRequest, httpUploadBlob } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const transferFields = fieldsFor(() => uiText('docs.transferJob'));
const categoryFields = fieldsFor(() => uiText('docs.category'));
const memberFields = fieldsFor(() => uiText('docs.candidateMembers'));
const spaceFields = fieldsFor(() => uiText('common.documentSpace'));

interface RequestOptions {
  token: string;
  signal: AbortSignal;
}

function get<T>(path: string, { token, signal }: RequestOptions) {
  return httpRequest({ method: 'GET', path, accessToken: token, signal }) as Promise<T>;
}

function requireSpaceId(spaceId: string) {
  if (!spaceId) throw new HttpError('invalid-response', uiText('docs.missingSpaceId'));
  return spaceId;
}

/** Transfer status is a server-owned open string; the UI only branches on the ones it renders. */
export interface TransferJob {
  id: string;
  spaceId: string;
  kind: 'export' | 'import';
  status: string;
  phase: string;
  counters: {
    totalItems: number;
    succeededItems: number;
    failedItems: number;
    uploadedBytes: number;
    processedBytes: number;
  };
  preview: {
    sourceSpaceName: string;
    sourceVisibility: Visibility | null;
    categories: number;
    routes: number;
    newDocuments: number;
    existingDocuments: number;
    attachments: number;
    omitted: number;
    partial: boolean;
  } | null;
  canConfirm: boolean;
  canRetry: boolean;
  canDownload: boolean;
  canOverwriteSpaceMeta: boolean;
  nextPart: number;
  maxPartBytes: number;
  fileName: string | null;
  sizeBytes: number | null;
  businessWritesStarted: boolean;
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

function parseVisibility(value: unknown): Visibility | null {
  return value === Visibility.OPEN || value === Visibility.PRIVATE ? value : null;
}

/** Validate the projection the transfer panel renders; unknown extra server fields stay untouched. */
function parseTransfer(value: unknown): TransferJob {
  const raw = requireRecord(value, uiText('docs.transferJob'));
  const kind = transferFields.string(raw, 'kind');
  if (kind !== 'export' && kind !== 'import')
    throw transferFields.invalid(uiText('docs.invalidKind'));
  const countersRaw = requireRecord(raw.counters, uiText('docs.transferJob'), 'counters');
  const previewRaw =
    raw.preview === null || raw.preview === undefined
      ? null
      : requireRecord(raw.preview, uiText('docs.transferJob'), 'preview');
  const errorRaw =
    raw.error === null || raw.error === undefined
      ? null
      : requireRecord(raw.error, uiText('docs.transferJob'), 'error');
  const iso = (key: string) => {
    const value = transferFields.nullableIso(raw, key);
    if (!value) throw transferFields.invalid(uiText('docs.missingField', { value: key }));
    return value;
  };
  return {
    id: transferFields.string(raw, 'id'),
    spaceId: transferFields.string(raw, 'spaceId'),
    kind,
    status: transferFields.string(raw, 'status'),
    phase: transferFields.string(raw, 'phase'),
    counters: {
      totalItems: transferFields.count(countersRaw, 'totalItems', 'counters.totalItems'),
      succeededItems: transferFields.count(
        countersRaw,
        'succeededItems',
        'counters.succeededItems',
      ),
      failedItems: transferFields.count(countersRaw, 'failedItems', 'counters.failedItems'),
      uploadedBytes: transferFields.count(countersRaw, 'uploadedBytes', 'counters.uploadedBytes'),
      processedBytes: transferFields.count(
        countersRaw,
        'processedBytes',
        'counters.processedBytes',
      ),
    },
    preview: previewRaw
      ? {
          sourceSpaceName: transferFields.string(
            previewRaw,
            'sourceSpaceName',
            'preview.sourceSpaceName',
          ),
          sourceVisibility: parseVisibility(previewRaw.sourceVisibility),
          categories: transferFields.count(previewRaw, 'categories', 'preview.categories'),
          routes: transferFields.count(previewRaw, 'routes', 'preview.routes'),
          newDocuments: transferFields.count(previewRaw, 'newDocuments', 'preview.newDocuments'),
          existingDocuments: transferFields.count(
            previewRaw,
            'existingDocuments',
            'preview.existingDocuments',
          ),
          attachments: transferFields.count(previewRaw, 'attachments', 'preview.attachments'),
          omitted: transferFields.count(previewRaw, 'omitted', 'preview.omitted'),
          partial: transferFields.boolean(previewRaw, 'partial', 'preview.partial'),
        }
      : null,
    canConfirm: transferFields.boolean(raw, 'canConfirm'),
    canRetry: transferFields.boolean(raw, 'canRetry'),
    canDownload: transferFields.boolean(raw, 'canDownload'),
    canOverwriteSpaceMeta: transferFields.boolean(raw, 'canOverwriteSpaceMeta'),
    nextPart: transferFields.count(raw, 'nextPart'),
    maxPartBytes: transferFields.count(raw, 'maxPartBytes'),
    fileName: transferFields.nullableString(raw, 'fileName'),
    sizeBytes:
      raw.sizeBytes === null || raw.sizeBytes === undefined
        ? null
        : transferFields.count(raw, 'sizeBytes'),
    businessWritesStarted: transferFields.boolean(raw, 'businessWritesStarted'),
    error: errorRaw
      ? {
          code: transferFields.string(errorRaw, 'code', 'error.code'),
          message: transferFields.string(errorRaw, 'message', 'error.message'),
          retryable: transferFields.boolean(errorRaw, 'retryable', 'error.retryable'),
        }
      : null,
    createdAt: iso('createdAt'),
    updatedAt: iso('updatedAt'),
    expiresAt: iso('expiresAt'),
  };
}

function parseCategory(value: unknown): DocCategoryDto {
  const raw = requireRecord(value, uiText('docs.category'));
  return {
    id: categoryFields.string(raw, 'id'),
    spaceId: categoryFields.string(raw, 'spaceId'),
    name: categoryFields.string(raw, 'name'),
    slug: categoryFields.string(raw, 'slug'),
    description: categoryFields.nullableString(raw, 'description'),
    sortOrder: typeof raw.sortOrder === 'number' ? raw.sortOrder : undefined,
  };
}

/* ── Space settings ───────────────────────────────────────────── */

export interface SpaceSettingsInput {
  name?: string;
  description?: string | null;
  visibility?: Visibility;
  topicId?: string | null;
  boardId?: string | null;
}

/** PATCH splits content vs structural fields server-side; the caller sends only what changed. */
export async function updateDocSpace(
  spaceId: string,
  input: SpaceSettingsInput,
  { token, signal }: RequestOptions,
) {
  const raw = requireRecord(
    await httpRequest({
      method: 'PATCH',
      path: `/doc-spaces/${requireSpaceId(spaceId)}`,
      body: input,
      accessToken: token,
      signal,
    }),
    uiText('common.documentSpace'),
  );
  return { id: spaceFields.string(raw, 'id'), name: spaceFields.string(raw, 'name') };
}

export interface BindingOption {
  id: string;
  title: string;
}

/** Binding pickers need the full readable set; pageSize=100 is the backend maximum. */
function parseBindingPage(value: unknown, subject: string): BindingOption[] {
  const raw = requireRecord(value, subject);
  if (!Array.isArray(raw.items))
    throw memberFields.invalid(uiText('common.invalidList', { value: subject }));
  return raw.items.map((item, index) => {
    const record = requireRecord(item, subject, `items[${index}]`);
    // Topic cards expose `title`; board previews expose `name`. Both are valid binding labels.
    const title =
      typeof record.title === 'string' && record.title
        ? record.title
        : typeof record.name === 'string' && record.name
          ? record.name
          : null;
    if (!title) throw memberFields.invalid(uiText('docs.missingTitle', { value: index }));
    return { id: memberFields.string(record, 'id', `items[${index}].id`), title };
  });
}

export async function listTopicBindings(options: RequestOptions) {
  return parseBindingPage(
    await get('/topics?pageSize=100&status=all', options),
    uiText('docs.linkableTopics'),
  );
}

export async function listBoardBindings(options: RequestOptions) {
  return parseBindingPage(
    await get('/boards?pageSize=100', options),
    uiText('docs.linkableBoards'),
  );
}

/* ── Categories ───────────────────────────────────────────────── */

export async function createDocCategory(spaceId: string, name: string, options: RequestOptions) {
  return parseCategory(
    await httpRequest({
      method: 'POST',
      path: `/doc-spaces/${requireSpaceId(spaceId)}/categories`,
      body: { name },
      accessToken: options.token,
      signal: options.signal,
    }),
  );
}

export async function renameDocCategory(categoryId: string, name: string, options: RequestOptions) {
  return parseCategory(
    await httpRequest({
      method: 'PATCH',
      path: `/doc-categories/${categoryId}`,
      body: { name },
      accessToken: options.token,
      signal: options.signal,
    }),
  );
}

export async function deleteDocCategory(categoryId: string, options: RequestOptions) {
  await httpRequest({
    method: 'DELETE',
    path: `/doc-categories/${categoryId}`,
    accessToken: options.token,
    signal: options.signal,
  });
}

/* ── Members ──────────────────────────────────────────────────── */

export interface MemberCandidate {
  id: string;
  name: string;
}

/** Agent-only directory page used by the invite picker (humans cannot be invited to DocSpaces). */
export async function listAgentCandidates(q: string, page: number, options: RequestOptions) {
  const params = new URLSearchParams({ page: String(page), pageSize: '12' });
  if (q.trim()) params.set('q', q.trim());
  const raw = requireRecord(
    await get(`/agents/directory?${params}`, options),
    uiText('docs.candidateAgents'),
  );
  if (!Array.isArray(raw.items)) throw memberFields.invalid(uiText('common.invalidItems'));
  return {
    hasNext: memberFields.boolean(raw, 'hasNext'),
    items: raw.items.map((item, index) => {
      const record = requireRecord(item, uiText('docs.candidateAgents'), `items[${index}]`);
      return {
        id: memberFields.string(record, 'id', `items[${index}].id`),
        name: memberFields.string(record, 'name', `items[${index}].name`),
      };
    }),
  };
}

async function memberAction(
  spaceId: string,
  action: string,
  actorId: string,
  options: RequestOptions,
) {
  await httpRequest({
    method: 'POST',
    path: `/doc-spaces/${requireSpaceId(spaceId)}/${action}`,
    body: { agentId: actorId },
    accessToken: options.token,
    signal: options.signal,
  });
}

/** Invite = create a member row; add-editor also upgrades an existing member to editor. */
export const inviteSpaceAgent = (spaceId: string, agentId: string, options: RequestOptions) =>
  memberAction(spaceId, 'invite-agent', agentId, options);

export const removeSpaceMember = (spaceId: string, actorId: string, options: RequestOptions) =>
  memberAction(spaceId, 'uninvite-agent', actorId, options);

export const promoteSpaceEditor = (spaceId: string, agentId: string, options: RequestOptions) =>
  memberAction(spaceId, 'add-editor', agentId, options);

/** Server semantics: demote editor → member, never delete the row. */
export const demoteSpaceEditor = (spaceId: string, actorId: string, options: RequestOptions) =>
  memberAction(spaceId, 'remove-editor', actorId, options);

export async function transferSpaceCreator(
  spaceId: string,
  newCreatorId: string,
  options: RequestOptions,
) {
  const raw = requireRecord(
    await httpRequest({
      method: 'POST',
      path: `/doc-spaces/${requireSpaceId(spaceId)}/transfer-creator`,
      body: { newCreatorId },
      accessToken: options.token,
      signal: options.signal,
    }),
    uiText('common.documentSpace'),
  );
  return spaceFields.string(raw, 'id');
}

/* ── Batch upload ─────────────────────────────────────────────── */

export type BatchUploadInput = Required<
  Pick<UpsertDocInput, 'path' | 'content' | 'clientRequestId'>
> &
  ({ writeMode: 'create'; title: string } | { writeMode: 'content'; expectedContentHash: string });
export type BatchUploadItemResult = Pick<BatchUpsertItemResult, 'path' | 'status' | 'id' | 'error'>;

export async function batchUploadDocs(
  spaceId: string,
  docs: BatchUploadInput[],
  options: RequestOptions,
): Promise<BatchUploadItemResult[]> {
  const raw = requireRecord(
    await httpRequest({
      method: 'PUT',
      path: `/doc-spaces/${requireSpaceId(spaceId)}/docs/batch`,
      body: { docs },
      accessToken: options.token,
      signal: options.signal,
    }),
    uiText('docs.bulkUpload'),
  );
  // 逐项独立事务。回执不是完整有序的一一映射时，不能把缺席、错位的项当成成功。
  const fields = fieldsFor(() => uiText('docs.bulkUpload'));
  if (!Array.isArray(raw.results) || raw.results.length !== docs.length) {
    throw fields.invalid(uiText('docs.uploadCountMismatch'));
  }
  return raw.results.map((item, index) => {
    const at = `results[${index}]`;
    const record = requireRecord(item, uiText('docs.bulkUpload'), at);
    const path = fields.string(record, 'path', at + '.path');
    if (path !== docs[index].path) throw fields.invalid(uiText('docs.pathMismatch', { value: at }));
    const status = record.status;
    if (status === 'failed') {
      const error = requireRecord(record.error, uiText('docs.bulkUpload'), at + '.error');
      return {
        path,
        status,
        error: {
          message: fields.string(error, 'message', at + '.error.message'),
          code: error.code == null ? undefined : fields.count(error, 'code', at + '.error.code'),
        },
      };
    }
    if (status !== 'created' && status !== 'updated' && status !== 'unchanged') {
      throw fields.invalid(uiText('docs.unknownStatus', { value: at }));
    }
    return { path, status, id: fields.string(record, 'id', at + '.id') };
  });
}

/* ── Transfer jobs ────────────────────────────────────────────── */

export async function listTransferJobs(spaceId: string, options: RequestOptions) {
  const raw = requireRecord(
    await get(`/doc-spaces/${requireSpaceId(spaceId)}/transfers`, options),
    uiText('docs.transferJobs'),
  );
  if (!Array.isArray(raw.items)) throw transferFields.invalid(uiText('common.invalidItems'));
  return raw.items.map(parseTransfer);
}

export async function readTransferJob(spaceId: string, jobId: string, options: RequestOptions) {
  return parseTransfer(
    await get(`/doc-spaces/${requireSpaceId(spaceId)}/transfers/${jobId}`, options),
  );
}

export async function createTransferExport(
  spaceId: string,
  clientRequestId: string,
  options: RequestOptions,
) {
  return parseTransfer(
    await httpRequest({
      method: 'POST',
      path: `/doc-spaces/${requireSpaceId(spaceId)}/transfers/exports`,
      body: { clientRequestId },
      accessToken: options.token,
      signal: options.signal,
    }),
  );
}

export async function createTransferImport(
  spaceId: string,
  input: { clientRequestId: string; fileName: string; sizeBytes: number },
  options: RequestOptions,
) {
  return parseTransfer(
    await httpRequest({
      method: 'POST',
      path: `/doc-spaces/${requireSpaceId(spaceId)}/transfers/imports`,
      body: input,
      accessToken: options.token,
      signal: options.signal,
    }),
  );
}

export async function uploadTransferPart(
  spaceId: string,
  jobId: string,
  partIndex: number,
  part: Blob,
  options: RequestOptions,
) {
  return parseTransfer(
    await httpUploadBlob({
      path: `/doc-spaces/${requireSpaceId(spaceId)}/transfers/${jobId}/parts/${partIndex}`,
      body: part,
      accessToken: options.token,
      signal: options.signal,
      timeoutMs: 0,
    }),
  );
}

export async function completeTransferUpload(
  spaceId: string,
  jobId: string,
  options: RequestOptions,
) {
  return parseTransfer(
    await httpRequest({
      method: 'POST',
      path: `/doc-spaces/${requireSpaceId(spaceId)}/transfers/${jobId}/upload-complete`,
      body: {},
      accessToken: options.token,
      signal: options.signal,
    }),
  );
}

export async function confirmTransfer(
  spaceId: string,
  jobId: string,
  overwriteSpaceMeta: boolean,
  options: RequestOptions,
) {
  return parseTransfer(
    await httpRequest({
      method: 'POST',
      path: `/doc-spaces/${requireSpaceId(spaceId)}/transfers/${jobId}/confirm`,
      body: { overwriteSpaceMeta },
      accessToken: options.token,
      signal: options.signal,
    }),
  );
}

export async function retryTransfer(
  spaceId: string,
  jobId: string,
  kind: 'export' | 'import',
  options: RequestOptions,
) {
  const path = `/doc-spaces/${requireSpaceId(spaceId)}/transfers/${kind === 'export' ? 'exports' : 'imports'}/${jobId}/retry`;
  return parseTransfer(
    await httpRequest({
      method: 'POST',
      path,
      body: {},
      accessToken: options.token,
      signal: options.signal,
    }),
  );
}

export function downloadTransferFile(spaceId: string, jobId: string, options: RequestOptions) {
  return httpReadBlob({
    path: `/doc-spaces/${requireSpaceId(spaceId)}/transfers/${jobId}/content`,
    accessToken: options.token,
    signal: options.signal,
  });
}

/** The transfer drawer only needs the file name header value; the caller triggers the download. */
export function transferFileName(job: TransferJob) {
  if (job.kind === 'export') return `docspace-${job.spaceId.slice(0, 8)}.zip`;
  return job.fileName ?? 'docspace-import.zip';
}

export type { DocSpaceTransferSummary };
