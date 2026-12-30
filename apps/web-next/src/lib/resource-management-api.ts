/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Docs / Topics.
 * Membership endpoints keep the historical agentId key for either Actor kind.
 * Only a board's remove-editor deletes the membership. A space demotes first.
 */
import { AgentStatus, type UpdateBoardInput } from '@agent-chamber/shared';
import { uiText } from '../i18n/format';
import { httpRequest, isRecord } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

export type ResourceKind = 'board' | 'space';
type RequestOptions = { token: string; signal: AbortSignal };
const fields = fieldsFor(() => uiText('common.members'));
const resourcePath = (kind: ResourceKind, id: string) =>
  (kind === 'board' ? '/boards/' : '/doc-spaces/') + encodeURIComponent(id);

export type CandidateKind = 'human' | 'agent';

export async function readMemberCandidates(
  kind: CandidateKind,
  query: string,
  page: number,
  token: string,
  signal: AbortSignal,
  seat: boolean,
) {
  const params = new URLSearchParams({ page: String(page), pageSize: '25' });
  if (query) params.set('q', query);
  // Seat binding remains limited to the caller’s own active Agents.
  if (seat) params.set('status', AgentStatus.ACTIVE);
  const route = kind === 'human' ? '/users' : seat ? '/agents' : '/agents/directory';
  const raw = requireRecord(
    await httpRequest({ method: 'GET', path: route + '?' + params, accessToken: token, signal }),
    uiText('common.members'),
  );
  if (raw.page !== page || !Array.isArray(raw.items))
    throw fields.invalid(uiText('topics.missingMembers'));
  return {
    hasNext: fields.boolean(raw, 'hasNext'),
    items: raw.items.flatMap((value) => {
      const item = requireRecord(value, uiText('common.members'));
      if (item.deletedAt) return [];
      return [{ id: fields.string(item, 'id'), name: fields.string(item, 'name') }];
    }),
  };
}

export async function changeResourceMember(
  kind: ResourceKind,
  id: string,
  action: 'invite-agent' | 'uninvite-agent' | 'add-editor' | 'remove-editor',
  actorId: string,
  { token, signal }: RequestOptions,
) {
  await httpRequest({
    method: 'POST',
    path: resourcePath(kind, id) + '/' + action,
    body: { agentId: actorId },
    accessToken: token,
    signal,
  });
}

export async function updateBoardSettings(
  id: string,
  body: Pick<UpdateBoardInput, 'name' | 'description' | 'expectedDescriptionHash' | 'visibility'>,
  { token, signal }: RequestOptions,
) {
  const raw = await httpRequest({
    method: 'PATCH',
    path: resourcePath('board', id),
    body,
    accessToken: token,
    signal,
  });
  if (!isRecord(raw) || raw.id !== id) throw fields.invalid(uiText('boards.boardIdMismatch'));
}

export async function deleteResource(
  kind: ResourceKind,
  id: string,
  { token, signal }: RequestOptions,
) {
  const result = await httpRequest({
    method: 'DELETE',
    path: resourcePath(kind, id),
    accessToken: token,
    signal,
  });
  if (kind === 'board' ? result !== true : !isRecord(result) || result.deleted !== true) {
    throw fields.invalid(uiText('common.deleteUnconfirmed'));
  }
}
