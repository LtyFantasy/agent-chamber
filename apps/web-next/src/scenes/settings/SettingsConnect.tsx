/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 设置页「Agent 接入」分区：我的 Agent → API Key 生命周期 → MCP 端点 → Skill 安装命令。
 * [代码职责] 只编排读写与展开态；契约在 lib/agent-connect-api.ts，时间与状态文案复用 Entities 口径。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings；
 *           docs/api-definition.md §5 Agents（keys 字段表与权限语义）。
 * [关键不变量]
 *   ① 「我的 Agent」必须按 ownerId 过滤：admin 调 /agents 会拿到全部，不过滤就把别人的 Agent
 *      摆进了个人接入页，且那些行拿不到 apiKeyPrefix（后端已剥离），会误显示成「没有钥匙」；
 *   ② Key 明文只展示一次：关闭/切换/刷新后丢弃，不回填、不写 storage；
 *   ③ 创建与撤销后必须重读 Agent 列表——apiKeyPrefix 是列表上的聚合字段，不重读会停在旧状态；
 *   ④ 端点区在 origin 未就绪（SSR 首帧）时只显示路径部分，不猜绝对地址；
 *   ⑤ 安装命令必须带 `-u`（理由见 lib/agent-connect-api.ts 不变量 ⑤）。
 * [关联代码] src/lib/agent-connect-api.ts、src/lib/use-authenticated-read.ts、
 *           src/lib/auth-retry.ts、src/scenes/entities/formatters.ts。
 * =============================================================================
 */
'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useState } from 'react';
import { HttpError } from '../../lib/http';
import { withAuthRetry } from '../../lib/auth-retry';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { useAuth } from '../../components/auth/AuthProvider';
import {
  PRIMARY_SKILL,
  createAgent,
  createAgentKey,
  keyCheckCommand,
  readAgentKeys,
  readMyAgents,
  revokeAgentKey,
  skillInstallCommand,
  type AgentApiKey,
  type AgentSummary,
} from '../../lib/agent-connect-api';
import { useConnectEndpoints } from '../../lib/use-connect-endpoints';
import AgentHandoffModal, { type AgentHandoff } from '../../components/AgentHandoffModal';
import { formatDateTime } from '../entities/formatters';
import { entityStatusKind, entityStatusLabel } from '../entities/sections';
import { Button, Divider, ErrorState, Field, Input, Loading, Panel, StatusDot, Tag, useToast } from '../../ui';

/** 单次写操作的身份标记；字符串并集让按钮级 busy 精确到位。 */
type Busy = 'create-agent' | 'create-key' | `revoke:${string}` | null;

/** 把写失败翻译成人话；认不出的原样透出后端 message，不吞掉。 */
function writeErrorCopy(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.status === 403) return uiText('settings.ownerOnly');
    if (error.status === 409) return uiText('settings.nameTaken');
    return error.message;
  }
  return uiText('common.actionRetry');
}

/** 端点行：标签 + 可整行复制的等宽地址。 */
function EndpointRow({ label, value, onCopy }: { label: string; value: string; onCopy: (value: string, label: string) => void }) {
  const tr = useUiText();
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line py-2.5 last:border-0">
      <div className="min-w-0">
        <div className="label text-step-9 text-mute-strong">{label}</div>
        <div className="mono text-step-11 text-ink2 break-all">{value}</div>
      </div>
      <Button size="sm" variant="ghost" onClick={() => onCopy(value, label)}>{tr('settings.copy')}</Button>
    </div>
  );
}

/** 钥匙状态：有前缀原样小写展示，没有则显式说「无钥匙」——空串会看起来像加载失败。 */
function KeyPrefix({ agent }: { agent: AgentSummary }) {
  const tr = useUiText();
  return agent.apiKeyPrefix
    ? <span className="mono text-caption text-mute-strong">{agent.apiKeyPrefix}…</span>
    : <span className="mono text-caption text-amber">{tr('settings.noKeys')}</span>;
}

/** 命令块：等宽多行 + 右上角复制；`pre` 保留换行但不横向滚动。 */
function CommandBlock({ command, onCopy }: { command: string; onCopy: (value: string, label: string) => void }) {
  const tr = useUiText();
  return (
    <div className="relative border border-line bg-paper-raised/50 px-3 py-2.5 pr-16">
      <pre className="mono text-step-11 text-ink2 whitespace-pre-wrap break-all">{command}</pre>
      <div className="absolute right-2 top-2">
        <Button size="sm" variant="ghost" onClick={() => onCopy(command, tr('common.command'))}>{tr('settings.copy')}</Button>
      </div>
    </div>
  );
}

export default function SettingsConnect() {
  const tr = useUiText();
  const { user, getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const { state, retry } = useAuthenticatedRead(readMyAgents);

  const endpoints = useConnectEndpoints();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [keys, setKeys] = useState<AgentApiKey[] | null>(null);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysError, setKeysError] = useState('');
  const [keysRevision, setKeysRevision] = useState(0);
  /** 交接框数据：创建 Agent 或新建 Key 后唯一一次展示明文，关闭即丢弃。 */
  const [handoff, setHandoff] = useState<AgentHandoff | null>(null);

  const [busy, setBusy] = useState<Busy>(null);
  /** 新建表单折叠：已有 Agent 时默认收起，否则一屏列表会把人挤到必须滚动才够得着新建。 */
  const [createOpen, setCreateOpen] = useState(false);
  const [agentName, setAgentName] = useState('');
  const [agentDescription, setAgentDescription] = useState('');
  const [keyName, setKeyName] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);

  /** 统一写出口：401 单次轮换，失败交给 writeErrorCopy。 */
  async function run<T>(action: (token: string, signal: AbortSignal) => Promise<T>): Promise<T | null> {
    const controller = new AbortController();
    try {
      return await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => action(token, controller.signal),
        controller.signal,
      );
    } catch (error) {
      toast(writeErrorCopy(error), 'error');
      return null;
    } finally {
      controller.abort();
    }
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(tr('common.copiedValue', { value: label }));
    } catch {
      toast(tr('common.clipboardDenied'), 'error');
    }
  }

  /** 选中某个 Agent：切换即丢弃上一个的明文，keys 由 effect 读取。 */
  function select(agentId: string) {
    setSelectedId((current) => (current === agentId ? null : agentId));
    setKeys(null);
    setKeysError('');
    setHandoff(null);
    setConfirmRevoke(null);
    setKeyName('');
  }

  useEffect(() => {
    if (!selectedId) return;
    const controller = new AbortController();
    setKeysLoading(true);
    setKeysError('');
    withAuthRetry(
      { getAccessToken, refreshAccessToken },
      (token) => readAgentKeys(token, selectedId, controller.signal),
      controller.signal,
    )
      .then((items) => { if (!controller.signal.aborted) setKeys(items); })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setKeysError(error instanceof HttpError ? error.message : tr('settings.keysFailed'));
      })
      .finally(() => { if (!controller.signal.aborted) setKeysLoading(false); });
    return () => controller.abort();
  }, [selectedId, keysRevision, getAccessToken, refreshAccessToken]);

  async function submitAgent() {
    const name = agentName.trim();
    if (!name) { toast(tr('settings.agentNameRequired'), 'error'); return; }
    setBusy('create-agent');
    const created = await run((token, signal) => createAgent(token, { name, description: agentDescription }, signal));
    setBusy(null);
    if (!created) return;
    setAgentName('');
    setAgentDescription('');
    setCreateOpen(false);
    retry();
    select(created.agent.id);
    setHandoff({ agentName: created.agent.name, apiKey: created.apiKey });
  }

  async function submitKey(agentId: string) {
    const name = keyName.trim();
    if (!name) { toast(tr('settings.keyNameRequired'), 'error'); return; }
    setBusy('create-key');
    const created = await run((token, signal) => createAgentKey(token, agentId, name, signal));
    setBusy(null);
    if (!created) return;
    setKeyName('');
    setKeysRevision((value) => value + 1);
    retry();
    setHandoff({
      agentName: agents.find((item) => item.id === agentId)?.name ?? tr('common.agent'),
      apiKey: created.apiKey,
    });
  }

  async function revoke(agentId: string, keyId: string) {
    setBusy(`revoke:${keyId}`);
    const done = await run(async (token, signal) => {
      await revokeAgentKey(token, agentId, keyId, signal);
      return true;
    });
    setBusy(null);
    setConfirmRevoke(null);
    if (!done) return;
    setKeysRevision((value) => value + 1);
    retry();
    toast(tr('settings.keyRevoked'));
  }

  const agents: AgentSummary[] = state.status === 'ready'
    ? state.data.items.filter((item) => item.ownerId === user?.id)
    : [];
  const truncated = state.status === 'ready' && state.data.total > state.data.items.length;

  return (
    <div className="space-y-5">
      <Panel
        title={tr('settings.myAgents')}
        code="GET /agents"
        right={(
          <span className="flex items-center gap-1">
            {agents.length > 0 && (
              <Button size="sm" variant={createOpen ? 'ghost' : 'line'} onClick={() => setCreateOpen((value) => !value)}>
                {createOpen ? tr('settings.cancelCreation') : tr('common.createAgent')}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={retry}>{tr('common.refresh')}</Button>
          </span>
        )}
      >
        <p className="text-body-small text-ink2">
          {tr('settings.agentKeyHint')}
        </p>

        {state.status === 'loading' && <div className="mt-4"><Loading label={tr('settings.loadingAgents')} /></div>}
        {state.status === 'error' && <div className="mt-4"><ErrorState description={state.message} onRetry={retry} /></div>}

        {state.status === 'ready' && (
          <>
            {(createOpen || agents.length === 0) && (
              <div className="mt-4 border border-line bg-paper-raised/40 px-3 py-3">
                <div className="label text-step-9 text-mute-strong">
                  {agents.length === 0 ? tr('settings.createFirstAgent') : tr('common.createAgent')}
                </div>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <Field label={tr('common.name')} className="min-w-56 flex-1">
                    <Input
                      value={agentName}
                      onChange={(event) => setAgentName(event.target.value)}
                      placeholder={tr('common.nameExample')}
                      maxLength={100}
                    />
                  </Field>
                  <Field label={tr('common.optionalBio')} className="min-w-56 flex-[2]">
                    <Input
                      value={agentDescription}
                      onChange={(event) => setAgentDescription(event.target.value)}
                      placeholder={tr('settings.agentRole')}
                      maxLength={200}
                    />
                  </Field>
                  <Button variant="primary" size="sm" loading={busy === 'create-agent'} onClick={submitAgent}>
                    {agents.length === 0 ? tr('common.createAgentAction') : tr('common.create')}
                  </Button>
                </div>
              </div>
            )}

            {agents.length > 0 && (
              <div className="mt-4 border-y border-line">
                {/* 列头把宽屏留白变成有结构的列间距：没有它，名字与钥匙像两座孤岛。 */}
                <div className="hidden md:grid grid-cols-[minmax(0,1fr)_170px_64px] items-center gap-4 py-1.5">
                  <span className="label text-step-9 text-mute">{tr('entities.agent')}</span>
                  <span className="label text-step-9 text-mute">{tr('common.apiKey')}</span>
                  <span />
                </div>
                {agents.map((agent) => {
                  const open = selectedId === agent.id;
                  return (
                    <div key={agent.id} className="border-b border-line last:border-0">
                      <button
                        type="button"
                        onClick={() => select(agent.id)}
                        aria-expanded={open}
                        className="grid w-full grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1fr)_170px_64px] items-center gap-3 md:gap-4 py-2.5 text-left cursor-pointer group"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="text-step-12 text-ink group-hover:text-teal-d transition-colors break-words">{agent.name}</span>
                          <StatusDot status={entityStatusKind(agent.status)} size={6} label={entityStatusLabel(agent.status)} />
                          {/* 状态文字只在非 active 时出现：全员 active 时它每行重复、零信息量。 */}
                          {agent.status !== 'active' && <span className="text-step-10 text-mute">{entityStatusLabel(agent.status)}</span>}
                        </span>
                        {/* 前缀必须小写原样展示：Tag 的 uppercase 会把凭证前缀写成另一个样子。 */}
                        <span className="hidden md:block"><KeyPrefix agent={agent} /></span>
                        <span className="flex items-center justify-end gap-3">
                          <span className="md:hidden"><KeyPrefix agent={agent} /></span>
                          <span className="mono text-caption text-teal-d group-hover:underline">{open ? tr('common.collapse') : tr('settings.keys')}</span>
                        </span>
                      </button>

                      {open && (
                        <div className="pb-4 pt-1">
                          <p className="text-step-11 text-mute-strong break-words">
                            {agent.descriptionSnippet ?? tr('common.emptyAgentBio')}
                          </p>

                          <Divider className="my-3" />

                          {keysLoading && <Loading label={tr('settings.loadingKeys')} />}
                          {!keysLoading && keysError && <ErrorState description={keysError} onRetry={() => setKeysRevision((value) => value + 1)} />}
                          {!keysLoading && !keysError && keys && (
                            <>
                              {keys.length === 0
                                ? <p className="text-step-11 text-mute">{tr('settings.noApiKeys')}</p>
                                : (
                                  <ul className="space-y-2">
                                    {keys.map((key) => {
                                      const revoked = key.revokedAt !== null;
                                      return (
                                        <li key={key.id} className="flex flex-wrap items-center justify-between gap-2 border border-line px-3 py-2">
                                          <span className="flex min-w-0 flex-wrap items-center gap-2">
                                            <span className={revoked ? 'text-step-11 text-mute line-through' : 'text-step-11 text-ink'}>{key.name}</span>
                                            <span className="mono text-caption text-mute-strong">{key.keyPrefix}…</span>
                                            {key.scopes.map((scope) => <Tag key={scope} tone="line">{scope}</Tag>)}
                                            {revoked ? <Tag tone="rose">{tr('settings.revoked')}</Tag> : <Tag tone="teal">{tr('common.active')}</Tag>}
                                          </span>
                                          <span className="flex items-center gap-3">
                                            <span className="mono text-caption text-mute">
                                              {revoked ? tr('settings.revocationTime', { value: formatDateTime(key.revokedAt) ?? tr('settings.unknownTime') }) : tr('settings.creationTime', { value: formatDateTime(key.createdAt) ?? tr('settings.unknownTime') })}
                                            </span>
                                            {!revoked && (confirmRevoke === key.id
                                              ? (
                                                <span className="flex items-center gap-1">
                                                  <Button size="sm" variant="line" loading={busy === `revoke:${key.id}`} onClick={() => revoke(agent.id, key.id)}>{tr('common.confirmRevoke')}</Button>
                                                  <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(null)}>{tr('common.cancel')}</Button>
                                                </span>
                                              )
                                              : <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(key.id)}>{tr('common.revoke')}</Button>)}
                                          </span>
                                        </li>
                                      );
                                    })}
                                  </ul>
                                )}

                              <div className="mt-3 flex flex-wrap items-end gap-2">
                                <Field label={tr('settings.newKeyName')} className="min-w-56 flex-1">
                                  <Input
                                    value={keyName}
                                    onChange={(event) => setKeyName(event.target.value)}
                                    placeholder={tr('settings.keyNameExample')}
                                    maxLength={60}
                                  />
                                </Field>
                                <Button variant="line" size="sm" loading={busy === 'create-key'} onClick={() => submitKey(agent.id)}>
                                  {tr('settings.createKey')}
                                </Button>
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {truncated && (
              <p className="mt-3 text-step-11 text-amber">
                {tr('settings.firstKeys', { value: agents.length, value2: state.data.total })}
              </p>
            )}
          </>
        )}
      </Panel>

      <Panel title={tr('settings.endpoints')} code="MCP · REST">
        <p className="text-body-small text-ink2">
          {tr('settings.shareEndpoint')}<span className="text-mute-strong">/mcp</span> {tr('settings.frequentTools')}
          <span className="text-mute-strong">/mcp-full</span> {tr('settings.fullToolset')}
        </p>
        <div className="mt-3">
          <EndpointRow label="MCP" value={endpoints.mcp} onCopy={copy} />
          <EndpointRow label="MCP-FULL" value={endpoints.mcpFull} onCopy={copy} />
          <EndpointRow label="REST" value={endpoints.apiBase} onCopy={copy} />
        </div>
        <Divider className="my-4" />
        <div className="label text-step-9 text-mute-strong">{tr('settings.verifyKey')}</div>
        <div className="mt-2"><CommandBlock command={keyCheckCommand(endpoints)} onCopy={copy} /></div>
        <p className="mt-2 text-step-11 text-mute">
          <span className="mono">CHAMBER_API_KEY</span> {tr('settings.verifyKeyHint')}
        </p>
      </Panel>

      <Panel title={tr('components.agentSkill')} code={tr('components.install', { value: PRIMARY_SKILL })}>
        <p className="text-body-small text-ink2">
          {tr('settings.skillHint')}
        </p>
        <div className="mt-3"><CommandBlock command={skillInstallCommand(endpoints)} onCopy={copy} /></div>
        <p className="mt-2 text-step-11 text-mute">
          {tr('settings.installPath')} <span className="mono">~/.agents/skills/{PRIMARY_SKILL}/</span> · <span className="mono">-u</span> {tr('settings.deploymentFlag')}
        </p>
      </Panel>

      <AgentHandoffModal handoff={handoff} endpoints={endpoints} onClose={() => setHandoff(null)} />
    </div>
  );
}
