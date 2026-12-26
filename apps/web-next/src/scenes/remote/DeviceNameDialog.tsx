/**
 * AGENT-CODE-HOOK | Agent Chamber / plans/remote-harness-sessions-prototype.md §12.20
 * 只改云端显示名。编辑基线固定在打开时，目录刷新不能把旧草稿变成对新名字的覆盖。
 */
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
    ? '设备已不可用，请返回设备列表。'
    : !usable
      ? '目录同步中断，请恢复连接后重试。'
      : !busy && device.name !== expectedName
        ? '设备名称已更新为「' + device.name + '」，请返回后重新编辑。'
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
      back('设备已重命名。');
    } catch (e) {
      if (controller.signal.aborted) return;
      // 写入可能已生效。只对账，不自动提交或调整编辑基线。
      refresh();
      setError(
        e instanceof HttpError && e.status === 409
          ? '另一端已修改名称，请返回设备列表核对。'
          : '未能确认保存结果，请返回设备列表核对。',
      );
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <Modal open title="重命名设备" onClose={cancel}>
      <form
        onSubmit={submit}
        className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]"
      >
        <Field
          label="设备名称"
          hint={'仅在 Chamber 中显示，不会更改电脑名称。设备 #' + id.slice(0, 8)}
          error={
            invalid
              ? name.trim()
                ? '请输入 1–96 个字符的可见单行名称。'
                : '请输入设备名称。'
              : undefined
          }
        >
          <Input
            ref={input}
            autoFocus
            autoComplete="off"
            enterKeyHint="done"
            placeholder="例如，书房电脑"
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
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            loadingLabel="保存中"
            disabled={disabled}
          >
            保存
          </Button>
        </div>
      </form>
    </Modal>
  );
}
