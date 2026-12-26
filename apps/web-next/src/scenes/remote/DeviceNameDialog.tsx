/**
 * AGENT-CODE-HOOK | Agent Chamber / plans/remote-harness-sessions-prototype.md §12.20
 * 只改云端显示名。编辑基线固定在打开时，目录刷新不能把旧草稿变成对新名字的覆盖。
 */
import { useUiText } from '../../i18n/client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { renameEndpointSchema, type RemoteEndpoint } from '@agent-chamber/remote-protocol';
import { HttpError } from '../../lib/http';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Field, Input, Modal } from '../../ui';
import type { Dialog } from './AccessDialog';
import type { useDirectory } from './use-remote';

type Props = Pick<ReturnType<typeof useDirectory>, 'renamed' | 'refresh'> & {
  api: RemoteApi;
  dialog: Extract<Dialog, { kind: 'rename' }>;
  device?: RemoteEndpoint;
  usable: boolean;
  back: (notice?: string) => void;
};

export function DeviceNameDialog({ api, dialog, device, usable, renamed, refresh, back }: Props) {
  const tr = useUiText();
  const { id, expectedName } = dialog;
  const [name, setName] = useState(expectedName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.select();
    return () => operation.current?.abort();
  }, []);

  const parsed = renameEndpointSchema.safeParse({ name, expectedName });
  const invalid = !parsed.success && name !== expectedName;
  const blocked = !device
    ? tr('remote.deviceGone')
    : !usable
      ? tr('remote.directorySyncInterrupted')
      : !busy && device.name !== expectedName
        ? tr('remote.deviceNameChanged', { value: device.name })
        : '';
  const disabled = !!blocked || !parsed.success || parsed.data.name === expectedName;
  const cancel = () => {
    if (!operation.current) back();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (operation.current || disabled || !parsed.success) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    try {
      const saved = await api.renameEndpoint(id, parsed.data, controller.signal);
      if (controller.signal.aborted) return;
      renamed(id, expectedName, saved);
      back(tr('remote.deviceRenamed'));
    } catch (e) {
      if (controller.signal.aborted) return;
      // 写入可能已生效。只对账，不自动提交或调整编辑基线。
      refresh();
      setError(
        e instanceof HttpError && e.status === 409
          ? tr('remote.renameConflict')
          : tr('remote.renameUnconfirmed'),
      );
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <Modal open title={tr('remote.renameDevice')} onClose={cancel}>
      <form
        onSubmit={submit}
        className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]"
      >
        <Field
          label={tr('remote.deviceName')}
          hint={tr('remote.deviceNameHint', { value: id.slice(0, 8) })}
          error={
            invalid
              ? name.trim()
                ? tr('remote.invalidDeviceName')
                : tr('remote.deviceNameRequired')
              : undefined
          }
        >
          <Input
            ref={input}
            autoFocus
            autoComplete="off"
            enterKeyHint="done"
            placeholder={tr('remote.deviceNameExample')}
            value={name}
            readOnly={busy}
            error={invalid}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        {(blocked || error) && (
          <p role="alert" className="text-rose">
            {blocked || error}
          </p>
        )}
        <div className="flex justify-end gap-3">
          <Button disabled={busy} onClick={cancel}>
            {tr('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            loadingLabel={tr('common.savingLabel')}
            disabled={disabled}
          >
            {tr('common.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
