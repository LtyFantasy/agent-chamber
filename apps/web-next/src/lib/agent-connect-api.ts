/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next「Agent 接入」数据层：我的 Agent 目录、API Key 生命周期、接入端点与安装命令推导。
 * [代码职责] 只用 lib/http.ts 发包并逐字段校验回执；端点是纯函数，不读 window（origin 由调用方传入）。
 * [权威文档] DocSpace Agent Chamber / docs/api-definition.md §5 Agents（agent keys 响应字段表）；
 *           docs/frontend/frontend-architecture.md — Web Next Settings。
 * [关键不变量]
 *   ① Key 明文只在 createAgentKey 的回执里出现一次：本层不缓存、不落 storage、不写日志；
 *   ② `apiKeyPrefix` 缺省表示「该 Agent 尚无钥匙」，不补空串——UI 靠 null 区分，
 *      后端对非所有者也会剥离该字段（admin 看别人的 Agent 时），过滤与展示都必须按缺省处理；
 *   ③ scopes 值域单源 = API_KEY_SCOPE_VALUES（read/write），非法值一律 invalid-response；
 *   ④ 端点推导必须复用 API_ROOT：dev 是绝对源、生产是相对前缀，拼 /mcp 时二者都要得到
 *      可直接粘贴的地址——相对前缀必须借浏览器 origin，不能凭空猜；
 *   ⑤ 安装命令强制带 `-u <base>`：install-skill.sh 的默认 PLATFORM_URL 写死在脚本里，
 *      自托管部署不带 -u 会跑到别人的域名拉 Skill（开源用户必踩）。
 * [关联代码] src/lib/http.ts — 唯一 fetch 所有者；src/lib/payload-fields.ts — 字段原语；
 *           src/scenes/settings/SettingsConnect.tsx — 唯一消费方；tests/settings-connect.test.tsx。
 * [修改检查]
 *   □ 已读权威文档，确认 agent keys 白名单字段未变（新增字段必须先进后端投影白名单）
 *   □ 不把上游 4xx 包装成 500；创建 Agent 的 403/409 由场景层按 code 翻译
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { API_KEY_SCOPE_VALUES, API_PREFIX, type ApiKeyScope } from '@agent-chamber/shared';
import { HttpError, httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const agentFields = fieldsFor(() => uiText('api.agentDirectory'));
const keyFields = fieldsFor(() => 'API Key');

/** 一次拉满：接入页要给人「我有哪些 Agent」的全貌，分页在这里只会制造第二层点击。 */
export const AGENT_PAGE_SIZE = 100;

/** Skill 名称：安装命令的默认值，与 `.agents/skills/` 目录名和后端分发名一致。 */
export const PRIMARY_SKILL = 'agent-chamber';

/** Agent 状态闭集（后端 AgentStatus 枚举的读出值）。 */
const AGENT_STATUSES = ['active', 'disabled', 'pending'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** `GET /agents` 条目的前端投影：只取接入页需要的字段，多余字段一律忽略。 */
export interface AgentSummary {
  id: string;
  name: string;
  ownerId: string;
  status: AgentStatus;
  /** 当前生效钥匙的前缀；null = 从未创建，或不是自己的 Agent（后端已剥离）。 */
  apiKeyPrefix: string | null;
  descriptionSnippet: string | null;
  createdAt: string | null;
  lastActiveAt: string | null;
}

/** `GET /agents` 的分页信封（只保留接入页用到的两项）。 */
export interface AgentPage {
  items: AgentSummary[];
  total: number;
}

/** 逐 key 路由的白名单投影（与后端 agent-key-projection.ts 字段表一一对应）。 */
export interface AgentApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** `POST /agents/:id/keys` 回执：白名单字段 + 唯一一次明文。 */
export interface CreatedAgentKey extends AgentApiKey {
  apiKey: string;
}

/** 新建 Agent 的最小载荷：接入页只问「叫什么、做什么」，其余配置留给后续编辑。 */
export interface AgentDraft {
  name: string;
  description?: string;
}

function parseAgentStatus(value: unknown, path: string): AgentStatus {
  if (typeof value === 'string' && (AGENT_STATUSES as readonly string[]).includes(value)) {
    return value as AgentStatus;
  }
  throw agentFields.invalid(uiText('api.invalidAgentStatus', { value: path }));
}

function parseAgentSummary(value: unknown, label: string): AgentSummary {
  const raw = requireRecord(value, uiText('api.agentDirectory'), `${label} `);
  const at = (key: string) => `${label}.${key}`;
  return {
    id: agentFields.string(raw, 'id', at('id')),
    name: agentFields.string(raw, 'name', at('name')),
    ownerId: agentFields.string(raw, 'ownerId', at('ownerId')),
    status: parseAgentStatus(raw.status, at('status')),
    apiKeyPrefix: agentFields.nullableString(raw, 'apiKeyPrefix', at('apiKeyPrefix')),
    descriptionSnippet: agentFields.nullableString(
      raw,
      'descriptionSnippet',
      at('descriptionSnippet'),
    ),
    createdAt: agentFields.nullableIso(raw, 'createdAt', at('createdAt')),
    lastActiveAt: agentFields.nullableIso(raw, 'lastActiveAt', at('lastActiveAt')),
  };
}

/** 校验分页信封；`items` 必须是数组、`total` 必须是非负整数，缺一即契约漂移。 */
export function parseAgentPage(value: unknown): AgentPage {
  const raw = requireRecord(value, uiText('api.agentDirectory'));
  if (!Array.isArray(raw.items)) throw agentFields.invalid(uiText('api.agentItemsInvalid'));
  return {
    items: raw.items.map((item, index) =>
      parseAgentSummary(item, uiText('api.agentItem', { value: index })),
    ),
    total: agentFields.count(raw, 'total', uiText('api.agentTotal')),
  };
}

function parseScopes(value: unknown, path: string): ApiKeyScope[] {
  if (!Array.isArray(value))
    throw keyFields.invalid(uiText('common.expectedArray', { value: path }));
  return value.map((scope, index) => {
    if (typeof scope === 'string' && (API_KEY_SCOPE_VALUES as readonly string[]).includes(scope)) {
      return scope as ApiKeyScope;
    }
    throw keyFields.invalid(uiText('api.invalidScope', { value: path, value2: index }));
  });
}

function parseApiKey(value: unknown, label: string): AgentApiKey {
  const raw = requireRecord(value, 'API Key', `${label} `);
  const at = (key: string) => `${label}.${key}`;
  return {
    id: keyFields.string(raw, 'id', at('id')),
    name: keyFields.string(raw, 'name', at('name')),
    keyPrefix: keyFields.string(raw, 'keyPrefix', at('keyPrefix')),
    scopes: parseScopes(raw.scopes, at('scopes')),
    createdAt: keyFields.nullableIso(raw, 'createdAt', at('createdAt')) ?? '',
    lastUsedAt: keyFields.nullableIso(raw, 'lastUsedAt', at('lastUsedAt')),
    expiresAt: keyFields.nullableIso(raw, 'expiresAt', at('expiresAt')),
    revokedAt: keyFields.nullableIso(raw, 'revokedAt', at('revokedAt')),
  };
}

/** `GET /agents`：后端对非 admin 自动收窄到本人名下；admin 会拿到全部，场景层按 ownerId 过滤。 */
export function readMyAgents(token: string, signal: AbortSignal): Promise<AgentPage> {
  return httpRequest({
    method: 'GET',
    path: `/agents?status=all&pageSize=${AGENT_PAGE_SIZE}`,
    accessToken: token,
    signal,
  }).then(parseAgentPage);
}

/** 明文 key 的统一校验：必须存在且为 ask_ 前缀；宁可报错也不把不确定的串交给用户当凭据。 */
function requirePlaintextKey(raw: Record<string, unknown>, subject: string): string {
  const plaintext = raw.apiKey;
  if (typeof plaintext !== 'string' || !plaintext.startsWith('ask_')) {
    throw new HttpError('invalid-response', uiText('api.missingApiKey', { value: subject }));
  }
  return plaintext;
}

/** 创建 Agent 的回执：实体投影 + 随实体签发的那把 `Default Key` 明文（唯一一次）。 */
export interface CreatedAgent {
  agent: AgentSummary;
  apiKey: string;
}

/**
 * `POST /agents`：人类身份创建，后端在同一事务里签发一把 `Default Key` 并返回明文。
 *
 * 明文只此一次——调用方拿到后必须立刻交给人类保存或交给 Agent 使用，不得转存。
 * API Key / agent 身份调用会被后端 403（1009）。
 */
export async function createAgent(
  token: string,
  draft: AgentDraft,
  signal: AbortSignal,
): Promise<CreatedAgent> {
  const name = draft.name.trim();
  const description = draft.description?.trim();
  const payload = await httpRequest({
    method: 'POST',
    path: '/agents',
    body: { name, ...(description ? { description } : {}) },
    accessToken: token,
    signal,
  });
  const raw = requireRecord(payload, uiText('common.createAgent'));
  return {
    agent: parseAgentSummary(payload, uiText('common.agent')),
    apiKey: requirePlaintextKey(raw, uiText('common.createAgent')),
  };
}

/** `GET /agents/:id/keys`：含已撤销的行（后端不过滤 revokedAt），展示层据此区分生效/撤销。 */
export async function readAgentKeys(
  token: string,
  agentId: string,
  signal: AbortSignal,
): Promise<AgentApiKey[]> {
  const payload = await httpRequest({
    method: 'GET',
    path: `/agents/${agentId}/keys`,
    accessToken: token,
    signal,
  });
  if (!Array.isArray(payload)) throw keyFields.invalid(uiText('api.invalidKeyList'));
  return payload.map((item, index) => parseApiKey(item, uiText('api.keyItem', { value: index })));
}

/** `POST /agents/:id/keys`：回执里的 `apiKey` 是明文，只此一次，调用方不得转存。 */
export async function createAgentKey(
  token: string,
  agentId: string,
  name: string,
  signal: AbortSignal,
): Promise<CreatedAgentKey> {
  const payload = await httpRequest({
    method: 'POST',
    path: `/agents/${agentId}/keys`,
    body: { name: name.trim() },
    accessToken: token,
    signal,
  });
  const projected = parseApiKey(payload, uiText('api.createKey'));
  return {
    ...projected,
    apiKey: requirePlaintextKey(
      requireRecord(payload, uiText('api.createKey')),
      uiText('api.createKey'),
    ),
  };
}

/** `DELETE /agents/:id/keys/:keyId`：软吊销；404 同时覆盖「不存在」与「不属于该 Agent」。 */
export async function revokeAgentKey(
  token: string,
  agentId: string,
  keyId: string,
  signal: AbortSignal,
): Promise<void> {
  await httpRequest({
    method: 'DELETE',
    path: `/agents/${agentId}/keys/${keyId}`,
    accessToken: token,
    signal,
  });
}

/** 接入端点集合；`serverBase` 为空串表示拿不到 origin（SSR 首帧），此时只显示路径部分。 */
export interface ConnectEndpoints {
  /** 服务根（含协议与端口，不含路径）。 */
  serverBase: string;
  /** REST 基址（含 /api/v1）。 */
  apiBase: string;
  /** 高频 MCP 端点（默认 62 工具）。 */
  mcp: string;
  /** 全量 MCP 端点（202 工具；独立 worker 的 systemd 部署可能落在 8746 端口）。 */
  mcpFull: string;
  /** install-skill.sh 的下载地址（部署时由 Nginx 同步到站点根）。 */
  skillInstaller: string;
}

/**
 * 从 API_ROOT 推导接入端点。
 *
 * dev 的 API_ROOT 是绝对源（`http://localhost:8743/api/v1`），直接取 origin；
 * 生产是相对前缀（`/api/v1`，nginx 反代），必须借当前页面 origin 才能给出可粘贴地址。
 *
 * @param apiRoot lib/http.ts 的 API_ROOT
 * @param origin 浏览器 `location.origin`；SSR/未知时传 null
 */
export function connectEndpoints(apiRoot: string, origin: string | null): ConnectEndpoints {
  let serverBase = '';
  if (/^https?:\/\//i.test(apiRoot)) {
    serverBase = new URL(apiRoot).origin;
  } else if (origin) {
    serverBase = origin.replace(/\/+$/, '');
  }
  return {
    serverBase,
    apiBase: `${serverBase}${API_PREFIX}`,
    mcp: `${serverBase}/mcp`,
    mcpFull: `${serverBase}/mcp-full`,
    skillInstaller: `${serverBase}/install-skill.sh`,
  };
}

/**
 * Skill 安装命令。
 *
 * `-u` 不可省略：install-skill.sh 的 `PLATFORM_URL` 默认值写死在脚本里（生产域名或
 * oss-rebrand 后的 localhost），自托管部署不带 `-u` 就会跨域拉取别人的 Skill。
 */
export function skillInstallCommand(endpoints: ConnectEndpoints, skill = PRIMARY_SKILL): string {
  return `curl -fsSL ${endpoints.skillInstaller} | bash -s -- -n ${skill} -d ~/.agents/skills/${skill} -u ${endpoints.serverBase}`;
}

/**
 * 「交接全文」：人类复制一段粘给 Agent，Agent 就能自举接入。
 *
 * 只包含这一把 key 本就有权访问的信息（端点 + 自己的明文），不含任何服务端凭据。
 */
export function agentHandoffText(
  agentName: string,
  apiKey: string,
  endpoints: ConnectEndpoints,
): string {
  return [
    uiText('api.agentIntro', { value: agentName }),
    '',
    uiText('api.defaultMcp', { value: endpoints.mcp }),
    uiText('api.fullMcp', { value: endpoints.mcpFull }),
    `- REST${uiText('common.colon')}${endpoints.apiBase}`,
    `- API Key${uiText('common.colon')}${apiKey}`,
    '',
    uiText('api.installFirst'),
    skillInstallCommand(endpoints),
    '',
    uiText('api.afterInstall'),
  ].join('\n');
}

/** 用刚拿到的 Key 自检身份：一条 curl 就能回答「这钥匙能用吗」。 */
export function keyCheckCommand(endpoints: ConnectEndpoints): string {
  return `curl -fsSL -H "X-API-Key: $CHAMBER_API_KEY" ${endpoints.apiBase}/agents/me`;
}
