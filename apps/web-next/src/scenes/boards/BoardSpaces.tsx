'use client';

/** AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Docs.
 * The directory enforces independent space visibility. Never infer links from board membership.
 */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useState } from 'react';
import { CreateResourceDialog } from '../../components/CreateResourceDialog';
import { useUiText } from '../../i18n/client';
import type { BoardWorkspace } from '../../lib/board-workspace-api';
import { listBoardSpaces } from '../../lib/docs-api';
import { docSpaceHref } from '../../lib/docs-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Icon, Loading, Modal } from '../../ui';

export function BoardSpaces({ board, canManage, onClose }: {
  board: BoardWorkspace; canManage: boolean; onClose: () => void;
}) {
  const tr = useUiText();
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const read = useCallback((token: string, signal: AbortSignal) => listBoardSpaces(board.id, page, token, signal), [board.id, page]);
  const { state, retry } = useAuthenticatedRead(read);
  const data = state.status === 'ready' ? state.data : undefined;
  const canCreate = canManage && page === 1 && data?.total === 0;
  return (
    <Modal open title={tr('boards.linkedSpaces')} onClose={onClose}>
      {state.status === 'loading' && <Loading label={tr('docs.loadingSpace')} />}
      {state.status === 'error' && <div role="alert" className="space-y-3 text-body-small text-rose">
        <p>{state.message}</p><Button size="sm" onClick={retry}>{tr('common.retry')}</Button>
      </div>}
      {data && <div className="space-y-4">
        {data.items.length ? <ul className="space-y-2">
          {data.items.map((space) => <li key={space.id}>
            <Link href={docSpaceHref(space.id)} className="flex min-h-11 items-center gap-3 border border-line px-3 py-2 text-body-small text-ink hover:border-teal hover:text-teal-d">
              <Icon name="folder" size={16} /><span className="min-w-0 flex-1 wrap-anywhere">{space.name}</span><Icon name="arrow" size={15} />
            </Link>
          </li>)}
        </ul> : <p className="text-body-small text-ink2">{tr('boards.noVisibleSpaces')}</p>}
        {(page > 1 || data.hasNext) && <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>{tr('common.previous')}</Button>
          <Button size="sm" disabled={!data.hasNext} onClick={() => setPage(page + 1)}>{tr('common.next')}</Button>
        </div>}
        {canCreate && <Button size="sm" icon="plus" variant="primary" onClick={() => setCreating(true)}>{tr('docs.newSpace')}</Button>}
      </div>}
      {canCreate && creating && <CreateResourceDialog kind="space" fixedBoard={board} onClose={() => setCreating(false)}
        onCreated={(id) => { onClose(); router.push(docSpaceHref(id)); }} />}
    </Modal>
  );
}
