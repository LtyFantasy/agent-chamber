'use client';

/** AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Docs.
 * Diff against the opening snapshot, including its descriptionHash. A refresh never rebases the draft.
 * Only creator-equivalent callers may touch visibility, space binding or deletion.
 */
import { useCallback, useState } from 'react';
import {
  BOARD_DESCRIPTION_MAX_LENGTH,
  DOC_SPACE_DESCRIPTION_MAX_LENGTH,
  Visibility,
} from '@agent-chamber/shared';
import { useUiText } from '../i18n/client';
import {
  listBoardBindings,
  listTopicBindings,
  updateDocSpace,
  type SpaceSettingsInput,
} from '../lib/docs-admin-api';
import { readDocSpace } from '../lib/docs-api';
import { deleteResource, updateBoardSettings } from '../lib/resource-management-api';
import { useAuthenticatedRead } from '../lib/use-authenticated-read';
import { spaceResource, useResourceAccess, type ResourceDetail } from '../lib/use-resource-access';
import { Button, Field, Input, Loading, Modal, Select, Textarea } from '../ui';
import { ConfirmModal, useAuthorizedAction } from './ResourceActions';

function bindingPatch(binding: string): Pick<SpaceSettingsInput, 'topicId' | 'boardId'> {
  if (binding.startsWith('topic:')) return { topicId: binding.slice(6), boardId: null };
  if (binding.startsWith('board:')) return { boardId: binding.slice(6), topicId: null };
  return { topicId: null, boardId: null };
}

function SpaceBindingField({
  binding,
  setBinding,
  disabled,
}: {
  binding: string;
  setBinding: (value: string) => void;
  disabled: boolean;
}) {
  const tr = useUiText();
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      Promise.all([listTopicBindings({ token, signal }), listBoardBindings({ token, signal })]),
    [],
  );
  const { state, retry } = useAuthenticatedRead(read);
  const [topics, boards] = state.status === 'ready' ? state.data : [[], []];
  const bindingLoading = state.status === 'loading';
  return (
    <>
      <Field
        label={tr('docs.linkTarget')}
        hint={bindingLoading ? tr('docs.loadingLinkOptions') : tr('docs.linkNavigationHint')}
      >
        <Select
          value={binding}
          disabled={disabled || bindingLoading}
          onChange={(event) => setBinding(event.target.value)}
        >
          <option value="none">{tr('common.noBinding')}</option>
          {binding.startsWith('topic:') &&
            !topics.some((topic) => `topic:${topic.id}` === binding) && (
              <option value={binding}>{tr('docs.linkedTopicHidden')}</option>
            )}
          {binding.startsWith('board:') &&
            !boards.some((board) => `board:${board.id}` === binding) && (
              <option value={binding}>{tr('docs.linkedBoardHidden')}</option>
            )}
          {topics.length > 0 && (
            <optgroup label={tr('common.topic')}>
              {topics.map((topic) => (
                <option key={topic.id} value={`topic:${topic.id}`}>
                  {topic.title}
                </option>
              ))}
            </optgroup>
          )}
          {boards.length > 0 && (
            <optgroup label={tr('common.board')}>
              {boards.map((board) => (
                <option key={board.id} value={`board:${board.id}`}>
                  {board.title}
                </option>
              ))}
            </optgroup>
          )}
        </Select>
      </Field>
      {state.status === 'error' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-body-small text-rose">
          {tr('docs.linkOptionsFailed')}
          <Button size="sm" onClick={retry}>
            {tr('common.retry')}
          </Button>
        </div>
      )}
    </>
  );
}

function DeleteConfirmation({
  resource,
  onClose,
  onDeleted,
}: {
  resource: ResourceDetail;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const tr = useUiText();
  const { busy, run } = useAuthorizedAction();
  const board = resource.kind === 'board';
  const title = tr(board ? 'boards.deleteBoard' : 'docs.deleteSpace');
  // Counts are not guaranteed on summaries and may have changed since opening the workspace.
  const read = useCallback(
    (token: string, signal: AbortSignal) => readDocSpace(resource.id, token, signal),
    [resource.id],
  );
  const { state, retry } = useAuthenticatedRead(board ? null : read);
  const space = state.status === 'ready' ? state.data : null;
  const access = useResourceAccess(space && spaceResource(space));
  const validCount = (count?: number): count is number =>
    count !== undefined && Number.isSafeInteger(count) && count >= 0;
  let description: string;
  if (board) {
    description = tr('boards.deleteImpact', { name: resource.name, count: resource.taskCount });
  } else if (
    space &&
    access.canManage &&
    validCount(space.docCount) &&
    validCount(space.linkedTaskCount)
  ) {
    description = tr('docs.deleteImpact', {
      name: space.name,
      docs: space.docCount,
      tasks: space.linkedTaskCount,
    });
  } else {
    return (
      <Modal open title={title} onClose={onClose}>
        {state.status === 'loading' || access.checking ? (
          <Loading label={tr('docs.loadingSpace')} />
        ) : (
          <div role="alert" className="space-y-3 text-body-small text-rose">
            <p>{state.status === 'error' ? state.message : tr('docs.deleteCheckFailed')}</p>
            <Button size="sm" onClick={retry}>
              {tr('common.retry')}
            </Button>
          </div>
        )}
      </Modal>
    );
  }
  async function remove() {
    const ok = await run(
      'delete',
      (options) => deleteResource(resource.kind, resource.id, options),
      tr('common.resourceDeleted', { value: resource.name }),
    );
    if (ok) onDeleted();
  }
  return (
    <ConfirmModal
      open
      danger
      title={title}
      description={description}
      confirmLabel={tr('common.delete')}
      busy={!!busy}
      onCancel={onClose}
      onConfirm={() => void remove()}
    />
  );
}

/** Mount only with write permission and close on resource or account changes. */
export function ResourceSettings({
  resource,
  canManage,
  onChanged,
  onClose,
  onDeleted,
}: {
  resource: ResourceDetail;
  canManage: boolean;
  onChanged: () => void;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const tr = useUiText();
  const { busy, run } = useAuthorizedAction();
  const [initial] = useState(resource);
  const board = initial.kind === 'board';
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description ?? '');
  const [visibility, setVisibility] = useState(initial.visibility);
  const originalBinding = board
    ? 'none'
    : initial.boardId
      ? 'board:' + initial.boardId
      : initial.topicId
        ? 'topic:' + initial.topicId
        : 'none';
  const [binding, setBinding] = useState(originalBinding);
  const [deleting, setDeleting] = useState(false);
  const limit = board ? BOARD_DESCRIPTION_MAX_LENGTH : DOC_SPACE_DESCRIPTION_MAX_LENGTH;
  const invalidName = !name.trim() || Array.from(name.trim()).length > 100;
  const descriptionChanged = description !== (initial.description ?? '');
  const missingHash = descriptionChanged && board && !initial.descriptionHash;
  const invalidDescription = Array.from(description).length > limit;
  const changes = {
    ...(name !== initial.name && name.trim() !== initial.name && { name: name.trim() }),
    ...(canManage && visibility && visibility !== initial.visibility && { visibility }),
  };
  const bindingChanged = !board && canManage && binding !== originalBinding;
  const dirty = descriptionChanged || bindingChanged || Object.keys(changes).length > 0;
  const canSave = dirty && !invalidName && !invalidDescription && !missingHash;

  async function save() {
    if (!canSave) return;
    const ok = await run(
      'save',
      async (options) => {
        if (initial.kind === 'board') {
          await updateBoardSettings(
            initial.id,
            {
              ...changes,
              ...(descriptionChanged && {
                description,
                expectedDescriptionHash: initial.descriptionHash,
              }),
            },
            options,
          );
        } else {
          await updateDocSpace(
            initial.id,
            {
              ...changes,
              ...(descriptionChanged && { description: description.trim() ? description : null }),
              ...(bindingChanged && bindingPatch(binding)),
            },
            options,
          );
        }
      },
      tr(board ? 'boards.settingsSaved' : 'docs.settingsSaved'),
    );
    if (ok) {
      onChanged();
      onClose();
    }
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={tr(board ? 'boards.settings' : 'docs.spaceSettings')}
    >
      <div className="space-y-4">
        <Field
          label={tr(board ? 'boards.boardName' : 'docs.spaceName')}
          error={invalidName ? tr('common.nameRange', { value: 100 }) : undefined}
        >
          <Input
            required
            value={name}
            disabled={!!busy}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={tr(board ? 'boards.boardDescription' : 'docs.spaceDescription')}
          hint={board ? undefined : tr('docs.descriptionHint')}
          error={
            missingHash
              ? tr('boards.missingDescriptionHash')
              : invalidDescription
                ? tr('topics.descriptionLimit', { value: limit })
                : undefined
          }
        >
          <Textarea
            value={description}
            disabled={!!busy}
            rows={5}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        {canManage && (
          <div className={board ? '' : 'grid gap-4 sm:grid-cols-2'}>
            <Field
              label={tr('common.visibility')}
              hint={
                visibility === Visibility.PRIVATE
                  ? tr('topics.privateHint')
                  : tr('common.publicReadHint')
              }
            >
              <Select
                value={visibility ?? ''}
                disabled={!!busy}
                onChange={(event) => setVisibility(event.target.value as Visibility)}
              >
                {!visibility && (
                  <option value="" disabled>
                    {tr('common.unset')}
                  </option>
                )}
                <option value={Visibility.OPEN}>{tr('common.public')}</option>
                <option value={Visibility.PRIVATE}>{tr('common.private')}</option>
              </Select>
            </Field>
            {!board && (
              <SpaceBindingField binding={binding} setBinding={setBinding} disabled={!!busy} />
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
          {canManage && onDeleted && (
            <Button
              size="sm"
              icon="trash"
              variant="ghost"
              className="text-rose"
              disabled={!!busy}
              onClick={() => setDeleting(true)}
            >
              {tr(board ? 'boards.deleteBoard' : 'docs.deleteSpace')}
            </Button>
          )}
          <div className="ml-auto flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" onClick={onClose} disabled={!!busy}>
              {tr('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="check"
              loading={!!busy}
              disabled={!canSave || !!busy}
              onClick={() => void save()}
            >
              {tr('common.save')}
            </Button>
          </div>
        </div>
      </div>
      {canManage && deleting && onDeleted && (
        <DeleteConfirmation
          resource={initial}
          onClose={() => setDeleting(false)}
          onDeleted={onDeleted}
        />
      )}
    </Modal>
  );
}
