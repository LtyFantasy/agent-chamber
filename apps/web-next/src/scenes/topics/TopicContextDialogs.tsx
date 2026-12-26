'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useId, useState, type FormEvent } from 'react';
import {
  PERMISSION_MODES,
  SEAT_VENDORS,
  type PermissionMode,
} from '@agent-chamber/roundtable-protocol';
import {
  readTopicCandidates,
  type CandidateKind,
  type SeatInput,
} from '../../lib/topic-governance-api';
import type { RoomDetail } from '../../lib/topic-room-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Field, IconButton, Input, Modal, Select, Textarea } from '../../ui';

export interface ActionState {
  pending: boolean;
  error: string | null;
  close: () => void;
}

function DialogActions({
  pending,
  error,
  close,
  children,
}: ActionState & { children: React.ReactNode }) {
  const tr = useUiText();
  return (
    <>
      {error && (
        <p className="text-body-small text-rose" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" className="min-h-11" variant="ghost" disabled={pending} onClick={close}>
          {tr('common.cancel')}
        </Button>
        {children}
      </div>
    </>
  );
}

interface PickerProps {
  kind: CandidateKind;
  label: string;
  excluded: ReadonlySet<string>;
  chosen: string;
  onChoose: (id: string) => void;
  disabled: boolean;
}

function CandidatePicker({ kind, label, excluded, chosen, onChoose, disabled }: PickerProps) {
  const tr = useUiText();
  const group = useId();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const read = useCallback(
    (token: string, signal: AbortSignal) => readTopicCandidates(kind, query, page, token, signal),
    [kind, query, page],
  );
  const { state, retry } = useAuthenticatedRead(read);
  const data = state.status === 'ready' ? state.data : undefined;
  const eligible = data?.items.filter((item) => !excluded.has(item.id)) ?? [];

  function search() {
    if (query === input.trim() && page === 1) return;
    setQuery(input.trim());
    setPage(1);
    onChoose('');
  }

  function switchPage(next: number) {
    setPage(next);
    onChoose('');
  }

  return (
    <div className="space-y-3">
      <Field label={tr('topics.searchMembers')}>
        <Input
          value={input}
          maxLength={200}
          disabled={disabled}
          wrapperClassName="gap-1 pr-0"
          trailing={
            <IconButton
              name="search"
              size={16}
              title={tr('common.searchAction')}
              aria-label={tr('common.searchAction')}
              disabled={disabled}
              onClick={search}
              className="composite-control border-0 sm:h-11 sm:w-11 enabled:hover:bg-teal/10 enabled:hover:text-teal-d focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-4 focus-visible:outline-teal-d"
            />
          }
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              search();
            }
          }}
        />
      </Field>
      <fieldset disabled={disabled} className="min-w-0">
        <legend className="label mb-1.5 text-step-10">{label}</legend>
        <div className="border border-line bg-input [&_button>span]:px-2.5 [&_button>span]:text-body-small [&_button>span]:tracking-normal">
          {state.status === 'loading' && (
            <p role="status" className="px-3 py-3 text-body-small text-ink2">
              {tr('topics.loadingMembers')}
            </p>
          )}
          {state.status === 'error' && (
            <div className="flex flex-wrap items-center gap-2 px-3">
              <p className="text-body-small text-rose" role="alert">
                {state.message}
              </p>
              <Button variant="ghost" size="sm" className="min-h-11" onClick={retry}>
                {tr('common.retry')}
              </Button>
            </div>
          )}
          {data && !eligible.length && (
            <p className="px-3 py-3 text-body-small text-mute">{tr('topics.noEligibleMembers')}</p>
          )}
          {!!eligible.length && (
            <div
              key={page + ':' + query}
              className="max-h-44 divide-y divide-line overflow-y-auto overscroll-contain"
            >
              {eligible.map(({ id, name }) => (
                <label
                  key={id}
                  className="flex min-h-11 cursor-pointer items-center gap-2 border-l-2 border-transparent px-3 py-2 text-body-small text-ink2 hover:bg-teal/5 has-[:checked]:border-teal has-[:checked]:bg-teal/10 has-[:checked]:text-ink"
                >
                  <input
                    type="radio"
                    name={group}
                    value={id}
                    checked={chosen === id}
                    className="shrink-0 accent-teal"
                    onChange={() => onChoose(id)}
                  />
                  <span className="min-w-0 wrap-anywhere">{name}</span>
                </label>
              ))}
            </div>
          )}
          {(page > 1 || data?.hasNext) && (
            <nav
              className="flex items-center justify-between gap-1 border-t border-line px-1"
              aria-label={tr('topics.memberPagination')}
            >
              <Button
                variant="ghost"
                size="sm"
                className="min-h-11"
                disabled={page === 1}
                onClick={() => switchPage(page - 1)}
              >
                {tr('common.previous')}
              </Button>
              <span aria-live="polite" className="text-caption text-mute">
                {tr('topics.pageNumber', { value: page })}
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="min-h-11"
                disabled={!data?.hasNext}
                onClick={() => switchPage(page + 1)}
              >
                {tr('common.next')}
              </Button>
            </nav>
          )}
        </div>
      </fieldset>
    </div>
  );
}

export function InviteTopicDialog({
  excluded,
  invite,
  ...action
}: ActionState & {
  excluded: ReadonlySet<string>;
  invite: (kind: CandidateKind, id: string) => void;
}) {
  const tr = useUiText();
  const [kind, setKind] = useState<CandidateKind>('agent');
  const [chosen, choose] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (chosen) invite(kind, chosen);
  }

  return (
    <Modal open title={tr('common.inviteMember')} onClose={action.close}>
      <form className="space-y-4" onSubmit={submit}>
        <Field
          label={tr('common.identity')}
          hint={kind === 'human' ? tr('topics.humanInviteHint') : tr('topics.agentInviteHint')}
        >
          <Select
            value={kind}
            disabled={action.pending}
            onChange={(event) => {
              setKind(event.target.value as CandidateKind);
              choose('');
            }}
          >
            <option value="agent">{tr('common.agent')}</option>
            <option value="human">{tr('common.human')}</option>
          </Select>
        </Field>
        <CandidatePicker
          key={kind}
          kind={kind}
          label={tr('topics.invitee')}
          excluded={excluded}
          chosen={chosen}
          onChoose={choose}
          disabled={action.pending}
        />
        <DialogActions {...action}>
          <Button
            variant="primary"
            size="sm"
            className="min-h-11 min-w-24 [&>span]:text-body-small [&>span]:tracking-normal"
            type="submit"
            loading={action.pending}
            disabled={!chosen}
          >
            {tr('topics.sendInvitation')}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}

function seatModeHint(vendor: string, mode: PermissionMode) {
  if (vendor === 'dsh') {
    if (mode === 'default') return uiText('topics.workspaceApproval');
    if (mode === 'plan') return uiText('topics.readOnlyApproval');
    return uiText('topics.noSandbox');
  }
  if (mode === 'yolo') return uiText('topics.elevatedPermissions');
  if (mode === 'auto' && vendor === 'opencode') return uiText('topics.skipToolApproval');
  return undefined;
}

export function CreateSeatDialog({
  excluded,
  create,
  ...action
}: ActionState & {
  excluded: ReadonlySet<string>;
  create: (input: SeatInput) => void;
}) {
  const tr = useUiText();
  const [label, setLabel] = useState('');
  const [vendor, setVendor] = useState<(typeof SEAT_VENDORS)[number]>('codex');
  const [cwd, setCwd] = useState('');
  const [mode, setMode] = useState<PermissionMode>('auto');
  const [bound, setBound] = useState('');
  const [model, setModel] = useState('');
  const [batch, setBatch] = useState('');
  const [coordinator, setCoordinator] = useState(false);
  const batchValue = batch === '' ? undefined : Number(batch);
  const validBatch =
    batchValue === undefined ||
    (Number.isInteger(batchValue) && batchValue >= 0 && batchValue <= 300000);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!label.trim() || !cwd.trim() || !bound || !validBatch) return;
    create({
      label: label.trim(),
      vendor,
      cwd: cwd.trim(),
      permissionMode: mode,
      bindActorId: bound,
      ...(model.trim() && { model: model.trim() }),
      ...(coordinator && { coordinator }),
      ...(batchValue !== undefined && { batchWindowMs: batchValue }),
    });
  }

  return (
    <Modal open title={tr('topics.createSeatAction')} onClose={action.close}>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={tr('topics.seatName')} hint={tr('topics.mentionSeat')}>
          <Input
            required
            maxLength={100}
            value={label}
            disabled={action.pending}
            onChange={(event) => setLabel(event.target.value)}
          />
        </Field>
        <Field label={tr('topics.provider')}>
          <Select
            value={vendor}
            disabled={action.pending}
            onChange={(event) => {
              const next = event.target.value as typeof vendor;
              setVendor(next);
              setMode(next === 'dsh' ? 'default' : 'auto');
            }}
          >
            {SEAT_VENDORS.map((item) => (
              <option value={item} key={item}>
                {item}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={tr('common.workDirectory')} hint={tr('topics.runnerDirectoryHint')}>
          <Input
            required
            value={cwd}
            disabled={action.pending}
            onChange={(event) => setCwd(event.target.value)}
          />
        </Field>
        <Field label={tr('common.permissionMode')} hint={seatModeHint(vendor, mode)}>
          <Select
            value={mode}
            disabled={action.pending}
            onChange={(event) => setMode(event.target.value as PermissionMode)}
          >
            {PERMISSION_MODES.map((item) => (
              <option value={item} key={item}>
                {item}
              </option>
            ))}
          </Select>
        </Field>
        <CandidatePicker
          kind="agent"
          label={tr('topics.linkAgent')}
          excluded={excluded}
          chosen={bound}
          onChoose={setBound}
          disabled={action.pending}
        />
        <details className="space-y-3 border-t border-line pt-2">
          <summary className="cursor-pointer py-2 text-body-small">
            {tr('topics.advancedSettings')}
          </summary>
          <Field label={tr('topics.specifyModel')}>
            <Input
              maxLength={100}
              value={model}
              disabled={action.pending}
              onChange={(event) => setModel(event.target.value)}
            />
          </Field>
          <Field label={tr('topics.batchWindow')} hint={tr('topics.batchWindowHint')}>
            <Input
              type="number"
              min={0}
              max={300000}
              step={1}
              value={batch}
              disabled={action.pending}
              onChange={(event) => setBatch(event.target.value)}
            />
          </Field>
          <label className="flex min-h-11 items-center gap-2 text-body-small">
            <input
              type="checkbox"
              className="accent-teal"
              checked={coordinator}
              disabled={action.pending}
              onChange={(event) => setCoordinator(event.target.checked)}
            />
            {tr('topics.setCoordinator')}
          </label>
        </details>
        <DialogActions {...action}>
          <Button
            variant="primary"
            size="sm"
            className="min-h-11 min-w-24 [&>span]:text-body-small [&>span]:tracking-normal"
            type="submit"
            loading={action.pending}
            disabled={!label.trim() || !cwd.trim() || !bound || !validBatch}
          >
            {tr('common.create')}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}

export function TopicManagementDialog({
  room,
  canManage,
  statusActions,
  save,
  ...action
}: ActionState & {
  room: RoomDetail;
  canManage: boolean;
  statusActions: React.ReactNode;
  save: (title: string, description: string) => void;
}) {
  const tr = useUiText();
  const [title, setTitle] = useState(room.title);
  const [description, setDescription] = useState(room.description ?? '');
  const dirty = title.trim() !== room.title || description.trim() !== (room.description ?? '');
  return (
    <Modal open title={tr('topics.manageTopic')} onClose={action.close}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim() && dirty) save(title.trim(), description.trim());
        }}
      >
        <Field label={tr('topics.topicTitle')}>
          <Input
            value={title}
            required
            maxLength={255}
            disabled={action.pending}
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        <Field label={tr('topics.topicDescription')}>
          <Textarea
            maxLength={5000}
            rows={3}
            value={description}
            disabled={action.pending}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        {canManage && (
          <fieldset className="min-w-0 border-t border-line pt-1">
            <legend className="pr-2 text-step-12 text-ink2">{tr('topics.topicStatus')}</legend>
            <div className="flex flex-wrap gap-x-1">{statusActions}</div>
          </fieldset>
        )}
        <DialogActions {...action}>
          <Button
            variant="primary"
            size="sm"
            className="min-h-11 min-w-24 [&>span]:text-body-small [&>span]:tracking-normal"
            type="submit"
            loading={action.pending}
            disabled={!title.trim() || !dirty}
          >
            {tr('common.save')}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}

export function TopicConfirmation({
  title,
  confirm,
  children,
  ...action
}: ActionState & {
  title: string;
  confirm: () => void;
  children: React.ReactNode;
}) {
  const tr = useUiText();
  return (
    <Modal open title={title} onClose={action.close}>
      <div className="space-y-4">
        <p className="text-body text-ink2">{children}</p>
        <DialogActions {...action}>
          <Button
            size="sm"
            className="min-h-11"
            variant="primary"
            loading={action.pending}
            onClick={confirm}
          >
            {tr('common.confirm')}
          </Button>
        </DialogActions>
      </div>
    </Modal>
  );
}
