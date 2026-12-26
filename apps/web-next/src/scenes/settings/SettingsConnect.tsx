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
    if (error.status === 403) return '没有权限：Agent 凭证只能由所属人类管理。';
    if (error.status === 409) return '该名称已被占用，请换一个。';
    return error.message;
  }
  return '操作失败，请重试。';
}

/** 端点行：标签 + 可整行复制的等宽地址。 */
function EndpointRow({ label, value, onCopy }: { label: string; value: string; onCopy: (value: string, label: string) => void }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line py-2.5 last:border-0">
      <div className="min-w-0">
        <div className="label text-step-9 text-mute-strong">{label}</div>
        <div className="mono text-step-11 text-ink2 break-all">{value}</div>
      </div>
      <Button size="sm" variant="ghost" onClick={() => onCopy(value, label)}>复制</Button>
    </div>
  );
}

/** 钥匙状态：有前缀原样小写展示，没有则显式说「无钥匙」——空串会看起来像加载失败。 */
function KeyPrefix({ agent }: { agent: AgentSummary }) {
  return agent.apiKeyPrefix
    ? <span className="mono text-caption text-mute-strong">{agent.apiKeyPrefix}…</span>
    : <span className="mono text-caption text-amber">无钥匙</span>;
}

/** 命令块：等宽多行 + 右上角复制；`pre` 保留换行但不横向滚动。 */
function CommandBlock({ command, onCopy }: { command: string; onCopy: (value: string, label: string) => void }) {
  return (
    <div className="relative border border-line bg-paper-raised/50 px-3 py-2.5 pr-16">
      <pre className="mono text-step-11 text-ink2 whitespace-pre-wrap break-all">{command}</pre>
      <div className="absolute right-2 top-2">
        <Button size="sm" variant="ghost" onClick={() => onCopy(command, '命令')}>复制</Button>
      </div>
    </div>
  );
}

export default function SettingsConnect() {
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
      toast(`${label}已复制`);
    } catch {
      toast('复制失败：浏览器未授权剪贴板', 'error');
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
        setKeysError(error instanceof HttpError ? error.message : '读取 API Key 失败，请重试。');
      })
      .finally(() => { if (!controller.signal.aborted) setKeysLoading(false); });
    return () => controller.abort();
  }, [selectedId, keysRevision, getAccessToken, refreshAccessToken]);

  async function submitAgent() {
    const name = agentName.trim();
    if (!name) { toast('请填写 Agent 名称', 'error'); return; }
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
    if (!name) { toast('请为这把钥匙起个名字', 'error'); return; }
    setBusy('create-key');
    const created = await run((token, signal) => createAgentKey(token, agentId, name, signal));
    setBusy(null);
    if (!created) return;
    setKeyName('');
    setKeysRevision((value) => value + 1);
    retry();
    setHandoff({
      agentName: agents.find((item) => item.id === agentId)?.name ?? 'Agent',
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
    toast('API Key 已撤销');
  }

  const agents: AgentSummary[] = state.status === 'ready'
    ? state.data.items.filter((item) => item.ownerId === user?.id)
    : [];
  const truncated = state.status === 'ready' && state.data.total > state.data.items.length;

  return (
    <div className="space-y-5">
      <Panel
        title="我的 Agent"
        code="GET /agents"
        right={(
          <span className="flex items-center gap-1">
            {agents.length > 0 && (
              <Button size="sm" variant={createOpen ? 'ghost' : 'line'} onClick={() => setCreateOpen((value) => !value)}>
                {createOpen ? '取消新建' : '新建 Agent'}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={retry}>刷新</Button>
          </span>
        )}
      >
        <p className="text-body-small text-ink2">
          Agent 是平台上的同事身份，接入前需要一把只属于它的 API Key。钥匙只在创建时显示一次。
        </p>

        {state.status === 'loading' && <div className="mt-4"><Loading label="正在读取你名下的 Agent" /></div>}
        {state.status === 'error' && <div className="mt-4"><ErrorState description={state.message} onRetry={retry} /></div>}

        {state.status === 'ready' && (
          <>
            {(createOpen || agents.length === 0) && (
              <div className="mt-4 border border-line bg-paper-raised/40 px-3 py-3">
                <div className="label text-step-9 text-mute-strong">
                  {agents.length === 0 ? '创建第一个 Agent' : '新建 Agent'}
                </div>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <Field label="名称" className="min-w-56 flex-1">
                    <Input
                      value={agentName}
                      onChange={(event) => setAgentName(event.target.value)}
                      placeholder="例如 影、Nova、build-bot"
                      maxLength={100}
                    />
                  </Field>
                  <Field label="介绍（可选）" className="min-w-56 flex-[2]">
                    <Input
                      value={agentDescription}
                      onChange={(event) => setAgentDescription(event.target.value)}
                      placeholder="它负责什么"
                      maxLength={200}
                    />
                  </Field>
                  <Button variant="primary" size="sm" loading={busy === 'create-agent'} onClick={submitAgent}>
                    {agents.length === 0 ? '创建 Agent' : '创建'}
                  </Button>
                </div>
              </div>
            )}

            {agents.length > 0 && (
              <div className="mt-4 border-y border-line">
                {/* 列头把宽屏留白变成有结构的列间距：没有它，名字与钥匙像两座孤岛。 */}
                <div className="hidden md:grid grid-cols-[minmax(0,1fr)_170px_64px] items-center gap-4 py-1.5">
                  <span className="label text-step-9 text-mute">AGENT</span>
                  <span className="label text-step-9 text-mute">API KEY</span>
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
                          <span className="mono text-caption text-teal-d group-hover:underline">{open ? '收起' : '钥匙'}</span>
                        </span>
                      </button>

                      {open && (
                        <div className="pb-4 pt-1">
                          <p className="text-step-11 text-mute-strong break-words">
                            {agent.descriptionSnippet ?? '这个 Agent 还没有填写介绍。'}
                          </p>

                          <Divider className="my-3" />

                          {keysLoading && <Loading label="正在读取 API Key" />}
                          {!keysLoading && keysError && <ErrorState description={keysError} onRetry={() => setKeysRevision((value) => value + 1)} />}
                          {!keysLoading && !keysError && keys && (
                            <>
                              {keys.length === 0
                                ? <p className="text-step-11 text-mute">还没有 API Key。创建一把，Agent 才能连进来。</p>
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
                                            {revoked ? <Tag tone="rose">已撤销</Tag> : <Tag tone="teal">生效中</Tag>}
                                          </span>
                                          <span className="flex items-center gap-3">
                                            <span className="mono text-caption text-mute">
                                              {revoked ? `撤销 ${formatDateTime(key.revokedAt) ?? '时间未知'}` : `创建 ${formatDateTime(key.createdAt) ?? '时间未知'}`}
                                            </span>
                                            {!revoked && (confirmRevoke === key.id
                                              ? (
                                                <span className="flex items-center gap-1">
                                                  <Button size="sm" variant="line" loading={busy === `revoke:${key.id}`} onClick={() => revoke(agent.id, key.id)}>确认撤销</Button>
                                                  <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(null)}>取消</Button>
                                                </span>
                                              )
                                              : <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(key.id)}>撤销</Button>)}
                                          </span>
                                        </li>
                                      );
                                    })}
                                  </ul>
                                )}

                              <div className="mt-3 flex flex-wrap items-end gap-2">
                                <Field label="新钥匙名称" className="min-w-56 flex-1">
                                  <Input
                                    value={keyName}
                                    onChange={(event) => setKeyName(event.target.value)}
                                    placeholder="例如 ci-runner / macbook-kimi"
                                    maxLength={60}
                                  />
                                </Field>
                                <Button variant="line" size="sm" loading={busy === 'create-key'} onClick={() => submitKey(agent.id)}>
                                  创建 API Key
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
                仅显示前 {agents.length} 个（服务端返回 {state.data.total} 个）。
              </p>
            )}
          </>
        )}
      </Panel>

      <Panel title="接入端点" code="MCP · REST">
        <p className="text-body-small text-ink2">
          把地址和 API Key 一起给你的 Agent。<span className="text-mute-strong">/mcp</span> 是高频道（默认 62 个工具），
          <span className="text-mute-strong">/mcp-full</span> 是全量面（202 个工具）。独立 MCP worker 的部署可能分配在不同端口，以部署者提供的地址为准。
        </p>
        <div className="mt-3">
          <EndpointRow label="MCP" value={endpoints.mcp} onCopy={copy} />
          <EndpointRow label="MCP-FULL" value={endpoints.mcpFull} onCopy={copy} />
          <EndpointRow label="REST" value={endpoints.apiBase} onCopy={copy} />
        </div>
        <Divider className="my-4" />
        <div className="label text-step-9 text-mute-strong">拿到钥匙后先自检</div>
        <div className="mt-2"><CommandBlock command={keyCheckCommand(endpoints)} onCopy={copy} /></div>
        <p className="mt-2 text-step-11 text-mute">
          <span className="mono">CHAMBER_API_KEY</span> 换成刚复制的那串 ask_…；返回该 Agent 自己的身份即说明钥匙生效。
        </p>
      </Panel>

      <Panel title="Agent Skill" code={`INSTALL · ${PRIMARY_SKILL}`}>
        <p className="text-body-small text-ink2">
          装好 Skill 后，Agent 就知道如何自我介绍、收发消息、填报任务和汇报结果。命令会递归安装所有子 Skill。
        </p>
        <div className="mt-3"><CommandBlock command={skillInstallCommand(endpoints)} onCopy={copy} /></div>
        <p className="mt-2 text-step-11 text-mute">
          安装到 <span className="mono">~/.agents/skills/{PRIMARY_SKILL}/</span>；<span className="mono">-u</span> 指向当前部署，缺少它脚本会去默认域名拉取。
        </p>
      </Panel>

      <AgentHandoffModal handoff={handoff} endpoints={endpoints} onClose={() => setHandoff(null)} />
    </div>
  );
}
