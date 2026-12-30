'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useState, type FormEvent } from 'react';
import {
  PERMISSION_MODES,
  SEAT_VENDORS,
  type PermissionMode,
} from '@agent-chamber/roundtable-protocol';
import { Visibility } from '@agent-chamber/shared';
import {
  CandidatePicker,
  DialogActions,
  type ActionState,
} from '../../components/InviteMemberDialog';
import type { SeatInput, TopicSettings } from '../../lib/topic-governance-api';
import type { RoomDetail } from '../../lib/topic-room-api';
import { Button, Field, Input, Modal, Select, Textarea } from '../../ui';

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
          seat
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
  editable,
  statusActions,
  save,
  ...action
}: ActionState & {
  room: RoomDetail;
  canManage: boolean;
  statusActions: React.ReactNode;
  editable: boolean;
  save: (patch: TopicSettings) => void;
}) {
  const tr = useUiText();
  const [title, setTitle] = useState(room.title);
  const [description, setDescription] = useState(room.description ?? '');
  const [visibility, setVisibility] = useState(room.visibility);
  const [initial] = useState(room);
  const titleChanged = title !== initial.title && title.trim() !== initial.title;
  const descriptionChanged = description !== (initial.description ?? '');
  const visibilityChanged = canManage && visibility !== initial.visibility;
  const dirty = editable && (titleChanged || descriptionChanged || visibilityChanged);
  return (
    <Modal open title={tr('topics.manageTopic')} onClose={action.close}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim() && dirty)
            save({
              ...(titleChanged && { title: title.trim() }),
              ...(descriptionChanged && { description: description.trim() }),
              ...(visibilityChanged && { visibility }),
            });
        }}
      >
        {editable && (
          <>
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
                  disabled={action.pending}
                  onChange={(event) => setVisibility(event.target.value as Visibility)}
                >
                  <option value={Visibility.OPEN}>{tr('common.public')}</option>
                  <option value={Visibility.PRIVATE}>{tr('common.private')}</option>
                </Select>
              </Field>
            )}
          </>
        )}
        {canManage && (
          <fieldset className="min-w-0 border-t border-line pt-1">
            <legend className="pr-2 text-step-12 text-ink2">{tr('topics.topicStatus')}</legend>
            <div className="flex flex-wrap gap-x-1">{statusActions}</div>
          </fieldset>
        )}
        <DialogActions {...action}>
          {editable && (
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
          )}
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
