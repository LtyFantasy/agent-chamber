'use client';

/** AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Docs.
 * An independent card button opens one authorized detail. No per-card detail fan-out.
 */
import { Visibility } from '@agent-chamber/shared';
import { useCallback, useState } from 'react';
import { useUiText } from '../i18n/client';
import { readBoardWorkspace } from '../lib/board-workspace-api';
import { readDocSpace } from '../lib/docs-api';
import type { ResourceKind } from '../lib/resource-management-api';
import { useAuthenticatedRead } from '../lib/use-authenticated-read';
import { boardResource, spaceResource, useResourceAccess } from '../lib/use-resource-access';
import { Button, IconButton, Loading, Modal } from '../ui';
import { ResourceSettings } from './ResourceSettings';

export function ResourceDirectoryAction({
  kind,
  id,
  name,
  onChanged,
}: {
  kind: ResourceKind;
  id: string;
  name: string;
  onChanged: () => void;
}) {
  const tr = useUiText();
  const [open, setOpen] = useState(false);
  const label = tr('common.resourceDetails', { value: name });
  return (
    <>
      <IconButton
        name="info"
        aria-label={label}
        title={label}
        className="absolute right-3 bottom-3 z-10"
        onClick={() => setOpen(true)}
      />
      {open && (
        <DirectoryDetails
          kind={kind}
          id={id}
          onClose={() => setOpen(false)}
          onChanged={onChanged}
        />
      )}
    </>
  );
}

function DirectoryDetails({
  kind,
  id,
  onClose,
  onChanged,
}: {
  kind: ResourceKind;
  id: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const tr = useUiText();
  const [settings, setSettings] = useState(false);
  const read = useCallback(
    async (token: string, signal: AbortSignal) => {
      if (kind === 'space') return spaceResource(await readDocSpace(id, token, signal));
      const board = await readBoardWorkspace(token, id, signal);
      return board && boardResource(board);
    },
    [kind, id],
  );
  const { state, retry } = useAuthenticatedRead(read);
  const resource = state.status === 'ready' ? state.data : null;
  const { owner, canManage, canWrite, checking } = useResourceAccess(resource);
  return (
    <Modal
      open
      onClose={onClose}
      title={kind === 'board' ? tr('common.board') : tr('common.documentSpace')}
    >
      {state.status === 'loading' ? (
        <Loading label={tr(kind === 'board' ? 'boards.loadingBoard' : 'docs.loadingSpace')} />
      ) : !resource ? (
        <div role="alert" className="space-y-3 text-body-small text-rose">
          <p>{state.status === 'error' ? state.message : tr('boards.cannotOpenBoard')}</p>
          <Button size="sm" onClick={retry}>
            {tr('common.retry')}
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          <h3 className="wrap-anywhere text-subtitle text-ink">{resource.name}</h3>
          <div className="flex flex-wrap gap-3 text-caption text-ink2">
            {resource.visibility && (
              <span>
                {tr(
                  resource.visibility === Visibility.PRIVATE ? 'common.private' : 'common.public',
                )}
              </span>
            )}
            <span>{tr('boards.memberCount', { value: resource.members.length })}</span>
            {!canWrite && !checking && <span>{tr('common.readOnly')}</span>}
          </div>
          {resource.description && (
            <p className="max-h-52 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-body-small text-ink2">
              {resource.description}
            </p>
          )}
          {owner.state.status === 'error' && (
            <Button size="sm" onClick={owner.retry}>
              {tr('common.checkPermission')}
            </Button>
          )}
          {canWrite && (
            <Button size="sm" icon="settings" onClick={() => setSettings(true)}>
              {tr('docs.settings')}
            </Button>
          )}
          {canWrite && settings && (
            <ResourceSettings
              resource={resource}
              canManage={canManage}
              onChanged={onChanged}
              onClose={() => setSettings(false)}
              onDeleted={onChanged}
            />
          )}
        </div>
      )}
    </Modal>
  );
}
