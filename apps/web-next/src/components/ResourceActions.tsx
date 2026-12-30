'use client';

/** AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Docs.
 * Give destructive actions an explicit second step and share the authenticated write lock.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useUiText } from '../i18n/client';
import { uiText } from '../i18n/format';
import { withAuthRetry } from '../lib/auth-retry';
import { HttpError } from '../lib/http';
import { Button, Icon, Modal, useToast } from '../ui';
import { useAuth } from './auth/AuthProvider';

/** Auth-retry needs the provider's token access; every panel uses the same shape. */
export function useAuthorizedAction() {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<AbortController | null>(null);
  useEffect(() => () => busyRef.current?.abort(), []);

  const run = useCallback(async (
    key: string,
    action: (options: { token: string; signal: AbortSignal }) => Promise<void>,
    successMessage?: string,
  ) => {
    if (busyRef.current) return false;
    const controller = new AbortController();
    busyRef.current = controller;
    setBusy(key);
    try {
      await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => action({ token, signal: controller.signal }),
        controller.signal,
      );
      if (controller.signal.aborted) return false;
      if (successMessage) toast(successMessage, 'success');
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      toast(error instanceof HttpError ? error.message : tr('common.actionRetry'), 'error');
      return false;
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  }, [tr, getAccessToken, refreshAccessToken, toast]);

  return { busy, run };
}

/** Panel-local confirmation: destructive actions never fire on a single click. */
export function ConfirmModal({ open, title, description, confirmLabel = uiText('common.confirm'), danger = false, busy = false, onCancel, onConfirm }: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const tr = useUiText();
  return (
    <Modal open={open} onClose={() => { if (!busy) onCancel(); }} title={title}>
      <p className="flex items-start gap-2 text-body-small text-ink2">
        {danger && <Icon name="alert" size={15} className="mt-0.5 shrink-0 text-rose" />}
        <span className="min-w-0 wrap-anywhere">{description}</span>
      </p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>{tr('common.cancel')}</Button>
        <Button variant="line" loading={busy} onClick={onConfirm}>{confirmLabel}</Button>
      </div>
    </Modal>
  );
}
