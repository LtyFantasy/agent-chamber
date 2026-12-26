'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  MEMORY_BINDING_TYPES,
  type MemoryBindingType,
  type MemoryEngine,
} from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError } from '../../lib/http';
import {
  createMemoryProject,
  readMemoryBindingTargets,
  type MemoryBinding,
  type MemoryBindingTarget,
  type MemoryCreateProjectInput,
  type MemoryProject,
} from '../../lib/memory-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Field, Input, Modal, Select, Tag } from '../../ui';

export const MEMORY_PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const BINDING_TYPE_LABEL: Record<MemoryBindingType, string> = {
  get topic() {
    return uiText('memory.topic');
  },
  get board() {
    return uiText('memory.board');
  },
  get docSpace() {
    return uiText('memory.docSpace');
  },
};
interface SelectedBinding extends MemoryBinding {
  label: string;
}

export function memoryCreateTripleState(
  workspace: string,
  actor: string,
  credential: string,
): 'blank' | 'partial' | 'filled' {
  const count = [workspace, actor, credential].filter((value) => value.trim()).length;
  return count === 0 ? 'blank' : count === 3 ? 'filled' : 'partial';
}

export function memoryCredentialRefLooksSecret(value: string): boolean {
  const candidate = value.trim();
  if (!candidate) return false;
  return (
    /^(?:apikey|sk)[_-]/i.test(candidate) ||
    /^(?:ghp_|github_pat_)/i.test(candidate) ||
    /^xox[a-z0-9]*-/i.test(candidate) ||
    /^(?:AKIA|ASIA)[A-Z0-9]{8,}$/.test(candidate) ||
    /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(candidate)
  );
}

function memoryCreateFailureMessage(error: unknown): string {
  if (!(error instanceof HttpError)) return uiText('memory.createFailed');
  if (error.status === 400) return uiText('memory.createInvalid');
  if (error.status === 401) return uiText('memory.createExpired');
  if (error.status === 403) return uiText('memory.createForbidden');
  if (error.status === 404) return uiText('memory.createTargetMissing');
  if (error.status === 429) return uiText('memory.createRateLimited');
  if (error.status === 502) return uiText('memory.createGatewayError');
  if (error.status === 503) return uiText('memory.registrationPending');
  if (error.status !== undefined && error.status >= 500) return uiText('memory.createServiceError');
  if (error.kind === 'network') return uiText('memory.createOffline');
  if (error.kind === 'timeout') return uiText('memory.createTimeout');
  return uiText('memory.createUnconfirmed');
}

export function MemoryProjectCreateDialog({
  provisioningAvailable,
  onClose,
  onCreated,
}: {
  provisioningAvailable: boolean;
  onClose: () => void;
  onCreated: (project: MemoryProject) => Promise<void>;
}) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [engine, setEngine] = useState<MemoryEngine>('none');
  const [bindingType, setBindingType] = useState<MemoryBindingType>('topic');
  const [targetId, setTargetId] = useState('');
  const [bindings, setBindings] = useState<SelectedBinding[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [workspace, setWorkspace] = useState('');
  const [actor, setActor] = useState('');
  const [credential, setCredential] = useState('');
  const [errors, setErrors] = useState<{
    name?: string;
    slug?: string;
    binding?: string;
    engine?: string;
    credential?: string;
  }>({});
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);
  const [registrationConfirmation, setRegistrationConfirmation] = useState<string | null>(null);
  const [closeConfirmation, setCloseConfirmation] = useState(false);
  const [closeNotice, setCloseNotice] = useState('');
  const [candidateRevision, setCandidateRevision] = useState(0);
  const request = useRef<AbortController | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const slugRef = useRef<HTMLInputElement>(null);
  const targetRef = useRef<HTMLSelectElement>(null);
  const workspaceRef = useRef<HTMLInputElement>(null);
  const credentialRef = useRef<HTMLInputElement>(null);
  const readTargets = useCallback(
    (token: string, signal: AbortSignal) => readMemoryBindingTargets(token, bindingType, signal),
    [bindingType],
  );
  const candidatesRead = useAuthenticatedRead(readTargets, candidateRevision);
  const candidates: MemoryBindingTarget[] =
    candidatesRead.state.status === 'ready' ? candidatesRead.state.data : [];
  const triple = memoryCreateTripleState(workspace, actor, credential);
  const credentialSecret = memoryCredentialRefLooksSecret(credential);
  const engineInvalid =
    engine === 'hument' &&
    (credentialSecret || triple === 'partial' || (triple === 'blank' && !provisioningAvailable));
  const duplicate =
    !!targetId &&
    bindings.some((binding) => binding.type === bindingType && binding.id === targetId);
  const autoRegister = engine === 'hument' && provisioningAvailable && triple === 'blank';
  const dirty = !!(
    name ||
    slug ||
    targetId ||
    bindings.length ||
    engine !== 'none' ||
    workspace ||
    actor ||
    credential
  );
  const draftSignature = JSON.stringify({
    name,
    slug,
    engine,
    targetId,
    bindings,
    workspace,
    actor,
    credential,
  });

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    setRegistrationConfirmation(null);
  }, [draftSignature]);

  function addBinding() {
    if (!targetId || duplicate || bindings.length >= 20 || pending) return;
    const target = candidates.find((item) => item.id === targetId);
    if (!target) return;
    setBindings((current) => [
      ...current,
      { type: bindingType, id: target.id, label: target.label },
    ]);
    setTargetId('');
    setErrors((current) => ({ ...current, binding: undefined }));
    targetRef.current?.focus();
  }
  function validate(): MemoryCreateProjectInput | null {
    const next: typeof errors = {};
    if (!name.trim()) next.name = tr('memory.nameRequired');
    if (!slug.trim()) next.slug = tr('memory.slugRequired');
    else if (!MEMORY_PROJECT_SLUG_PATTERN.test(slug.trim())) next.slug = tr('memory.slugFormat');
    if (!bindings.length) next.binding = tr('memory.bindingRequired');
    if (engine === 'hument' && credentialSecret)
      next.credential = tr('memory.credentialLooksSecret');
    if (engineInvalid && !credentialSecret)
      next.engine =
        triple === 'partial'
          ? tr('memory.engineFieldsIncomplete')
          : tr('memory.selfProvisioningDisabled');
    setErrors(next);
    if (next.name) nameRef.current?.focus();
    else if (next.slug) slugRef.current?.focus();
    else if (next.binding) targetRef.current?.focus();
    else if (next.credential) {
      setAdvancedOpen(true);
      credentialRef.current?.focus();
    } else if (next.engine) {
      setAdvancedOpen(true);
      workspaceRef.current?.focus();
    }
    if (Object.keys(next).length) return null;
    const input: MemoryCreateProjectInput = {
      name: name.trim(),
      slug: slug.trim(),
      engine,
      bindings: bindings.map(({ type, id }) => ({ type, id })),
    };
    if (engine === 'hument' && triple === 'filled') {
      input.engineWorkspaceId = workspace.trim();
      input.engineActorId = actor.trim();
      input.engineCredentialRef = credential.trim();
    }
    return input;
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setFailure('');
    const input = validate();
    if (!input) return;
    if (autoRegister && registrationConfirmation !== draftSignature) {
      setRegistrationConfirmation(draftSignature);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      const created = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => createMemoryProject(token, input, controller.signal),
        controller.signal,
      );
      if (!controller.signal.aborted) {
        await onCreated(created);
        onClose();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HttpError && error.status === 409) {
        setErrors({ slug: tr('memory.slugTaken') });
        slugRef.current?.focus();
      } else {
        setFailure(memoryCreateFailureMessage(error));
        if (error instanceof HttpError && error.status === 400)
          setAdvancedOpen(engine === 'hument');
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(false);
        setCloseNotice('');
      }
    }
  }
  function requestClose() {
    if (pending) {
      setCloseNotice(tr('memory.createInProgress'));
      return;
    }
    if (dirty) {
      setCloseConfirmation(true);
      setCloseNotice('');
      return;
    }
    onClose();
  }

  return (
    <Modal open onClose={requestClose} title={tr('memory.newProject')} className="max-w-2xl">
      <form
        aria-label={tr('memory.createProject')}
        onSubmit={submit}
        noValidate
        className="space-y-4"
      >
        <p className="text-body-small text-ink2">{tr('memory.bindingHint')}</p>
        <Field label={tr('memory.projectName')} error={errors.name}>
          <Input
            ref={nameRef}
            autoFocus
            value={name}
            maxLength={128}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label={tr('memory.slug')} hint={tr('memory.slugHint')} error={errors.slug}>
          <Input
            ref={slugRef}
            value={slug}
            maxLength={64}
            onChange={(event) => {
              const value = event.target.value;
              setSlug(value);
              setErrors((current) => ({
                ...current,
                slug:
                  value.trim() && !MEMORY_PROJECT_SLUG_PATTERN.test(value.trim())
                    ? tr('memory.slugFormat')
                    : undefined,
              }));
            }}
          />
        </Field>
        {engine === 'hument' && provisioningAvailable && (
          <p role="status" className="text-body-small text-ink2">
            {tr('memory.provisionHint')}
          </p>
        )}
        <Field label={tr('memory.engine')}>
          <Select
            value={engine}
            onChange={(event) => setEngine(event.target.value as MemoryEngine)}
          >
            <option value="none">{tr('memory.localLedger')}</option>
            <option value="hument">{tr('memory.humentEngine')}</option>
          </Select>
        </Field>
        {engine === 'hument' && (
          <details
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            className="border border-line p-3"
          >
            <summary className="min-h-11 cursor-pointer content-center text-body-small">
              {tr('memory.existingEngineFields')}
            </summary>
            <div className="mt-3 space-y-3">
              <Field label={tr('memory.workspaceId')}>
                <Input
                  ref={workspaceRef}
                  value={workspace}
                  maxLength={128}
                  onChange={(event) => setWorkspace(event.target.value)}
                />
              </Field>
              <Field label={tr('memory.actorId')}>
                <Input
                  value={actor}
                  maxLength={128}
                  onChange={(event) => setActor(event.target.value)}
                />
              </Field>
              <Field
                label={tr('memory.credentialRef')}
                hint={tr('memory.credentialHint')}
                error={
                  errors.credential ?? (credentialSecret ? tr('memory.secretDetected') : undefined)
                }
              >
                <Input
                  ref={credentialRef}
                  value={credential}
                  maxLength={128}
                  onChange={(event) => {
                    setCredential(event.target.value);
                    setErrors((current) => ({ ...current, credential: undefined }));
                  }}
                />
              </Field>
            </div>
          </details>
        )}
        {errors.engine && (
          <p role="alert" className="text-body-small text-ink2">
            {errors.engine}
          </p>
        )}

        <section
          aria-label={tr('memory.bindingTargets')}
          className="space-y-3 border border-line p-3"
        >
          {bindings.length > 0 && (
            <ul className="space-y-2">
              {bindings.map((binding, index) => (
                <li
                  key={`${binding.type}:${binding.id}`}
                  className="flex min-h-11 flex-wrap items-center gap-2 border-b border-line pb-2"
                >
                  <Tag>{BINDING_TYPE_LABEL[binding.type]}</Tag>
                  <span className="min-w-0 flex-1 break-words">{binding.label}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={tr('memory.removeBinding', { value: binding.label })}
                    onClick={() =>
                      setBindings((current) => current.filter((_, row) => row !== index))
                    }
                  >
                    {tr('common.remove')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={tr('memory.bindingType')}>
              <Select
                value={bindingType}
                onChange={(event) => {
                  setBindingType(event.target.value as MemoryBindingType);
                  setTargetId('');
                }}
              >
                {MEMORY_BINDING_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {BINDING_TYPE_LABEL[type]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={tr('memory.readableTargets')} error={errors.binding}>
              <Select
                ref={targetRef}
                value={targetId}
                disabled={candidatesRead.state.status !== 'ready' || !candidates.length}
                onChange={(event) => setTargetId(event.target.value)}
              >
                <option value="">
                  {candidatesRead.state.status === 'loading'
                    ? tr('common.loadingSuggestions')
                    : candidatesRead.state.status === 'error'
                      ? tr('common.suggestionsFailed')
                      : candidates.length
                        ? tr('memory.chooseTarget')
                        : tr('memory.noReadableTargets')}
                </option>
                {candidates.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {candidatesRead.state.status === 'error' && (
            <div role="alert" className="text-body-small text-ink2">
              <p>{candidatesRead.state.message}</p>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setCandidateRevision((value) => value + 1)}
              >
                {tr('memory.retryTargets')}
              </Button>
            </div>
          )}
          {duplicate && (
            <p role="status" className="text-caption text-ink2">
              {tr('memory.alreadyBound')}
            </p>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={!targetId || duplicate || bindings.length >= 20}
            onClick={addBinding}
          >
            {tr('memory.addBinding')}
          </Button>
          <p className="text-caption text-mute-strong">{tr('memory.targetLimit')}</p>
        </section>
        {failure && (
          <div
            role="alert"
            className="border border-rose/40 bg-rose/5 p-3 text-body-small text-ink2"
          >
            {failure}
          </div>
        )}
        {autoRegister && registrationConfirmation === draftSignature && (
          <div
            role="alert"
            className="border border-amber/60 bg-amber/5 p-3 text-body text-ink2"
            data-testid="memory-registration-confirmation"
          >
            <p>{tr('memory.confirmProvision')}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="submit" size="sm">
                {tr('memory.registerAndCreate')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setRegistrationConfirmation(null)}>
                {tr('common.keepEditing')}
              </Button>
            </div>
          </div>
        )}
        {closeNotice && (
          <p role="status" className="border border-amber/60 p-3 text-body-small text-ink2">
            {closeNotice}
          </p>
        )}
        {closeConfirmation && (
          <div
            role="alert"
            className="border border-amber/60 p-3 text-body text-ink2"
            data-testid="memory-draft-close-confirmation"
          >
            <p>{tr('common.discardDraft')}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={() => setCloseConfirmation(false)}>
                {tr('common.keepEditing')}
              </Button>
              <Button size="sm" onClick={onClose}>
                {tr('common.discardAndClose')}
              </Button>
            </div>
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-3 border-t border-line pt-4">
          <Button variant="ghost" onClick={requestClose}>
            {tr('common.cancel')}
          </Button>
          {!registrationConfirmation && (
            <Button
              type="submit"
              loading={pending}
              loadingLabel={
                autoRegister ? tr('memory.creatingAndRegistering') : tr('common.creating')
              }
              disabled={pending || engineInvalid || !bindings.length}
            >
              {autoRegister ? tr('memory.createAndProvision') : tr('memory.create')}
            </Button>
          )}
        </div>
        {(!bindings.length || engineInvalid) && (
          <p role="status" className="text-caption text-mute-strong">
            {engineInvalid
              ? credentialSecret
                ? tr('memory.secretBlocked')
                : triple === 'partial'
                  ? tr('memory.engineFieldsIncomplete')
                  : tr('memory.selfProvisioningDisabled')
              : tr('memory.addBeforeSubmit')}
          </p>
        )}
      </form>
    </Modal>
  );
}
