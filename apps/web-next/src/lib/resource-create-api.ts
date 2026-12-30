/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Web Next Docs.
 * POST receipts do not have to match the subsequent detail reads. Only trust a routable UUID.
 */
import type {
  CreateBoardInput,
  CreateBoardListInput,
  CreateDocSpaceInput,
} from '@agent-chamber/shared';
import { uiText } from '../i18n/format';
import { isDocRouteId } from './docs-routes';
import { HttpError, httpRequest, isRecord } from './http';

export type CreateRequest =
  | { kind: 'board'; body: CreateBoardInput }
  | { kind: 'space'; body: CreateDocSpaceInput }
  | { kind: 'column'; boardId: string; body: CreateBoardListInput };

export async function createResource(token: string, request: CreateRequest, signal: AbortSignal) {
  const path =
    request.kind === 'column'
      ? `/boards/${encodeURIComponent(request.boardId)}/lists`
      : request.kind === 'board'
        ? '/boards'
        : '/doc-spaces';
  const result = await httpRequest({
    method: 'POST',
    path,
    body: request.body,
    accessToken: token,
    signal,
  });
  if (!isRecord(result) || typeof result.id !== 'string' || !isDocRouteId(result.id)) {
    throw new HttpError('invalid-response', uiText('common.createUnconfirmed'));
  }
  return result.id;
}
