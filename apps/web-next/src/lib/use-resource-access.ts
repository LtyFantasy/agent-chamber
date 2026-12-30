'use client';

/** AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Docs.
 * Resource roles belong to the detail endpoint. Directory summaries cannot prove membership.
 */
import { useCallback } from 'react';
import { UserRole, type DocSpaceDetail } from '@agent-chamber/shared';
import { useAuth } from '../components/auth/AuthProvider';
import type { BoardWorkspace } from './board-workspace-api';
import { readCreatorOwnerProxy } from './docs-api';
import { useAuthenticatedRead } from './use-authenticated-read';

/** Adapt the two detail projections once for shared access checks and member rows. */
export function boardResource(board: BoardWorkspace) {
  return {
    ...board,
    kind: 'board' as const,
    members: board.members.map(({ id, name, type, role, deletedAt }) => ({
      actorId: id,
      actorName: name,
      actorType: type,
      role,
      deletedAt,
    })),
  };
}

export function spaceResource(space: DocSpaceDetail) {
  return { ...space, kind: 'space' as const, members: space.members ?? [] };
}

export type ResourceDetail = ReturnType<typeof boardResource> | ReturnType<typeof spaceResource>;

export function useResourceAccess(resource: ResourceDetail | null) {
  const { user } = useAuth();
  const creatorId = resource?.creatorId;
  const directManager = Boolean(
    resource && user && (user.role === UserRole.ADMIN || creatorId === user.id),
  );
  const creator = resource?.members.find((member) => member.actorId === creatorId);
  const creatorType =
    (resource?.kind === 'board' ? resource.creatorType : undefined) ?? creator?.actorType;
  // Even a direct editor may own the creator Agent. Only a confirmed owner gets structural rights.
  const needsProxy =
    user &&
    !directManager &&
    creatorId &&
    !creator?.deletedAt &&
    (!creatorType || creatorType === 'agent');
  const readOwner = useCallback(
    (token: string, signal: AbortSignal) =>
      readCreatorOwnerProxy(creatorId ?? '', user?.id ?? '', token, signal),
    [creatorId, user?.id],
  );
  const owner = useAuthenticatedRead(needsProxy ? readOwner : null);
  const canManage = directManager || (owner.state.status === 'ready' && owner.state.data);
  const canWrite =
    canManage ||
    Boolean(
      user &&
      resource?.members.some(
        (member) =>
          member.actorId === user.id &&
          !member.deletedAt &&
          member.role === 'editor' &&
          (member.actorType === 'human' ||
            (resource.kind === 'space' && member.actorType === undefined)),
      ),
    );
  return {
    canManage,
    canWrite,
    owner,
    checking: Boolean(needsProxy && owner.state.status === 'loading'),
  };
}
