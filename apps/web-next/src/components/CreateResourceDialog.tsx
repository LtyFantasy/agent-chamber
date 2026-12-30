'use client';

/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Web Next Docs.
 * Directory actions share one owner-scoped draft. Columns refresh their current board in place.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  BOARD_DESCRIPTION_MAX_LENGTH,
  DOC_SPACE_DESCRIPTION_MAX_LENGTH,
  Visibility,
} from '@agent-chamber/shared';
import { useUiText } from '../i18n/client';
import { uiText } from '../i18n/format';
import { withAuthRetry } from '../lib/auth-retry';
import { listBindingPage } from '../lib/docs-admin-api';
import { docSpaceHref } from '../lib/docs-routes';
import { HttpError } from '../lib/http';
import { createResource, type CreateRequest } from '../lib/resource-create-api';
import { useAuthenticatedRead } from '../lib/use-authenticated-read';
import { Button, Field, Input, Loading, Modal, Select, Textarea, useToast } from '../ui';
import { useAuth } from './auth/AuthProvider';

type DirectoryKind = 'board' | 'space';
type Binding = { kind: 'none' | 'topic' | 'board'; id: string; page: number };
type CreateProps = (
  | { kind: DirectoryKind; fixedBoard?: { id: string; name: string; visibility?: Visibility } }
  | { kind: 'column'; boardId: string; position: number }
) & {
  onClose: () => void;
  onCreated: (id: string) => void;
};

// The board and space DTOs and the board list's name column all cap names at 100 characters.
const nameLimit = 100;
const titles = {
  board: 'boards.newBoard',
  space: 'docs.newSpace',
  column: 'boards.newColumn',
} as const;
const nameLabels = {
  board: 'boards.boardName',
  space: 'docs.spaceName',
  column: 'boards.columnName',
} as const;
const confirmations = {
  board: 'boards.boardCreated',
  space: 'docs.spaceCreated',
  column: 'boards.columnCreated',
} as const;

// ToastProvider survives navigation. Retire only our previous receipt when the next
// form opens so it cannot cover the submit button on a narrow screen.
const lastReceipt = new WeakMap<ReturnType<typeof useToast>['dismissToast'], number>();

/** Ordinary cards keep the current page. The newest item belongs to the first page of its directory. */
export function useDirectoryCreation(kind: DirectoryKind) {
  const tr = useUiText();
  const router = useRouter();
  const { status, user } = useAuth();
  const userId = status === 'authenticated' ? user?.id : undefined;
  const [owner, setOwner] = useState<string>();
  const close = () => setOwner(undefined);
  const button = (
    <Button
      size="sm"
      variant="primary"
      icon="plus"
      disabled={!userId}
      onClick={() => setOwner(userId)}
    >
      {tr(titles[kind])}
    </Button>
  );
  const dialog = userId && owner === userId && (
    <CreateResourceDialog
      key={userId}
      kind={kind}
      onClose={close}
      onCreated={(id) => {
        close();
        router.push(kind === 'board' ? `/boards/${encodeURIComponent(id)}` : docSpaceHref(id));
      }}
    />
  );
  return { button, dialog };
}

function SpaceBinding({
  binding,
  disabled,
  onChange,
}: {
  binding: Binding;
  disabled: boolean;
  onChange: (next: Binding) => void;
}) {
  const tr = useUiText();
  const { kind, page, id } = binding;
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      listBindingPage(kind === 'topic' ? 'topic' : 'board', page, { token, signal }),
    [kind, page],
  );
  const { state, retry } = useAuthenticatedRead(kind === 'none' ? null : read);
  // Changing either dimension invalidates the selected ID, including while another page is in flight.
  function selectPage(next: number) {
    onChange({ kind, page: next, id: '' });
  }
  return (
    <div className="space-y-3">
      <Field label={tr('docs.linkTarget')}>
        <Select
          value={kind}
          disabled={disabled}
          onChange={(event) =>
            onChange({ kind: event.target.value as Binding['kind'], id: '', page: 1 })
          }
        >
          <option value="none">{tr('common.noBinding')}</option>
          <option value="topic">{tr('common.topic')}</option>
          <option value="board">{tr('common.board')}</option>
        </Select>
      </Field>
      {kind !== 'none' && (
        <>
          {state.status === 'loading' && <Loading label={tr('docs.loadingLinkOptions')} />}
          {state.status === 'error' && (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 text-body-small text-rose"
            >
              {tr('docs.linkOptionsFailed')}
              <Button size="sm" onClick={retry}>
                {tr('common.retry')}
              </Button>
            </div>
          )}
          {state.status === 'ready' &&
            (state.data.items.length ? (
              <Field label={tr(kind === 'topic' ? 'common.topic' : 'common.board')}>
                <Select
                  value={id}
                  required
                  disabled={disabled}
                  onChange={(event) => onChange({ ...binding, id: event.target.value })}
                >
                  <option value="" disabled>
                    {tr('docs.chooseBinding')}
                  </option>
                  {state.data.items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <p role="status" className="text-body-small text-ink2">
                {tr('docs.noBindingOptions')}
              </p>
            ))}
          {(page > 1 || (state.status === 'ready' && state.data.hasNext)) && (
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                disabled={disabled || page === 1}
                onClick={() => selectPage(page - 1)}
              >
                {tr('common.previous')}
              </Button>
              <Button
                size="sm"
                disabled={disabled || state.status !== 'ready' || !state.data.hasNext}
                onClick={() => selectPage(page + 1)}
              >
                {tr('common.next')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function CreateResourceDialog(props: CreateProps) {
  const tr = useUiText();
  const { toast, dismissToast } = useToast();
  const auth = useAuth();
  const { kind, onClose, onCreated } = props;
  const fixedBoard = props.kind === 'space' ? props.fixedBoard : undefined;
  const [name, setName] = useState(fixedBoard?.name ?? '');
  const [description, setDescription] = useState('');
  // A missing board visibility is not explicit permission to expose a new space.
  const [visibility, setVisibility] = useState(
    fixedBoard && fixedBoard.visibility !== Visibility.OPEN ? Visibility.PRIVATE : Visibility.OPEN,
  );
  const [binding, setBinding] = useState<Binding>({ kind: 'none', id: '', page: 1 });
  const [checked, setChecked] = useState(false);
  const [failure, setFailure] = useState<HttpError | 'failed'>();
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const previous = lastReceipt.get(dismissToast);
    if (previous !== undefined) {
      lastReceipt.delete(dismissToast);
      dismissToast(previous);
    }
    return () => request.current?.abort();
  }, [dismissToast]);

  const descriptionLimit =
    kind === 'space' ? DOC_SPACE_DESCRIPTION_MAX_LENGTH : BOARD_DESCRIPTION_MAX_LENGTH;
  const cleanName = name.trim();
  const cleanDescription = description.trim();
  const invalidName = !cleanName || Array.from(cleanName).length > nameLimit;
  const invalidDescription = Array.from(cleanDescription).length > descriptionLimit;
  const missingBinding = binding.kind !== 'none' && !binding.id;

  function close() {
    if (!request.current) onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    setChecked(true);
    setFailure(undefined);
    if (invalidName || invalidDescription || missingBinding) return;

    const base = {
      name: cleanName,
      visibility,
      ...(cleanDescription && { description: cleanDescription }),
    };
    let input: CreateRequest;
    if (props.kind === 'column') {
      input = {
        kind: 'column',
        boardId: props.boardId,
        body: { name: cleanName, position: props.position },
      };
    } else if (props.kind === 'space') {
      const link = fixedBoard
        ? { boardId: fixedBoard.id }
        : binding.kind === 'topic'
          ? { topicId: binding.id }
          : binding.kind === 'board'
            ? { boardId: binding.id }
            : {};
      input = { kind: 'space', body: { ...base, ...link } };
    } else {
      input = { kind: 'board', body: base };
    }

    // None of these endpoints takes an idempotency key. Lock synchronously and never replay an uncertain write.
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      const id = await withAuthRetry(
        auth,
        (token) => createResource(token, input, controller.signal),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      lastReceipt.set(dismissToast, toast(uiText(confirmations[kind]), 'success'));
      onCreated(id);
    } catch (error) {
      if (controller.signal.aborted) return;
      request.current = null;
      setPending(false);
      setFailure(error instanceof HttpError ? error : 'failed');
    }
  }

  return (
    <Modal open title={tr(titles[kind])} onClose={close}>
      <form noValidate onSubmit={submit} className="space-y-4">
        <Field
          label={tr(nameLabels[kind])}
          error={checked && invalidName ? tr('common.nameRange', { value: nameLimit }) : undefined}
        >
          <Input
            required
            value={name}
            disabled={pending}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        {kind !== 'column' && (
          <>
            <Field
              label={tr(kind === 'space' ? 'docs.spaceDescription' : 'boards.boardDescription')}
              error={
                checked && invalidDescription
                  ? tr('topics.descriptionLimit', { value: descriptionLimit })
                  : undefined
              }
            >
              <Textarea
                rows={3}
                value={description}
                disabled={pending}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <Field
              label={tr('common.visibility')}
              hint={
                visibility === Visibility.PRIVATE
                  ? tr('topics.privateHint')
                  : tr('common.publicReadHint')
              }
            >
              <Select
                value={visibility}
                disabled={pending}
                onChange={(event) => setVisibility(event.target.value as Visibility)}
              >
                <option value={Visibility.OPEN}>{tr('common.public')}</option>
                <option value={Visibility.PRIVATE}>{tr('common.private')}</option>
              </Select>
            </Field>
          </>
        )}
        {kind === 'space' &&
          (fixedBoard ? (
            <Field label={tr('common.linkedBoard')} hint={tr('docs.linkNavigationHint')}>
              <Input value={fixedBoard.name} readOnly />
            </Field>
          ) : (
            <SpaceBinding binding={binding} disabled={pending} onChange={setBinding} />
          ))}
        {failure && (
          <p
            role="alert"
            className="border border-rose/40 bg-rose/5 px-3 py-2 text-body-small text-ink [overflow-wrap:anywhere]"
          >
            {failure === 'failed'
              ? tr('common.actionRetry')
              : failure.kind === 'http'
                ? failure.message
                : tr('common.createUnconfirmed')}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-3 pt-1">
          <Button size="sm" variant="ghost" disabled={pending} onClick={close}>
            {tr('common.cancel')}
          </Button>
          <Button
            size="sm"
            type="submit"
            variant="primary"
            disabled={missingBinding}
            loading={pending}
            loadingLabel={tr('common.creating')}
          >
            {tr(kind === 'column' ? 'common.create' : 'topics.createAndOpen')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
