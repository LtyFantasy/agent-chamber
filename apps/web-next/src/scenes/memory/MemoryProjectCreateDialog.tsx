'use client';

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
  topic: 'Topic 话题',
  board: 'Board 看板',
  docSpace: 'DocSpace 文档空间',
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
  if (!(error instanceof HttpError)) return '创建失败，草稿已保留。请稍后手动重试。';
  if (error.status === 400)
    return '项目参数或绑定权限未通过校验。草稿已保留，请检查绑定目标和引擎信息。';
  if (error.status === 401) return '登录状态已失效，草稿已保留。请重新登录后再创建。';
  if (error.status === 403) return '当前账号没有创建项目或绑定这些目标的权限，草稿已保留。';
  if (error.status === 404) return '绑定目标不存在或已不可见，草稿已保留。请刷新候选后重试。';
  if (error.status === 429) return '创建请求过于频繁，草稿已保留。请稍后手动重试。';
  if (error.status === 502) return '服务网关暂时无法完成创建，草稿已保留。请稍后手动重试。';
  if (error.status === 503)
    return '引擎注册暂未完成，草稿已保留。再次尝试请保持项目名称与 slug 不变。';
  if (error.status !== undefined && error.status >= 500)
    return '服务暂时无法完成创建，草稿已保留。请稍后手动重试。';
  if (error.kind === 'network') return '无法连接 Chamber 服务，草稿已保留。请检查网络后手动重试。';
  if (error.kind === 'timeout')
    return '创建请求超时，结果未知。草稿已保留，请先刷新项目列表再决定下一步。';
  return '创建结果无法确认，草稿已保留。请刷新项目列表后再试。';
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
    if (!name.trim()) next.name = '请输入项目名称。';
    if (!slug.trim()) next.slug = '请输入 slug；它不会从名称自动填充。';
    else if (!MEMORY_PROJECT_SLUG_PATTERN.test(slug.trim()))
      next.slug = 'slug 须以小写字母或数字开头，只能包含 a-z、0-9、点、下划线和连字符。';
    if (!bindings.length) next.binding = '至少添加一个你有权读取的绑定目标。';
    if (engine === 'hument' && credentialSecret)
      next.credential =
        'Credential Ref 看起来是真实密钥，已阻止提交。请改用 ref-* 等非机密引用名。';
    if (engineInvalid && !credentialSecret)
      next.engine =
        triple === 'partial'
          ? '引擎三键必须全部填写或全部留空，不能只填一部分。'
          : '当前部署未开放自助开通，请完整填写引擎三键，或改用本地账本。';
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
        setErrors({ slug: '这个 slug 已被占用，请另选一个。' });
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
      setCloseNotice('创建仍在处理中，暂时不能关闭。请等待请求结束。');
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
    <Modal
      open
      onClose={requestClose}
      title="新建 Memory 项目"
      code="PROJECT.CREATE"
      className="max-w-2xl"
    >
      <form aria-label="创建 Memory 项目" onSubmit={submit} noValidate className="space-y-4">
        <p className="text-body-small text-ink2">
          绑定决定账本可见范围。Hument 自助注册会创建不可在界面注销的引擎工作区，请明确选择。
        </p>
        <Field label="项目名称" error={errors.name}>
          <Input
            ref={nameRef}
            autoFocus
            value={name}
            maxLength={128}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="Slug" hint="不会根据名称自动填充；创建后不能在此修改。" error={errors.slug}>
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
                    ? 'slug 须以小写字母或数字开头，只能包含 a-z、0-9、点、下划线和连字符。'
                    : undefined,
              }));
            }}
          />
        </Field>
        {engine === 'hument' && provisioningAvailable && (
          <p role="status" className="text-body-small text-ink2">
            三键留空将尝试自助注册 Hument 工作区，创建后无法从此界面注销。
          </p>
        )}
        <Field label="引擎">
          <Select
            value={engine}
            onChange={(event) => setEngine(event.target.value as MemoryEngine)}
          >
            <option value="none">本地账本（不提供语义召回）</option>
            <option value="hument">Hument 引擎</option>
          </Select>
        </Field>
        {engine === 'hument' && (
          <details
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            className="border border-line p-3"
          >
            <summary className="min-h-11 cursor-pointer content-center text-body-small">
              已有引擎绑定三键
            </summary>
            <div className="mt-3 space-y-3">
              <Field label="Workspace ID">
                <Input
                  ref={workspaceRef}
                  value={workspace}
                  maxLength={128}
                  onChange={(event) => setWorkspace(event.target.value)}
                />
              </Field>
              <Field label="Actor ID">
                <Input
                  value={actor}
                  maxLength={128}
                  onChange={(event) => setActor(event.target.value)}
                />
              </Field>
              <Field
                label="Credential Ref"
                hint="只填非机密引用名，不填真实密钥。"
                error={
                  errors.credential ??
                  (credentialSecret ? '检测到疑似真实密钥，已禁止提交。' : undefined)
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

        <section aria-label="绑定目标" className="space-y-3 border border-line p-3">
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
                    aria-label={`移除绑定 ${binding.label}`}
                    onClick={() =>
                      setBindings((current) => current.filter((_, row) => row !== index))
                    }
                  >
                    移除
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="绑定类型">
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
            <Field label="可读目标" error={errors.binding}>
              <Select
                ref={targetRef}
                value={targetId}
                disabled={candidatesRead.state.status !== 'ready' || !candidates.length}
                onChange={(event) => setTargetId(event.target.value)}
              >
                <option value="">
                  {candidatesRead.state.status === 'loading'
                    ? '正在读取候选'
                    : candidatesRead.state.status === 'error'
                      ? '候选读取失败'
                      : candidates.length
                        ? '选择目标'
                        : '没有可读目标'}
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
                重试候选读取
              </Button>
            </div>
          )}
          {duplicate && (
            <p role="status" className="text-caption text-ink2">
              这个目标已经添加，不会重复绑定。
            </p>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={!targetId || duplicate || bindings.length >= 20}
            onClick={addBinding}
          >
            添加绑定
          </Button>
          <p className="text-caption text-mute-strong">
            候选只读取各资源第一页，最多 100 条；超过此范围的目标不会出现在本表单中。单项目最多 20
            条绑定。
          </p>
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
            <p>确认创建项目并注册 Hument 工作区？注册后不能从此界面注销。</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="submit" size="sm">
                确认注册并创建
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setRegistrationConfirmation(null)}>
                继续编辑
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
            <p>放弃未保存草稿？</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={() => setCloseConfirmation(false)}>
                继续编辑
              </Button>
              <Button size="sm" onClick={onClose}>
                放弃并关闭
              </Button>
            </div>
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-3 border-t border-line pt-4">
          <Button variant="ghost" onClick={requestClose}>
            取消
          </Button>
          {!registrationConfirmation && (
            <Button
              type="submit"
              loading={pending}
              loadingLabel={autoRegister ? '正在创建并注册' : '正在创建'}
              disabled={pending || engineInvalid || !bindings.length}
            >
              {autoRegister ? '创建项目并注册 Hument 工作区' : '创建项目'}
            </Button>
          )}
        </div>
        {(!bindings.length || engineInvalid) && (
          <p role="status" className="text-caption text-mute-strong">
            {engineInvalid
              ? credentialSecret
                ? '疑似真实密钥已阻止提交，请改用非机密引用名。'
                : triple === 'partial'
                  ? '引擎三键必须全部填写或全部留空，不能只填一部分。'
                  : '当前部署未开放自助开通，请完整填写引擎三键，或改用本地账本。'
              : '提交前必须至少添加一条绑定。'}
          </p>
        )}
      </form>
    </Modal>
  );
}
