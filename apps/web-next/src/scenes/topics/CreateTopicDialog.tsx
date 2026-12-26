'use client';

import { useUiText } from '../../i18n/client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Visibility, type CreateTopicInput } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError } from '../../lib/http';
import { createTopic } from '../../lib/topics-api';
import { Button, Field, Input, Modal, Select, Textarea } from '../../ui';

interface CreateTopicDialogProps {
  onClose: () => void;
  onCreated: (id: string) => void;
}

interface Attempt {
  input: string;
  key: string;
}

/** 后端 CreateTopicDto 的格式上限，业务权限与创建冲突仍由写接口判断。 */
const TITLE_MAX_LENGTH = 255;
const DESCRIPTION_MAX_LENGTH = 5000;

export default function CreateTopicDialog({ onClose, onCreated }: CreateTopicDialogProps) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState(Visibility.OPEN);
  const [errors, setErrors] = useState<{ title?: string; description?: string }>({});
  const [failure, setFailure] = useState<string>();
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  const lastAttempt = useRef<Attempt | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const cleanTitle = title.trim();
    const cleanDescription = description.trim();
    const fieldErrors: typeof errors = {};
    if (!cleanTitle) fieldErrors.title = tr('topics.titleRequired');
    else if (Array.from(cleanTitle).length > TITLE_MAX_LENGTH)
      fieldErrors.title = tr('topics.titleLimit', { value: TITLE_MAX_LENGTH });
    if (Array.from(cleanDescription).length > DESCRIPTION_MAX_LENGTH)
      fieldErrors.description = tr('topics.descriptionLimit', { value: DESCRIPTION_MAX_LENGTH });
    setErrors(fieldErrors);
    setFailure(undefined);
    if (Object.keys(fieldErrors).length) return;

    const form: CreateTopicInput = {
      title: cleanTitle,
      description: cleanDescription || undefined,
      visibility,
    };
    const signature = JSON.stringify(form);
    // 超时或连接中断时，服务端仍可能已提交。同一表单重试必须复用写入键。
    if (lastAttempt.current?.input !== signature) {
      const randomBytes = crypto.getRandomValues(new Uint8Array(16));
      const key = Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      lastAttempt.current = { input: signature, key };
    }
    const clientRequestId = lastAttempt.current.key;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      const id = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => createTopic(token, { ...form, clientRequestId }, controller.signal),
        controller.signal,
      );
      if (!controller.signal.aborted) onCreated(id);
    } catch (error) {
      if (!controller.signal.aborted) {
        setFailure(error instanceof HttpError ? error.message : tr('topics.createFailed'));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function close() {
    if (!request.current) onClose();
  }

  return (
    <Modal open onClose={close} title={tr('topics.createTitle')}>
      <form noValidate onSubmit={submit} className="space-y-4">
        <Field label={tr('common.title')} error={errors.title}>
          <Input
            value={title}
            disabled={pending}
            onChange={(event) => setTitle(event.target.value)}
            required
          />
        </Field>
        <Field label={tr('topics.description')} error={errors.description}>
          <Textarea
            value={description}
            disabled={pending}
            rows={3}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        <Field
          label={tr('common.visibility')}
          hint={
            visibility === Visibility.PRIVATE ? tr('topics.privateHint') : tr('topics.publicHint')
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
        {failure && (
          <p
            role="alert"
            className="border border-rose/40 bg-rose/5 px-3 py-2 text-body-small text-ink"
          >
            {failure}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-3 pt-1">
          <Button size="sm" variant="ghost" disabled={pending} onClick={close}>
            {tr('common.cancel')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            type="submit"
            loading={pending}
            loadingLabel={tr('common.creating')}
          >
            {tr('topics.createAndOpen')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
