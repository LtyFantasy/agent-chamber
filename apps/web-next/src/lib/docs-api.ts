/**
 * AGENT-CODE-HOOK | Web Next DocSpace 数据通道
 * 权威文档：DocSpace Agent Chamber / docs/frontend/frontend-architecture.md 的 Web Next DocSpace 节。
 * DocSpaceScene 先鉴权读取路由空间，再以 outline-only 门控文档归属。写请求绑定不可变快照、
 * contentHash 与稳定幂等键；附件 docId 只在 query。403/404 以外的权限探测失败不得转成授权。
 */
import { uiText } from '../i18n/format';
import {
  type AgentDetail,
  type DocBacklinks,
  type DocBatchSectionsResult,
  type DocDetail,
  type DocFullContent,
  type DocSearchResponse,
  type DocSpaceDetail,
  type DocSpaceSummary,
  type DocSummary,
  type DocTreeResponse,
  type DocVersionDetail,
  type DocVersionSummary,
  type PaginatedResponse,
  type DocWriteMode,
  type UpsertDocResult,
} from '@agent-chamber/shared';
import { HttpError, httpReadBlob, httpRequest } from './http';
import { isDocRouteId, type DocBrowseQuery } from './docs-routes';

export const DOC_SPACE_PAGE_SIZE = 12;
export const DOC_BROWSE_PAGE_SIZE = 24;
export const DOC_SEARCH_LIMIT = 20;

function get<T>(path: string, accessToken: string, signal: AbortSignal) {
  return httpRequest({ method: 'GET', path, accessToken, signal }) as Promise<T>;
}

function missing(): never {
  throw new HttpError('http', uiText('docs.documentOrSpaceMissing'), 404);
}

function requireRouteId(id: string) {
  if (!isDocRouteId(id)) missing();
  return id.toLowerCase();
}

export function listReadableSpaces(page: number, token: string, signal: AbortSignal) {
  return get<PaginatedResponse<DocSpaceSummary>>(
    `/doc-spaces?page=${page}&pageSize=${DOC_SPACE_PAGE_SIZE}`,
    token,
    signal,
  );
}

/** A failed or malformed lookup must never present the board as unbound. */
export async function listBoardSpaces(
  boardId: string,
  page: number,
  token: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({
    boardId: requireRouteId(boardId),
    page: String(page),
    pageSize: String(DOC_SPACE_PAGE_SIZE),
  });
  const result = await get<PaginatedResponse<DocSpaceSummary>>(
    '/doc-spaces?' + params,
    token,
    signal,
  );
  if (
    !Array.isArray(result?.items) ||
    result.page !== page ||
    typeof result.hasNext !== 'boolean' ||
    !Number.isSafeInteger(result.total) ||
    result.total < result.items.length ||
    (page === 1 && !result.items.length && (result.total !== 0 || result.hasNext)) ||
    result.items.some(
      (item) =>
        item?.boardId !== boardId ||
        !isDocRouteId(item.id) ||
        typeof item.name !== 'string' ||
        !item.name,
    )
  ) {
    throw new HttpError('invalid-response', uiText('docs.linkOptionsFailed'));
  }
  return result;
}

export async function readDocSpace(spaceId: string, token: string, signal: AbortSignal) {
  const id = requireRouteId(spaceId);
  const space = await get<DocSpaceDetail>(`/doc-spaces/${id}`, token, signal);
  if (space?.id !== id) missing();
  return space;
}

/** The global metadata read is qualified against the already-authorized space before exposing any document view. */
export async function readSpaceDocument(
  spaceId: string,
  docId: string,
  token: string,
  signal: AbortSignal,
) {
  const id = requireRouteId(docId);
  const doc = await get<DocDetail>(`/docs/${id}?maxFullTokens=0`, token, signal);
  if (doc?.id !== id || doc.spaceId !== spaceId) missing();
  return doc;
}

function spaceDocsPath(space: DocSpaceDetail) {
  return `/doc-spaces/${space.id}/docs`;
}

export function readDocTree(
  space: DocSpaceDetail,
  query: Pick<DocBrowseQuery, 'folder' | 'foldersPage' | 'docsPage'>,
  token: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({
    prefix: query.folder,
    // 子目录按最近更新排序。直挂文档由服务端保持路径顺序，两个偏移量独立。
    sort: 'recent',
    foldersLimit: String(DOC_BROWSE_PAGE_SIZE),
    foldersOffset: String((query.foldersPage - 1) * DOC_BROWSE_PAGE_SIZE),
    docsLimit: String(DOC_BROWSE_PAGE_SIZE),
    docsOffset: String((query.docsPage - 1) * DOC_BROWSE_PAGE_SIZE),
  });
  return get<DocTreeResponse>(`${spaceDocsPath(space)}/tree?${params}`, token, signal);
}

export async function listSpaceDocuments(
  space: DocSpaceDetail,
  filter: { category?: string; q?: string; page: number },
  token: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({
    page: String(filter.page),
    pageSize: String(DOC_BROWSE_PAGE_SIZE),
  });
  if (filter.category) params.set('category', filter.category);
  if (filter.q) params.set('q', filter.q);
  const result = await get<PaginatedResponse<DocSummary>>(
    `${spaceDocsPath(space)}?${params}`,
    token,
    signal,
  );
  return { ...result, items: result.items.filter((doc) => doc.spaceId === space.id) };
}

export function searchSpaceSections(
  space: DocSpaceDetail,
  query: string,
  token: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ q: query, limit: String(DOC_SEARCH_LIMIT) });
  return get<DocSearchResponse>(`/doc-spaces/${space.id}/search?${params}`, token, signal);
}

export async function findSpaceDocumentByPath(
  spaceId: string,
  path: string,
  token: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ path });
  const docs = await get<PaginatedResponse<DocSummary>>(
    `/doc-spaces/${spaceId}/docs?${params}`,
    token,
    signal,
  );
  return docs.items.find((doc) => doc.spaceId === spaceId && doc.path === path) ?? null;
}

export async function readDocContent(doc: DocDetail, token: string, signal: AbortSignal) {
  const content = await get<DocFullContent>(`/docs/${doc.id}/content`, token, signal);
  if (content?.docId !== doc.id || typeof content.content !== 'string') {
    throw new HttpError('invalid-response', uiText('docs.invalidContent'));
  }
  return content.content;
}

/** Full-fidelity source includes the first H1 and is therefore the only safe edit/copy source. */
export async function readFullDocContent(docId: string, token: string, signal: AbortSignal) {
  const id = requireRouteId(docId);
  const content = await get<DocFullContent>(`/docs/${id}/content?full=true`, token, signal);
  if (content?.docId !== id || typeof content.content !== 'string') {
    throw new HttpError('invalid-response', uiText('docs.invalidFullContent'));
  }
  return content;
}

export interface SaveDocInput {
  /** 创建使用路径不存在前提，编辑只能更新正文。 */
  writeMode: DocWriteMode;
  path: string;
  content: string;
  /** Captured from the DocDetail that opened an existing-document edit session. */
  expectedContentHash?: string;
  /** Stable across auth/network retries of the same unchanged draft. */
  clientRequestId: string;
}

/** 显式传递写入条件。正文编辑由服务器在锁内继承元数据。 */
export async function saveSpaceDocument(
  spaceId: string,
  input: SaveDocInput,
  token: string,
  signal: AbortSignal,
) {
  const id = requireRouteId(spaceId);
  const result = (await httpRequest({
    method: 'PUT',
    path: `/doc-spaces/${id}/docs`,
    body: input,
    accessToken: token,
    signal,
  })) as UpsertDocResult;
  if (!isDocRouteId(result?.id) || typeof result.path !== 'string') {
    throw new HttpError('invalid-response', uiText('docs.invalidSaveResult'));
  }
  return result;
}

/** Only a confirmed id+ownerId pair grants creator proxy access; absence is not ownership. */
export async function readCreatorOwnerProxy(
  creatorId: string,
  userId: string,
  token: string,
  signal: AbortSignal,
) {
  const id = requireRouteId(creatorId);
  try {
    const agent = await get<AgentDetail>(`/agents/${id}`, token, signal);
    return agent?.id === id && agent.ownerId === userId;
  } catch (error) {
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return false;
    throw error;
  }
}

export interface UploadedDocImage {
  originalName: string;
  contentUrl: string;
}

/** The sole multipart boundary remains httpRequest so browser-generated boundaries and auth retry stay consistent. */
export async function uploadDocImage(
  docId: string,
  file: File,
  token: string,
  signal: AbortSignal,
) {
  const id = requireRouteId(docId);
  const body = new FormData();
  body.append('file', file);
  const result = (await httpRequest({
    method: 'POST',
    path: `/attachments?docId=${encodeURIComponent(id)}`,
    body,
    accessToken: token,
    signal,
  })) as UploadedDocImage;
  if (typeof result?.originalName !== 'string' || typeof result.contentUrl !== 'string') {
    throw new HttpError('invalid-response', uiText('docs.invalidImageResult'));
  }
  return result;
}

export async function readDiagramSnapshot(
  doc: DocDetail,
  token: string,
  signal: AbortSignal,
  lang: 'zh-CN' | 'en',
) {
  const snapshot = await httpReadBlob({
    path: `/docs/${doc.id}/diagram.html?lang=${lang}`,
    accessToken: token,
    signal,
  });
  if (snapshot.type.split(';')[0] !== 'text/html')
    throw new HttpError('invalid-response', uiText('docs.invalidDiagram'));
  return snapshot.text();
}

export function readDocBacklinks(doc: DocDetail, token: string, signal: AbortSignal) {
  return get<DocBacklinks>(`/docs/${doc.id}/backlinks`, token, signal);
}

export function readDocVersions(doc: DocDetail, token: string, signal: AbortSignal) {
  return get<DocVersionSummary[]>(`/docs/${doc.id}/versions`, token, signal);
}

/** Version details are large and intentionally fetched only after an explicit selection. */
export async function readDocVersion(
  doc: DocDetail,
  version: number,
  token: string,
  signal: AbortSignal,
) {
  const detail = await get<DocVersionDetail>(`/docs/${doc.id}/versions/${version}`, token, signal);
  if (detail?.version !== version || typeof detail.content !== 'string') {
    throw new HttpError('invalid-response', uiText('docs.invalidVersionDetails'));
  }
  return detail;
}

/** The outline omits continuation flags. Request them only for repeated adjacent heading paths. */
export async function readDocContinuationFlags(
  doc: DocDetail,
  positions: number[],
  token: string,
  signal: AbortSignal,
) {
  const flags = new Map<number, boolean>();
  for (let index = 0; index < positions.length; index += 100) {
    const batch = positions.slice(index, index + 100);
    const result = await get<DocBatchSectionsResult>(
      `/docs/${doc.id}/sections?positions=${batch.join(',')}`,
      token,
      signal,
    );
    if (result?.docId !== doc.id)
      throw new HttpError('invalid-response', uiText('docs.invalidSection'));
    for (const section of result.sections) {
      if (typeof section.isContinuation === 'boolean')
        flags.set(section.position, section.isContinuation);
    }
  }
  return flags;
}
