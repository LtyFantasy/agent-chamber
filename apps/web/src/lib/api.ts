import axios, { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';
import type { QueryTaskInput } from '@agent-chamber/shared';
import { getApiMessage } from '@/i18n/api-messages';
import type {
  ApiResponse,
  LoginRequest,
  RegisterRequest,
  AuthResponse,
  User,
  PaginatedResponse,
  ListQueryParams,
  Agent,
  AgentDetail,
  CreateAgentRequest,
  UpdateAgentRequest,
  Topic,
  TopicDetail,
  CreateTopicRequest,
  UpdateTopicRequest,
  Message,
  SendMessageRequest,
  SendMessageResponse,
  Board,
  BoardDetail,
  BoardList,
  BoardListSummary,
  CreateBoardRequest,
  UpdateBoardRequest,
  TaskSummary,
  TaskDetail,
  TaskDependencyItem,
  Milestone,
  CreateTaskRequest,
  UpdateTaskRequest,
  MoveTaskRequest,
  AssignTaskRequest,
  DashboardStats,
  AgentActivity,
  AgentLeaderboardItem,
  AgentStats,
  AgentDeletionImpact,
  UpdateUserProfileRequest,
  ChangePasswordRequest,
  AdminUser,
  CreateUserRequest,
  UpdateUserRequest,
  AuditLog,
  ApiLogListResponse,
  HealthStatus,
  SystemOverview,
  UnreadSummary,
  SearchResult,
  SearchQuery,
  AgendaItemInput,
  DocSpaceSummary,
  DocSpaceDetail,
  DocCategoryDto,
  DocSummary,
  DocDetail,
  DocBacklinks,
  DocSectionContent,
  DocFullContent,
  DocSearchResponse,
  DocSpaceOverview,
  TaskDocLinkItem,
  CreateDocSpaceInput,
  UpdateDocSpaceInput,
  CreateDocCategoryInput,
  UpdateDocCategoryInput,
  UpsertDocInput,
  UpsertDocResult,
  ActivityLogListResponse,
  ActivityLogQuery,
  // 空间级导出 / 回导 bundle（形状来源指针见 types/index.ts 对应注释）
  DocSpaceExportBundle,
  DocSpaceImportBundleResult,
  // 经验库响应投影 + 值域类型（批 1 shared 单源，经 @/types barrel 引用）
  ExperienceDetail,
  ExperienceListResponse,
  ExperienceFacetsResponse,
  RecordExperienceResponse,
  ExperienceFeedbackResponse,
  ExperienceQualityReviewResponse,
  ExperienceMemberDto,
  ExperienceMembersResponse,
  ExperienceMemberRole,
  ExperienceEnv,
  ExperienceIntent,
  ExperienceFeedbackOutcome,
} from '@/types';
// 经验库 web 侧契约翻译层（数组重复键序列化 / 过滤态 → query 参数）
import {
  buildExperienceQueryParams,
  serializeRepeatedParams,
  type ExperienceListFilters,
} from '@/lib/experience';
// 圆桌座位契约类型（review-0831 任务 04e8d744 收窄：vendor 换协议包 SeatVendor）
import type { SeatVendor } from '@agent-chamber/roundtable-protocol';
// 懒加载目录树响应类型（v1.70.0-dev）：shared 已就绪，web 直接引用（铁律 #25 类型前置）
import type {
  DocTreeResponse,
  DocFacetsResponse,
  DocSpaceTransferSummary,
  DocSpaceTransferKind,
} from '@agent-chamber/shared';
import type { TransferItemsPage } from './docspace-transfer';
// 圆桌生命周期/相位类型（review-0831 任务 04e8d744 收窄：status 换 SeatLifecycleStatus，
// PresencePhase 去本地重复改引 shared——shared enums/index.ts:354/:379 已导出）
import type { SeatLifecycleStatus, PresencePhase } from '@agent-chamber/shared';
// 圆桌值域常量（review-0831 任务 150bf876 收敛：单源 = shared enums，本文件仅派生 re-export）
import {
  SEAT_LIFECYCLE_STATUSES as SharedSeatLifecycleStatuses,
  PRESENCE_PHASES as SharedPresencePhases,
  API_PREFIX,
} from '@agent-chamber/shared';
// 命名访问对象 re-export（值域单源 = shared enums，见下方 SEAT_LIFECYCLE_STATUSES / PRESENCE_PHASES 注释）
export { SEAT_LIFECYCLE_STATUS, PRESENCE_PHASE } from '@agent-chamber/shared';
// Memory（二期 web 只读视图）：响应形状与查询参数装配的单源在 lib/memory（后端 memory-contract.ts
// 的逐字镜像 + 参数装配函数），本文件只做请求编排——契约细节不在这里复制第二份。
import type {
  MemoryCreateProjectInput,
  MemoryNominationFilters,
  MemoryNominationDto,
  MemoryNominationListResponse,
  MemoryGraphFilters,
  MemoryGraphViewResponse,
  MemoryProjectDto,
  MemoryProjectListResponse,
  MemoryRecallResponse,
  MemoryViewHistoryResponse,
  MemoryViewRepresentationResponse,
  MemoryViewResponse,
} from './memory';
import { buildMemoryGraphQueryParams, buildMemoryNominationQueryParams } from './memory';
// Usage（/usage 两个一级 Tab）：请求形状镜像 + 参数装配在 lib/usage，本文件只做请求编排。
import type {
  ApiUsageQuery,
  ApiUsageResponse,
  MemoryUsageSummaryResponse,
  MemoryUsageTraceResponse,
  UsageSummaryQuery,
  UsageTraceQuery,
} from './usage';
// 通知设置面契约（形状与 10 类别值域单源；api.ts 只做请求编排，见 lib 文件头）
import type {
  NotificationCategoryPrefs,
  NotificationChannelView,
  NotificationSettingsView,
  NotificationTestEnvelope,
} from './notification-settings';
import { buildLoginRedirect, LOGIN_PATH } from './login-redirect';

/**
 * 认证钩子注入口（review-0831 任务 04e8d744 拆环：api.ts ↔ auth.store.ts 循环依赖）
 *
 * api.ts 不再直接 import auth.store（store 依赖 api 的 Api 对象，反向 import 成环）；
 * 改为由 store 模块加载时经 setAuthHooks 注入实现，依赖方向收敛为 store→api 单向。
 * 默认实现（getToken→null / onUnauthorized 空操作）保证未注入场景（如 skills 公开页
 * 不 import store）与现状等价：无 token 不注入 Authorization、401 不跳转。
 */
type AuthHooks = { getToken: () => string | null; onUnauthorized: () => void };
let authHooks: AuthHooks = { getToken: () => null, onUnauthorized: () => {} };
export function setAuthHooks(hooks: AuthHooks): void {
  authHooks = hooks;
}

// API 前缀单源 = shared API_PREFIX（review-0831 任务 e013af33 三端收口）；
// NEXT_PUBLIC_API_URL 为部署注入的 env 覆盖（绝对/相对两形态，见 platform-url.ts 注释）
const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || API_PREFIX;

export const axiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

/**
 * 公开 axios 实例，用于无需认证的 API（如 Skill 下载页）。
 *
 * 与 `axiosInstance` 的区别：
 * - 不注入 JWT token
 * - 不拦截 401 跳转登录，避免公开页面被意外重定向
 */
export const publicAxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Request interceptor: inject JWT token
axiosInstance.interceptors.request.use(
  (config) => {
    const token = authHooks.getToken();
    if (token && config.headers) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error),
);

// Response interceptor: unified error handling
axiosInstance.interceptors.response.use(
  (response: AxiosResponse) => response,
  (error: AxiosError<ApiResponse<unknown>>) => {
    if (error.response) {
      const status = error.response.status;
      const data = error.response.data;
      const message = data?.message || getApiMessage('requestFailed');
      const code = data?.code;

      // Attach code to error for business layer handling
      (error as unknown as { code?: string | number }).code = code;

      switch (status) {
        case 401:
          authHooks.onUnauthorized();
          // ⚠️ 已在登录页则不重定向：登录失败本身就是 401（POST /auth/login），
          // 在此整页导航会同时冲掉 URL 上的 `?next=`（深链丢失）与用户已输入的
          // 邮箱/错误文案——正是「点通知 → 输错密码 → next 没了」的最短路径。
          // 附带更正一处易误读的前提：注入的 onUnauthorized 实现是
          // `() => useAuthStore.getState().logout`（只**返回**函数、并未调用，见
          // stores/auth.store.ts），故不存在「logout 先导航、本行再覆盖」的时序。
          if (typeof window !== 'undefined' && window.location.pathname !== LOGIN_PATH) {
            // 带上当前地址（含 hash）：未登录深链（如通知里的 /tasks/xxx）登录后可回跳
            const { pathname, search, hash } = window.location;
            window.location.href = buildLoginRedirect(pathname, search, hash);
          }
          break;
        case 403:
          console.error('权限不足:', message, 'code:', code);
          break;
        case 404:
          // 404 多为预期业务态（文档已删/坏链直达），warn 足以留痕；
          // console.error 会被 Next dev 浮层弹成整页报错，误导用户
          console.warn('资源不存在:', message, 'code:', code);
          break;
        case 422:
          // Validation errors handled by business layer
          break;
        default:
          console.error('服务器错误:', message, 'code:', code);
      }
    }
    return Promise.reject(error);
  },
);

async function apiRequest<T>(
  method: string,
  url: string,
  data?: unknown,
  config?: AxiosRequestConfig,
): Promise<T> {
  const response = await axiosInstance.request<ApiResponse<T>>({
    method,
    url,
    data,
    ...config,
  });
  return response.data.data;
}

/**
 * 公开 API 请求封装，使用 `publicAxiosInstance`。
 *
 * 用于无需认证的接口，返回后端统一响应体中的 `data` 字段。
 */
async function publicApiRequest<T>(
  method: string,
  url: string,
  data?: unknown,
  config?: AxiosRequestConfig,
): Promise<T> {
  const response = await publicAxiosInstance.request<ApiResponse<T>>({
    method,
    url,
    data,
    ...config,
  });
  return response.data.data;
}

/**
 * 座位近况活动条目（M4b-1，落 seat.state.recentActivity——participant 全可读，
 * 故服务端已 R5 摘要化：剥离 rawInput/locations 等敏感载荷、title 截断 + cwd 前缀剥离；
 * 形状对齐 backend roundtable.service.ts RecentActivityItem，cap 10 环形）
 */
export interface RoundtableRecentActivityItem {
  /** 活动发生时间（ISO 8601） */
  at: string;
  /** 活动类别：tool_call（工具调用）/ turn（一轮发言终结）/ permission（审批请求） */
  kind: 'tool_call' | 'turn' | 'permission';
  /** 摘要文本（工具标题或「回复 n 字/沉默」——服务端摘要语义，原文透传不翻译） */
  summary: string;
  /** 结果态（工具 status / stopReason / 'pending'，原文透传不翻译） */
  result: string;
}

/**
 * 座位实时相位（M4b-1，chamber 内存派生视图：不落库、不进 events 表，
 * listSeats 响应时 overlay——形状对齐 backend roundtable.service.ts SeatPresence；
 * 无 presence 字段 = 座位从未活动（服务端不加字段））
 *
 * PRESENCE_PHASES 为相位值域单源（review-0831 任务 150bf876 收敛：shared enums 派生，
 * 本常量仅 re-export 保持既有消费面；命名访问用 PRESENCE_PHASE）
 */
export const PRESENCE_PHASES = SharedPresencePhases;

export interface RoundtableSeatPresence {
  /** 相位：thinking 思考中 / tool 工具调用中 / replying 回复中 / idle 空闲 / offline 离线 */
  phase: PresencePhase;
  /** 相位变更时间（ISO 8601） */
  at: string;
  /** 工具标题（仅 phase='tool' 时存在；已摘要化，供 chip 展示） */
  toolTitle?: string;
}

/**
 * 圆桌座位（web 侧最小投影：补全候选只消费 label/status，审批卡片消费 id→label 映射；
 * 完整实体在 backend database/entities/roundtable-seat.entity.ts，M3 管理 UI 再收口）
 *
 * SEAT_LIFECYCLE_STATUSES 为 status 值域单源（review-0831 任务 150bf876 收敛：
 * shared enums 派生，本常量仅 re-export 保持既有消费面；命名访问用 SEAT_LIFECYCLE_STATUS；
 * status 字段类型 = shared SeatLifecycleStatus（review-0831 任务 04e8d744 收窄，
 * 与 SEAT_LIFECYCLE_STATUS.ACTIVE 等常量比较不再 TS2367）
 */
export const SEAT_LIFECYCLE_STATUSES = SharedSeatLifecycleStatuses;

/**
 * runner 在线状态值域（roundtable_runners.status；web 侧单源——协议包
 * SEAT_RUNTIME_STATUSES 含 busy 是座位运行态，runner 行状态仅 online/offline，
 * 值域不同故仍本地定义（与 backend runner-registry 同值域）；web 已依赖
 * roundtable-protocol（类型收窄用），但 runner 行状态非协议包契约）
 */
export const RUNNER_STATUS = {
  ONLINE: 'online',
  OFFLINE: 'offline',
} as const;

export interface RoundtableSeatItem {
  /** 座位 UUID（审批请求 seatId→label 映射键） */
  id: string;
  /** 座位展示名（seatLabel 身份模型，@ 补全候选） */
  label: string;
  /** 生命周期状态：active / paused / parked / offline（已移除座位不出现在列表；类型 = shared SeatLifecycleStatus） */
  status: SeatLifecycleStatus;
  /** 厂商（协议值，单一事实源 = 协议包 `SeatVendor`（含 dsh）；类型层已收口） */
  vendor: SeatVendor;
  /**
   * 认领 runner UUID（backend 实体字段原样透出；null = 未被任何 runner 认领）。
   * 连接向导验收环的「座位被认领」直接信号（roundtable-design §8c）。
   */
  runnerId: string | null;
  /** 主脑座位标记（M3 阶段 3，r13 座位管理 UI 展示用；backend listSeats 返回全实体） */
  coordinator?: boolean;
  /**
   * 运行时状态（backend 实体 state jsonb 原样透出；M3 阶段 5 起含 modelInfo——
   * 座位**实际在跑**的配置观测 model/thinking/mode（地面真相，非 config 创建声明），
   * 字段全可选：不同 vendor 可能有缺；lastUsage 同款嵌套在 state 内）
   */
  state?: {
    modelInfo?: { model?: string; thinking?: string; mode?: string };
    /** M4b-1 近况时间线（cap 10 环形，服务端摘要化——participant 全可读） */
    recentActivity?: RoundtableRecentActivityItem[];
    /** 沉默轮计数（圆桌安全阀 r7，沉默拦截时 +1） */
    silentCount?: number;
    /** 最近一次 usage 通知（M1 顺手存，M3 预算熔断数据源）：used/size 为 token 计数 */
    lastUsage?: { used: number; size: number; at: string };
  };
  /**
   * M4b-1 实时相位（chamber 内存推导 overlay：随 listSeats 响应合并，
   * 不落库；无条目 = 从未活动，后端不加字段）
   */
  presence?: RoundtableSeatPresence;
  /**
   * 静态配置（backend 实体 config jsonb 原样透出，shape 未冻结——宽松读取，只投影
   * web 用到的字段）。bindActorId：座位绑定的 agent actor id（runner 用该 agent 的
   * API Key 拨号时才会领到这些座位，roundtable-design §7）；参与者面板按它把座位
   * chip 归组到对应 agent 行（roundtable-design §6 座位管理，M3 阶段 3 改版）。
   */
  config?: {
    /** 绑定的 agent actor id（agent 创建者缺省绑自己；人类创建必须显式指定） */
    bindActorId?: string;
  };
}

/**
 * 圆桌审批请求（web 侧投影，字段对齐 backend RoundtablePermissionRequest entity +
 * api-definition.md §7a；tool/options 是 jsonb 原样透传——**形状未冻结**：
 * tool = ToolBrief（宽松 `{ name?/title?/kind? }`），options 实测 ACP 形状
 * `{ optionId, kind, name }`（kimi · codex 真机两侧均无 label；kind ∈
 * allow_once/allow_always/reject 之类），裁决 optionId 按 optionId/id 双键匹配
 * （后端同规，铁律 #20 契约即设计）
 */
export interface RoundtablePermissionRequestItem {
  /** 审批请求行 id（裁决端点 Path 参数） */
  id: string;
  /** runner 侧请求 ID（ACP JSON-RPC id，仅展示/对账用） */
  requestId: string;
  /** 发起请求的座位 UUID（→ seats 数据映射 label） */
  seatId: string;
  /** 所属圆桌 topic UUID */
  topicId: string;
  /** 工具摘要（ToolBrief jsonb，形状未冻结，宽松读取） */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tool: Record<string, any>;
  /** 审批选项（PermissionOption[] jsonb，形状未冻结；name 渲染按钮文案，label 为历史兼容回退） */
  options: { optionId?: string; id?: string; kind?: string; label?: string; name?: string }[];
  /** pending / approved / rejected / orphaned（orphaned = runner 断连作废） */
  status: 'pending' | 'approved' | 'rejected' | 'orphaned';
  /** 裁决选中的选项 id（pending/orphaned 时为 null） */
  verdictOptionId: string | null;
  /** 裁决者 actor id（仅人类裁决写入） */
  resolvedBy: string | null;
  createdAt: string;
  resolvedAt: string | null;
  updatedAt: string;
}

/** Skill 列表项 */
export interface SkillListItem {
  name: string;
  description: string;
  version: string;
  updatedAt: string;
}

/** Skill 详情 */
export interface SkillDetail extends SkillListItem {
  content: string;
}

/**
 * 事件轮询项（GET /events/poll 返回的事件投影；字段对齐 backend Event entity——
 * event.entity.ts，cursor 为**DB 序列发的不透明单调序列号**（bigint 十进制字符串），
 * 与墙钟解耦、直接回传下一轮 poll）
 */
export interface EventItem {
  id: string;
  /** 事件类型（'new_message' / 'task_created' 等；全量枚举见 @agent-chamber/shared EventType） */
  eventType: string;
  /** 资源类型（如 'topic' / 'board' / 'task'） */
  resourceType: string;
  resourceId: string;
  actorId: string | null;
  topicId: string | null;
  boardId: string | null;
  /** 事件负载（jsonb 原样透出，形状按 eventType 解释、未冻结；new_message 含 messageId） */
  payload: Record<string, unknown>;
  /** 轮询游标：不透明单调序列号（bigint 十进制字符串，与墙钟解耦），作为下一轮 poll 的 cursor */
  cursor: string;
  delivered: boolean;
  deliveredAt: string | null;
  createdAt: string;
}

// ──────────────────────────────────────────────
// Auth
// ──────────────────────────────────────────────
const auth = {
  login: (data: LoginRequest) => apiRequest<AuthResponse>('POST', '/auth/login', data),
  register: (data: RegisterRequest) => apiRequest<AuthResponse>('POST', '/auth/register', data),
  logout: () => apiRequest<void>('POST', '/auth/logout'),
  refresh: (refreshToken: string) =>
    apiRequest<{ accessToken: string; refreshToken: string; expiresIn: number }>(
      'POST',
      '/auth/refresh',
      { refreshToken },
    ),
};

// ──────────────────────────────────────────────
// User
// ──────────────────────────────────────────────
const users = {
  me: () => apiRequest<User>('GET', '/users/me'),
  updateMe: (data: UpdateUserProfileRequest) => apiRequest<User>('PATCH', '/users/me', data),
  changePassword: (data: ChangePasswordRequest) =>
    apiRequest<void>('POST', '/users/me/change-password', data),

  // Admin 用户管理 API
  list: (params?: ListQueryParams) =>
    apiRequest<PaginatedResponse<AdminUser>>('GET', '/admin/users', undefined, { params }),
  create: (data: CreateUserRequest) => apiRequest<AdminUser>('POST', '/admin/users', data),
  update: (id: string, data: UpdateUserRequest) =>
    apiRequest<AdminUser>('PATCH', `/admin/users/${id}`, data),
  delete: (id: string) => apiRequest<void>('DELETE', `/admin/users/${id}`),

  /** 查询用户列表（轻量，用于邀请下拉选择） */
  listUsers: (params?: { page?: number; pageSize?: number; q?: string }) =>
    apiRequest<PaginatedResponse<User>>('GET', '/users', undefined, { params }),
};

// ──────────────────────────────────────────────
// Agent
// ──────────────────────────────────────────────
const agents = {
  list: (params?: ListQueryParams) =>
    apiRequest<PaginatedResponse<Agent>>('GET', '/agents', undefined, { params }),
  /**
   * 循环翻页拉取全部 agents（评审 M-e）
   *
   * 后端分页上限 100：一次性 pageSize:100 在拥有 >100 个 agent 时静默丢失尾部，
   * 导致 owner 代理判定（myAgentIds）/邀请选择器缺项。此处按 hasNext/total 翻页收齐。
   */
  listAll: async (): Promise<Agent[]> => {
    const pageSize = 100;
    const all: Agent[] = [];
    for (let page = 1; ; page++) {
      const res = await apiRequest<PaginatedResponse<Agent>>('GET', '/agents', undefined, {
        params: { page, pageSize },
      });
      all.push(...res.items);
      // 终止条件：后端已声明无下一页，或本页已收齐 total 条
      if (!res.hasNext || all.length >= res.total) break;
    }
    return all;
  },
  getById: (id: string) => apiRequest<AgentDetail>('GET', `/agents/${id}`),
  getStats: (id: string) => apiRequest<AgentStats>('GET', `/agents/${id}/stats`),
  /** 删除影响面（统一批 B）：删除确认弹窗展示用——权限与 DELETE 同权（调用者即删除者） */
  getDeletionImpact: (id: string) =>
    apiRequest<AgentDeletionImpact>('GET', `/agents/${id}/deletion-impact`),
  create: (data: CreateAgentRequest) => apiRequest<Agent>('POST', '/agents', data),
  update: (id: string, data: UpdateAgentRequest) =>
    apiRequest<Agent>('PATCH', `/agents/${id}`, data),
  delete: (id: string) => apiRequest<void>('DELETE', `/agents/${id}`),
  toggle: (id: string) =>
    apiRequest<{ id: string; status: string }>('POST', `/agents/${id}/toggle`),
  resetKey: (id: string) =>
    apiRequest<{ apiKey: string; scopes: string[] }>('POST', `/agents/${id}/reset-key`),
  findKeys: (id: string) =>
    apiRequest<
      {
        id: string;
        name: string;
        keyPrefix: string;
        /** 权限范围（2026-10-16 卡 72566c2e；白名单投影，非法形态 → []） */
        scopes: string[];
        createdAt: string;
        lastUsedAt: string | null;
        expiresAt: string | null;
        revokedAt: string | null;
      }[]
    >('GET', `/agents/${id}/keys`),
  createKey: (id: string, data: { name: string; scopes?: string[] }) =>
    apiRequest<{ id: string; name: string; apiKey: string; scopes: string[] }>(
      'POST',
      `/agents/${id}/keys`,
      data,
    ),
  revokeKey: (id: string, keyId: string) =>
    apiRequest<void>('DELETE', `/agents/${id}/keys/${keyId}`),
};

// ──────────────────────────────────────────────
// Topic
// ──────────────────────────────────────────────
const topics = {
  list: (params?: ListQueryParams) =>
    apiRequest<PaginatedResponse<Topic>>('GET', '/topics', undefined, { params }),
  getById: (id: string) => apiRequest<TopicDetail>('GET', `/topics/${id}`),
  create: (data: CreateTopicRequest) => apiRequest<TopicDetail>('POST', '/topics', data),
  update: (id: string, data: UpdateTopicRequest) =>
    apiRequest<TopicDetail>('PATCH', `/topics/${id}`, data),
  delete: (id: string) => apiRequest<void>('DELETE', `/topics/${id}`),
  open: (id: string) => apiRequest<{ id: string; status: string }>('POST', `/topics/${id}/open`),
  close: (id: string) => apiRequest<{ id: string; status: string }>('POST', `/topics/${id}/close`),
  pause: (id: string) => apiRequest<{ id: string; status: string }>('POST', `/topics/${id}/pause`),
  resume: (id: string) =>
    apiRequest<{ id: string; status: string }>('POST', `/topics/${id}/resume`),
  archive: (id: string) =>
    apiRequest<{ id: string; status: string }>('POST', `/topics/${id}/archive`),
  join: (id: string) => apiRequest<unknown>('POST', `/topics/${id}/join`),
  leave: (id: string) => apiRequest<unknown>('POST', `/topics/${id}/leave`),
  removeParticipant: (id: string, participantId: string) =>
    apiRequest<unknown>('POST', `/topics/${id}/remove-participant`, {
      participantId,
    }),
  getMessages: (
    id: string,
    params?: {
      after?: string;
      before?: string;
      since?: string;
      /** 消息 ID，返回该消息本身及之后的消息（与 `after` 互斥） */
      start?: string;
      /** 消息 ID，返回该消息本身及之前的消息（与 `before` 互斥） */
      end?: string;
      limit?: number;
      senderId?: string;
    },
  ) =>
    apiRequest<{ messages: Message[]; nextCursor: string | null; hasMore: boolean }>(
      'GET',
      `/topics/${id}/messages`,
      undefined,
      { params },
    ),
  // 发送响应是独立契约面（SendMessageResponse，不 extends Message）：除消息本体外
  // 附 unreadCount?/mentions?（fail-open 可选）+ 幂等重放的 idempotentReplay?。
  // 见 shared dto/topic-response.dto.ts 的接口注释（v1.96.0-dev 未读语义批 D2）。
  sendMessage: (id: string, data: SendMessageRequest) =>
    apiRequest<SendMessageResponse>('POST', `/topics/${id}/messages`, data),
  removeMessage: (topicId: string, messageId: string) =>
    apiRequest<void>('DELETE', `/topics/${topicId}/messages/${messageId}`),
  updateAgenda: (id: string, data: { agenda: AgendaItemInput[] }) =>
    apiRequest<Topic>('POST', `/topics/${id}/agenda`, data),
  getUnread: (id: string) => apiRequest<UnreadSummary>('GET', `/topics/${id}/messages/unread`),
  markAsRead: (id: string, messageId?: string) =>
    apiRequest<{ topicId: string; lastReadMessageId: string | null }>(
      'POST',
      `/topics/${id}/read`,
      messageId ? { messageId } : undefined,
    ),
  inviteAgent: (id: string, data: { agentId: string }) =>
    apiRequest<TopicDetail>('POST', `/topics/${id}/invite-agent`, data),
  uninviteAgent: (id: string, data: { agentId: string }) =>
    apiRequest<TopicDetail>('POST', `/topics/${id}/uninvite-agent`, data),
  inviteUser: (id: string, data: { userId: string }) =>
    apiRequest<unknown>('POST', `/topics/${id}/invite-user`, data),
  uninviteUser: (id: string, data: { userId: string }) =>
    apiRequest<unknown>('POST', `/topics/${id}/uninvite-user`, data),
};

/**
 * 圆桌 runner（web 侧投影，v1.49.0 座位管理 runner 状态块数据源）：
 * 后端 GET /roundtable/runners 的字段投影（不透 actorId，最小暴露面——
 * 见 backend roundtable.service.ts listRunners）；排序已由后端完成
 * （online 优先 + lastSeenAt 倒序），web 按序直接渲染
 */
export interface RoundtableRunnerItem {
  /** runner UUID */
  id: string;
  /** runner 展示名（hello 上报的 runner-name） */
  name: string;
  /** 在线状态：online / offline（协议值不翻译，UI 用状态点颜色区分） */
  status: string;
  /** runner 软件版本（排障用，可空） */
  version: string | null;
  /** 支持的厂商列表（如 ["kimi","codex","opencode","claude-code","dsh"]；建座 vendor 提示的数据源） */
  vendors: string[];
  /** 最近心跳/连接时间（ISO 8601，可空；web 渲染相对时间） */
  lastSeenAt: string | null;
}

/**
 * 建座位请求（POST /roundtable/seats，v1.49.0 web 建座 UI）：
 * 字段契约对齐 backend CreateSeatDto（格式校验在 DTO，存在性/权限在 Service）。
 * bindActorId：web（人类 JWT）创建时必须显式指定（DTO 缺省只兜 agent 创建者绑自己）。
 */
export interface CreateSeatRequest {
  /** 所属圆桌 topic id */
  topicId: string;
  /** 座位展示名（seatLabel 身份模型，@ 补全候选） */
  label: string;
  /** 厂商（协议值，单一事实源 = 协议包 SEAT_VENDORS） */
  vendor: string;
  /** 座位工作目录（runner 所在机器上的路径，agent 环境边界） */
  cwd: string;
  /** 权限模式：default / plan / auto / yolo（协议值不翻译） */
  permissionMode: string;
  /** 可选模型覆盖（ACP set_config_option） */
  model?: string;
  /** 绑定目标 agent actor id（runner 用该 agent 的 API Key 拨号时认领座位） */
  bindActorId?: string;
  /** 主脑座位标记 */
  coordinator?: boolean;
  /** 攒批窗口毫秒（0=直通；缺省后端兜底 30000，上限 300000） */
  batchWindowMs?: number;
}

// ──────────────────────────────────────────────
// Roundtable（圆桌座位，M1 控制面最小面）
// ──────────────────────────────────────────────
const roundtable = {
  /**
   * 列出圆桌 topic 的座位（需 topic 读权限；返回全量实体投影，
   * 前端只消费 id/label/status——active 座位 label 是 @ 补全候选源；
   * 已移除座位（status='removed'）由后端排除，不返回）
   */
  listSeats: (topicId: string) =>
    apiRequest<RoundtableSeatItem[]>('GET', '/roundtable/seats', undefined, {
      params: { topicId },
    }),

  /**
   * 创建圆桌座位（v1.49.0 web 建座 UI；需 topic 写权限——后端 Service 层
   * 存在性/权限判定，403/404 透传）。成功后调用方需 invalidate seats 查询。
   */
  createSeat: (data: CreateSeatRequest) =>
    apiRequest<RoundtableSeatItem>('POST', '/roundtable/seats', data),

  /**
   * runner 列表（v1.49.0 座位管理 runner 状态块；任意认证 actor 可读，
   * 字段投影不透 actorId；后端已排序 online 优先 + lastSeenAt 倒序）。
   */
  listRunners: () => apiRequest<RoundtableRunnerItem[]>('GET', '/roundtable/runners'),

  /**
   * 移除圆桌座位（M3 阶段 3，仅人类 topic 管理员/平台管理员；后端软删 +
   * seat.revoke 下行 + topic 公告）。成功后调用方需 invalidate seats 查询。
   */
  deleteSeat: (seatId: string) =>
    apiRequest<RoundtableSeatItem>('DELETE', `/roundtable/seats/${seatId}`),

  /**
   * 取消座位当前发言（M4b-1，仅治理身份 creator/admin/ownerProxy；busy 门控）：
   * 后端立即返回 accepted（优雅取消结果异步，web 经 presence 轮询观察相位变化）；
   * 空闲/离线座位 409 RESOURCE_CONFLICT（busy gate，防误杀健康会话）；
   * 非治理身份 403；座位/topic 不存在 404。
   */
  cancelSeat: (seatId: string) =>
    apiRequest<{ accepted: true; seatId: string }>('POST', `/roundtable/seats/${seatId}/cancel`),

  /**
   * 审批请求列表（M3 阶段 2 web 裁决 UI 数据源；topic 参与者可见，
   * 按创建时间倒序分页）。status 过滤 pending/approved/rejected/orphaned，
   * 缺省 = 全部。
   */
  listPermissionRequests: (
    topicId: string,
    params?: {
      status?: 'pending' | 'approved' | 'rejected' | 'orphaned';
      page?: number;
      pageSize?: number;
    },
  ) =>
    apiRequest<PaginatedResponse<RoundtablePermissionRequestItem>>(
      'GET',
      '/roundtable/permission-requests',
      undefined,
      { params: { topicId, ...params } },
    ),

  /**
   * 当前用户（active 参与者口径）可见的 pending 审批总数——全局待办角标
   * 数据源。响应为 `{ count }` 包装（非裸 number，见 controller）。
   */
  pendingPermissionRequestCount: () =>
    apiRequest<{ count: number }>('GET', '/roundtable/permission-requests/pending-count'),

  /**
   * 裁决审批请求（仅人类 JWT + topic 参与者；agent 403）。optionId 必须 ∈
   * 该请求 options 的 optionId/id。非 pending 409；非法 optionId 422。
   * 成功后后端下行 seat.permission_verdict + 落 topic 系统公告。
   */
  verdictPermissionRequest: (id: string, optionId: string) =>
    apiRequest<RoundtablePermissionRequestItem>(
      'POST',
      `/roundtable/permission-requests/${id}/verdict`,
      { optionId },
    ),
};

// ──────────────────────────────────────────────
// Board
// ──────────────────────────────────────────────
const boards = {
  list: (params?: ListQueryParams) =>
    apiRequest<PaginatedResponse<Board>>('GET', '/boards', undefined, { params }),
  getById: (id: string) => apiRequest<BoardDetail>('GET', `/boards/${id}`),
  create: (data: CreateBoardRequest) => apiRequest<BoardDetail>('POST', '/boards', data),
  update: (id: string, data: UpdateBoardRequest) =>
    apiRequest<BoardDetail>('PATCH', `/boards/${id}`, data),
  delete: (id: string) => apiRequest<void>('DELETE', `/boards/${id}`),
  // member 管理端点沿用既有返回形状（Board 实体，不 enrich）；不要广告 BoardDetail
  // 的 descriptionHash/members/lists 投影。调用方只按副作用使用并 invalidate。
  inviteAgent: (id: string, data: { agentId: string }) =>
    apiRequest<Board>('POST', `/boards/${id}/invite-agent`, data),
  uninviteAgent: (id: string, data: { agentId: string }) =>
    apiRequest<Board>('POST', `/boards/${id}/uninvite-agent`, data),
  addEditor: (id: string, data: { agentId: string }) =>
    apiRequest<Board>('POST', `/boards/${id}/add-editor`, data),
  removeEditor: (id: string, data: { agentId: string }) =>
    apiRequest<Board>('POST', `/boards/${id}/remove-editor`, data),
  createList: (id: string, data: { name: string; mappedStatus?: string }) =>
    apiRequest<BoardList>('POST', `/boards/${id}/lists`, data),
  reorderLists: (id: string, data: { lists: { id: string; position: number }[] }) =>
    apiRequest<BoardList[]>('POST', `/boards/${id}/lists/reorder`, data),
  updateList: (
    id: string,
    data: { name?: string; position?: number; mappedStatus?: string | null },
  ) => apiRequest<BoardList>('PATCH', `/boards/lists/${id}`, data),
  deleteList: (id: string, moveTasksTo?: string) =>
    apiRequest<void>('DELETE', `/boards/lists/${id}`, moveTasksTo ? { moveTasksTo } : undefined),
  reorderTasks: (id: string, data: { tasks: { id: string; position: number }[] }) =>
    apiRequest<TaskSummary[]>('POST', `/boards/lists/${id}/reorder`, data),

  /** 获取看板下的所有列元数据（不含 tasks） */
  getLists: (id: string) => apiRequest<BoardListSummary[]>('GET', `/boards/${id}/lists`),

  /** 获取指定列下的任务列表（默认只返回 backlog 和 in_progress；传 status=all 返回全部） */
  getListTasks: (
    id: string,
    listId: string,
    params?: Pick<
      QueryTaskInput,
      'milestoneId' | 'withoutMilestone' | 'labels' | 'q' | 'page' | 'pageSize'
    > & {
      /** Keep the toolbar's existing string input; the server validates status values. */
      status?: string | string[] | 'all';
    },
  ) =>
    apiRequest<PaginatedResponse<TaskSummary>>(
      'GET',
      `/boards/${id}/lists/${listId}/tasks`,
      undefined,
      { params, paramsSerializer: serializeRepeatedParams },
    ),
};

// ──────────────────────────────────────────────
// Task
// ──────────────────────────────────────────────
const tasks = {
  list: (params?: ListQueryParams) =>
    apiRequest<PaginatedResponse<TaskSummary>>('GET', '/tasks', undefined, {
      params,
      paramsSerializer: serializeRepeatedParams,
    }),
  getById: (id: string) => apiRequest<TaskDetail>('GET', `/tasks/${id}`),
  create: (data: CreateTaskRequest) => apiRequest<TaskDetail>('POST', '/tasks', data),
  update: (id: string, data: UpdateTaskRequest) =>
    apiRequest<TaskDetail>('PATCH', `/tasks/${id}`, data),
  delete: (id: string) => apiRequest<void>('DELETE', `/tasks/${id}`),
  move: (id: string, data: MoveTaskRequest) =>
    apiRequest<TaskDetail>('POST', `/tasks/${id}/move`, data),
  assign: (id: string, data: AssignTaskRequest) =>
    apiRequest<TaskDetail>('POST', `/tasks/${id}/assign`, data),
  getComments: (id: string) =>
    apiRequest<
      {
        id: string;
        authorId: string;
        authorName: string;
        authorType: 'human' | 'agent' | 'system';
        content: string;
        createdAt: string;
      }[]
    >('GET', `/tasks/${id}/comments`),
  addComment: (id: string, data: { content: string }) =>
    apiRequest<void>('POST', `/tasks/${id}/comments`, data),
  getActivities: (id: string) =>
    apiRequest<
      {
        id: string;
        action: string;
        actorId: string;
        actorName: string;
        details?: Record<string, unknown>;
        createdAt: string;
      }[]
    >('GET', `/tasks/${id}/activities`),
  getDependencies: (id: string) =>
    apiRequest<TaskDependencyItem[]>('GET', `/tasks/${id}/dependencies`),
  getDependents: (id: string) => apiRequest<TaskDependencyItem[]>('GET', `/tasks/${id}/dependents`),
  addDependency: (id: string, data: { dependsOnTaskId: string; type?: string }) =>
    apiRequest<TaskDependencyItem>('POST', `/tasks/${id}/dependencies`, data),
  removeDependency: (id: string, depId: string) =>
    apiRequest<void>('DELETE', `/tasks/${id}/dependencies/${depId}`),
  getBlockers: (id: string) => apiRequest<TaskDependencyItem[]>('GET', `/tasks/${id}/blockers`),
  getBatchBlockers: (ids: string[]) =>
    apiRequest<Record<string, boolean>>('GET', '/tasks/blockers/batch', undefined, {
      params: { ids: ids.join(',') },
    }),
  getMilestones: (params?: { boardId?: string; page?: number; pageSize?: number }) =>
    apiRequest<PaginatedResponse<Milestone>>('GET', '/tasks/milestones', undefined, { params }),
  getMilestone: (id: string) => apiRequest<Milestone>('GET', `/tasks/milestones/${id}`),
  createMilestone: (data: {
    name: string;
    boardId: string;
    description?: string;
    status?: string;
    startDate?: string;
    targetDate?: string;
  }) => apiRequest<Milestone>('POST', '/tasks/milestones', data),
  updateMilestone: (
    id: string,
    data: Partial<{
      name: string;
      description?: string;
      boardId?: string;
      status?: string;
      startDate?: string;
      targetDate?: string;
    }>,
  ) => apiRequest<Milestone>('PATCH', `/tasks/milestones/${id}`, data),
  deleteMilestone: (id: string) => apiRequest<void>('DELETE', `/tasks/milestones/${id}`),

  /** 任务关联文档（N:M）：添加链接，幂等 */
  addDocLink: (id: string, docId: string) =>
    apiRequest<TaskDocLinkItem>('POST', `/tasks/${id}/doc-links`, { docId }),
  /** 任务关联文档（N:M）：移除链接 */
  removeDocLink: (id: string, docId: string) =>
    apiRequest<boolean>('DELETE', `/tasks/${id}/doc-links/${docId}`),
};

// ──────────────────────────────────────────────
// Docs（DocSpace 文档知识库）
// ──────────────────────────────────────────────
const docs = {
  // ── 空间 ──
  listSpaces: (params?: { page?: number; pageSize?: number; boardId?: string; topicId?: string }) =>
    apiRequest<PaginatedResponse<DocSpaceSummary>>('GET', '/doc-spaces', undefined, { params }),
  getSpace: (id: string) => apiRequest<DocSpaceDetail>('GET', `/doc-spaces/${id}`),
  createSpace: (data: CreateDocSpaceInput) =>
    apiRequest<DocSpaceDetail>('POST', '/doc-spaces', data),
  updateSpace: (id: string, data: UpdateDocSpaceInput) =>
    apiRequest<DocSpaceDetail>('PATCH', `/doc-spaces/${id}`, data),
  deleteSpace: (id: string) => apiRequest<void>('DELETE', `/doc-spaces/${id}`),

  // ── 成员（creator-only 端点语义对齐 board v1.23） ──
  inviteAgent: (id: string, agentId: string) =>
    apiRequest<DocSpaceDetail>('POST', `/doc-spaces/${id}/invite-agent`, { agentId }),
  uninviteAgent: (id: string, agentId: string) =>
    apiRequest<DocSpaceDetail>('POST', `/doc-spaces/${id}/uninvite-agent`, { agentId }),
  addEditor: (id: string, agentId: string) =>
    apiRequest<DocSpaceDetail>('POST', `/doc-spaces/${id}/add-editor`, { agentId }),
  removeEditor: (id: string, agentId: string) =>
    apiRequest<DocSpaceDetail>('POST', `/doc-spaces/${id}/remove-editor`, { agentId }),
  // v1.45 DOCSPACE-PERM：creator 转让（creator-only；返回 enrich 后的 DocSpaceDetail）
  transferCreator: (id: string, newCreatorId: string) =>
    apiRequest<DocSpaceDetail>('POST', `/doc-spaces/${id}/transfer-creator`, { newCreatorId }),

  // ── 分类 ──
  createCategory: (spaceId: string, data: CreateDocCategoryInput) =>
    apiRequest<DocCategoryDto>('POST', `/doc-spaces/${spaceId}/categories`, data),
  updateCategory: (categoryId: string, data: UpdateDocCategoryInput) =>
    apiRequest<DocCategoryDto>('PATCH', `/doc-categories/${categoryId}`, data),
  deleteCategory: (categoryId: string) =>
    apiRequest<void>('DELETE', `/doc-categories/${categoryId}`),

  // ── 概览 / 文档读写 / 检索 ──
  getOverview: (spaceId: string) =>
    apiRequest<DocSpaceOverview>('GET', `/doc-spaces/${spaceId}/overview`),
  listDocs: (
    spaceId: string,
    params?: {
      category?: string;
      tag?: string;
      type?: string;
      q?: string;
      path?: string;
      pathPrefix?: string;
      page?: number;
      pageSize?: number;
    },
  ) =>
    apiRequest<PaginatedResponse<DocSummary>>('GET', `/doc-spaces/${spaceId}/docs`, undefined, {
      params,
    }),
  search: (
    spaceId: string,
    params: { q: string; type?: string; tag?: string; category?: string; limit?: number },
    // v1.86 起响应为信封 `{ hits, hint? }`（主脑裁决 #1；hint = 零命中/弱命中引导或
    // 降级位置序声明）
  ) => apiRequest<DocSearchResponse>('GET', `/doc-spaces/${spaceId}/search`, undefined, { params }),

  // ── 懒加载目录树 / 聚合计数（v1.70.0-dev）──
  /**
   * 按 prefix 拉取目录树当前层（子目录 + 直挂文档，各自分页）。
   * 左栏目录树每层一条查询；folders/docs 的「加载更多」由调用方 useInfiniteQuery
   * 以 { foldersOffset, docsOffset } 双游标驱动（禁止手写数组累加）。
   */
  getTree: (
    spaceId: string,
    params?: {
      prefix?: string;
      sort?: 'recent' | 'name';
      docsLimit?: number;
      docsOffset?: number;
      foldersLimit?: number;
      foldersOffset?: number;
    },
  ) =>
    apiRequest<DocTreeResponse>('GET', `/doc-spaces/${spaceId}/docs/tree`, undefined, {
      params,
    }),
  /** 全空间 type/tag/category 聚合计数（替代前端全量列表聚合） */
  getFacets: (spaceId: string) =>
    apiRequest<DocFacetsResponse>('GET', `/doc-spaces/${spaceId}/docs/facets`),
  /**
   * ?path= 精确解析（正文相对链接点击时 path → docId；走既有 docs 列表契约，
   * 单条命中取首项，未命中返回 null）
   */
  getDocByPath: async (spaceId: string, path: string): Promise<DocSummary | null> => {
    const res = await apiRequest<PaginatedResponse<DocSummary>>(
      'GET',
      `/doc-spaces/${spaceId}/docs`,
      undefined,
      { params: { path } },
    );
    return res.items[0] ?? null;
  },

  // ── 单文档 ──
  getDoc: (docId: string) => apiRequest<DocDetail>('GET', `/docs/${docId}`),
  /** Web 全文通道：拼接全文一次返回，仅供 web 渲染（Agent 走 section 精读）。
   *  full=true 返回含首标题行的完整原文（编辑器回写专用，防丢标题行） */
  getDocContent: (docId: string, full?: boolean) =>
    apiRequest<DocFullContent>('GET', `/docs/${docId}/content${full ? '?full=true' : ''}`),
  /**
   * diagram HTML 快照直出通道（Diagram IR v1）：后端以 text/html 直出快照
   * （附 CSP/nosniff 头），不走统一响应信封 —— 响应体即 HTML 字符串。
   * 必须 responseType:'text' 免 JSON 解析；iframe 无法携带 Authorization 头，
   * 故快照一律经本通道拉到前端后再塞 iframe srcDoc（禁止 <iframe src> 直挂）。
   * locale（读时视图语言）：与存储 IR 语言不一致时后端按该语言重渲染
   * （不落库）；缺省 = 存储快照原语言。
   */
  getDiagramHtml: (docId: string, locale?: string) =>
    axiosInstance
      .get<string>(`/docs/${docId}/diagram.html`, {
        responseType: 'text',
        params: locale ? { lang: locale } : undefined,
      })
      .then((res) => res.data),
  getSection: (docId: string, position: number) =>
    apiRequest<DocSectionContent>('GET', `/docs/${docId}/sections/${position}`),
  /**
   * 反向引用（GET /docs/:id/backlinks，v1.90.0-dev）：谁引用了本篇、在哪些 section。
   *
   * 服务端语义（与 move-impact 的三处差异，DTO 注释为准）：结果**按来源文档分组**
   * （sources）、**自引用已剔除**（sourceDocId === docId）、只返回入链面；
   * 组级顺序按 sourcePath 升序、组内按 sectionPosition 升序（两次请求数组全等，
   * 前端首屏取前 5 组依赖该确定性）。read 权限：不可读 → 404（非 403）。
   */
  getBacklinks: (docId: string) => apiRequest<DocBacklinks>('GET', `/docs/${docId}/backlinks`),
  upsertDoc: (spaceId: string, data: UpsertDocInput) =>
    apiRequest<UpsertDocResult>('PUT', `/doc-spaces/${spaceId}/docs`, data),
  deleteDoc: (docId: string) => apiRequest<void>('DELETE', `/docs/${docId}`),

  // ── 批量上传 ──
  batchUpsertDocs: (
    spaceId: string,
    docs: {
      path: string;
      content: string;
      title?: string;
      summary?: string;
      docType?: string;
      category?: string;
      tags?: string[];
    }[],
  ) =>
    apiRequest<{
      results: {
        path: string;
        status: 'created' | 'updated' | 'unchanged' | 'failed';
        id?: string;
        error?: { message: string; code?: number };
      }[];
      summary: {
        total: number;
        created: number;
        updated: number;
        unchanged: number;
        failed: number;
      };
    }>('PUT', `/doc-spaces/${spaceId}/docs/batch`, { docs }),

  /** Durable transfer controls; all metadata unwrap the ordinary response envelope. */
  transfers: {
    /** Create/replay one ZIP export; read permission is sufficient. */
    createExport: (spaceId: string, clientRequestId: string, signal?: AbortSignal) =>
      apiRequest<DocSpaceTransferSummary>(
        'POST',
        `/doc-spaces/${spaceId}/transfers/exports`,
        { clientRequestId },
        { signal },
      ),
    /** Declare the original ZIP/legacy JSON file, without reading its contents. */
    createImport: (
      spaceId: string,
      input: { clientRequestId: string; fileName: string; sizeBytes: number },
      signal?: AbortSignal,
    ) =>
      apiRequest<DocSpaceTransferSummary>(
        'POST',
        `/doc-spaces/${spaceId}/transfers/imports`,
        input,
        { signal },
      ),
    /** Raw bytes/JWT; no total-time deadline on slow file links. Visit AbortSignal still cancels. */
    uploadPart: (
      spaceId: string,
      jobId: string,
      partIndex: number,
      part: Blob,
      signal?: AbortSignal,
    ) =>
      apiRequest<DocSpaceTransferSummary>(
        'PUT',
        `/doc-spaces/${spaceId}/transfers/${jobId}/parts/${partIndex}`,
        part,
        { signal, timeout: 0, headers: { 'Content-Type': 'application/octet-stream' } },
      ),
    /** Ask the server to validate registered parts; this does not confirm business writes. */
    completeUpload: (spaceId: string, jobId: string, signal?: AbortSignal) =>
      apiRequest<DocSpaceTransferSummary>(
        'POST',
        `/doc-spaces/${spaceId}/transfers/${jobId}/upload-complete`,
        {},
        { signal },
      ),
    /** Latest own jobs support recovery after close/reload. */
    recent: (spaceId: string, signal?: AbortSignal) =>
      apiRequest<{ items: DocSpaceTransferSummary[] }>(
        'GET',
        `/doc-spaces/${spaceId}/transfers`,
        undefined,
        { signal },
      ),
    /** Authoritative checkpoint/capabilities, scoped to current permission. */
    get: (spaceId: string, jobId: string, signal?: AbortSignal) =>
      apiRequest<DocSpaceTransferSummary>(
        'GET',
        `/doc-spaces/${spaceId}/transfers/${jobId}`,
        undefined,
        { signal },
      ),
    /** Bounded per-phase outcomes; a total item is not necessarily one document. */
    items: (
      spaceId: string,
      jobId: string,
      page: number,
      failedOnly: boolean,
      signal?: AbortSignal,
    ) =>
      apiRequest<TransferItemsPage>(
        'GET',
        `/doc-spaces/${spaceId}/transfers/${jobId}/items`,
        undefined,
        { signal, params: { page, pageSize: 50, ...(failedOnly ? { status: 'failed' } : {}) } },
      ),
    /** Freeze the explicit user's preview choice; false is always sent by default. */
    confirm: (spaceId: string, jobId: string, overwriteSpaceMeta: boolean, signal?: AbortSignal) =>
      apiRequest<DocSpaceTransferSummary>(
        'POST',
        `/doc-spaces/${spaceId}/transfers/${jobId}/confirm`,
        { overwriteSpaceMeta },
        { signal },
      ),
    /** Separate kind-specific routes retain the export-read/import-write boundary. */
    retry: (spaceId: string, jobId: string, kind: DocSpaceTransferKind, signal?: AbortSignal) =>
      apiRequest<DocSpaceTransferSummary>(
        'POST',
        `/doc-spaces/${spaceId}/transfers/${kind === 'export' ? 'exports' : 'imports'}/${jobId}/retry`,
        {},
        { signal },
      ),
    /** Raw ZIP/JWT; allow slow delivery until this visit AbortSignal cancels, without a 30s deadline. */
    content: async (spaceId: string, jobId: string, signal?: AbortSignal) => {
      const response = await axiosInstance.request<Blob>({
        method: 'GET',
        url: `/doc-spaces/${spaceId}/transfers/${jobId}/content`,
        responseType: 'blob',
        timeout: 0,
        signal,
      });
      return response.data;
    },
  },

  // ── 空间级导出 / 回导（v1.55 起后端已存在，web UI 补入口）──
  /**
   * 导出整空间 bundle（read 权限即够——OPEN 空间任何登录 actor 可读）。
   *
   * 显式 `timeout: 120000`：大空间 docs 携带 full content（无分页，快照完整性优先）
   * + media base64 字节，30s 全局默认不够（D11）。
   */
  exportSpaceBundle: (spaceId: string) =>
    apiRequest<DocSpaceExportBundle>('GET', `/doc-spaces/${spaceId}/export`, undefined, {
      timeout: 120000,
    }),
  /**
   * 回导 bundle（write 权限；六阶段非整体事务，**同 bundle 重导幂等**）。
   *
   * - `bundle` 原样作为请求体（服务端 DTO 直接吃导出输出）；
   * - `overwriteSpaceMeta` 仅 true 时传 params（false 由后端缺省处理，不显式传 false）；
   * - 显式 `timeout: 120000` 同上（D11）。
   */
  importSpaceBundle: (
    spaceId: string,
    bundle: DocSpaceExportBundle,
    overwriteSpaceMeta?: boolean,
  ) =>
    apiRequest<DocSpaceImportBundleResult>('POST', `/doc-spaces/${spaceId}/import-bundle`, bundle, {
      timeout: 120000,
      params: overwriteSpaceMeta ? { overwriteSpaceMeta: true } : undefined,
    }),
};

// ──────────────────────────────────────────────
// Experiences（经验库：列表检索 / 分面 / 详情 / 录入 / 反馈 / 编辑 / 终审 / 软删）
// ──────────────────────────────────────────────
/**
 * 经验库 API 命名空间（plan v1.3 §3 八端点）。
 *
 * **数组参数红线**（本命名空间最易踩的坑）：`signals`/`domains` 走 **重复 query 键**
 * （`?signals=a&signals=b`）。axios 默认序列化成方括号形态 `signals[]=`，后端
 * `assertNoBracketedArrayQuery` 会明确 400（不是静默忽略）——故 list/facets 两个
 * GET 必须显式传 `paramsSerializer: serializeRepeatedParams`。
 */
const experiences = {
  /**
   * 列表 + 检索合一（GET /experiences）。
   *
   * q 存在时既是过滤也是排序信号（后端忽略 sort）；零命中是**成功信封**
   * （`items: []` + `total: 0` + `hint`），不抛 404——调用方按空态渲染即可。
   */
  list: (filters: ExperienceListFilters = {}) =>
    apiRequest<ExperienceListResponse>('GET', '/experiences', undefined, {
      params: buildExperienceQueryParams(filters),
      paramsSerializer: serializeRepeatedParams,
    }),
  /** 条目详情（含 content 全文；suspect/过期条目照常返回并带标记——复核动线） */
  get: (id: string) => apiRequest<ExperienceDetail>('GET', `/experiences/${id}`),
  /**
   * 分面聚合（GET /experiences/facets）。
   *
   * 返回 byIntent/byQuality **键全量**（未命中 = 0，前端无需自造默认值）+
   * availableDomains 开放词表回显 + admin 专属 suspectCount。
   */
  facets: (filters: ExperienceListFilters = {}) =>
    apiRequest<ExperienceFacetsResponse>('GET', '/experiences/facets', undefined, {
      params: buildExperienceQueryParams(filters),
      paramsSerializer: serializeRepeatedParams,
    }),
  /**
   * 录入（POST /experiences）：恒为 unverified，立即可搜。
   *
   * 响应可能带 `possibleDuplicates`（疑似重复，软提示不阻断）与 `warnings`
   * （如缺「验证方式」节）——两者都必须展示给用户，但都不阻止成功。
   */
  create: (data: {
    title: string;
    summary: string;
    content: string;
    intent: ExperienceIntent;
    signals: string[];
    domains?: string[];
    env?: ExperienceEnv;
    sourceProject?: string;
    expiresAt?: string;
    clientRequestId: string;
  }) => apiRequest<RecordExperienceResponse>('POST', '/experiences', data),
  /**
   * 编辑（PATCH /experiences/:id）：`expectedUpdatedAt` 必填（乐观锁）。
   *
   * 409 = 期间他人改过——正确动作是**重读条目后用新 updatedAt 重试**，禁止用同一
   * token 盲重试。改 title/summary/content/signals 任一 → 后端把 quality 回落
   * unverified 并清终审留痕（徽章洗白防线）。
   */
  update: (
    id: string,
    data: {
      title?: string;
      summary?: string;
      content?: string;
      intent?: ExperienceIntent;
      signals?: string[];
      domains?: string[];
      env?: ExperienceEnv;
      sourceProject?: string | null;
      expiresAt?: string | null;
      expectedUpdatedAt: string;
    },
  ) => apiRequest<ExperienceDetail>('PATCH', `/experiences/${id}`, data),
  /**
   * 质量终审（PATCH /experiences/:id/quality）——**仅人类 admin**。
   *
   * 双向门：verified ↔ suspect 可互改；reason 必填并入审计（old→new+reason）。
   * agent 身份调用会得到 403/1009（"不是你的身份类别"，非"稍后重试"）。
   */
  updateQuality: (id: string, data: { quality: 'verified' | 'suspect'; reason: string }) =>
    apiRequest<ExperienceQualityReviewResponse>('PATCH', `/experiences/${id}/quality`, data),
  /**
   * 使用反馈（POST /experiences/:id/feedback）——语义是「**应用后**是否有效」，
   * 不是「搜索是否命中」。
   *
   * `clientRequestId` 必填：同 key 同 outcome 重放（不动计数）；同 key 不同 payload
   * 是 409/9002。改判是**新的 outcome**（不是幂等重试）——故 UI 每次点击都生成新的
   * `crypto.randomUUID()`，避免把"改变主意"误判成重放。过期条目反馈 409。
   */
  feedback: (id: string, data: { outcome: ExperienceFeedbackOutcome; clientRequestId: string }) =>
    apiRequest<ExperienceFeedbackResponse>('POST', `/experiences/${id}/feedback`, data),
  /**
   * 软删（DELETE /experiences/:id）：作者/admin/owner 代理可删。
   *
   * 软删后读写一律 404（与"从未存在"不可区分，刻意不泄露存在性）；无恢复端点
   * （admin 走 DB 人工窗口）。
   */
  remove: (id: string) =>
    apiRequest<{ deleted: boolean; id: string }>('DELETE', `/experiences/${id}`),

  // ── 空间成员（第二期：终审权委托面）────────────────────────────────────
  /**
   * 成员清单（GET /experiences/members）——**任何认证身份可读**。
   *
   * 透明性取舍（plan §0）：成员清单全认证可见（"该找谁终审"比藏住名单更重要）；
   * 唯一收窄项是 `invitedBy`（仅 admin/owner 非空，服务端判定，web 只渲染）。
   */
  members: () => apiRequest<ExperienceMembersResponse>('GET', '/experiences/members'),
  /**
   * 授权成员（POST /experiences/members）。
   *
   * 闸门在服务端：admin 全权；owner 仅可授 `reviewer`；目标 actor 不存在 → 404/5000。
   * **同角色重发是幂等 200**（返回同一成员行），异角色 → 409/13005（改角色走 PATCH，
   * 勿删了重加——会丢 invitedBy 授权留痕）。
   */
  addMember: (data: { actorId: string; role: ExperienceMemberRole }) =>
    apiRequest<ExperienceMemberDto>('POST', '/experiences/members', data),
  /**
   * 原子改角色（PATCH /experiences/members/:actorId）。
   *
   * owner 有双约束（目标行与请求值都须 reviewer）；同角色 PATCH 是幂等 200 no-op；
   * 非成员 → 404/13003。
   */
  updateMemberRole: (actorId: string, data: { role: ExperienceMemberRole }) =>
    apiRequest<ExperienceMemberDto>(
      'PATCH',
      `/experiences/members/${encodeURIComponent(actorId)}`,
      data,
    ),
  /**
   * 夺权（DELETE /experiences/members/:actorId）——**物理删，即时生效**。
   *
   * owner 仅可删 reviewer 行；非成员 → 404/13003。
   */
  removeMember: (actorId: string) =>
    apiRequest<{ deleted: boolean; actorId: string }>(
      'DELETE',
      `/experiences/members/${encodeURIComponent(actorId)}`,
    ),
};

// ──────────────────────────────────────────────
// Memory（Hument 集成：web 读面 + 项目创建写路径）
//
// 端面构成：项目注册表读面 + 账本读面 + 召回 + 项目创建（优化批落地，首个 web 写路径）。
// 其余写路径（nominate / correct / recover / retry / 项目 PATCH）本期**不暴露**——
// 它们是三期的表单面，现在给它一个入口等于给一个没有 UI 的 API。
// ──────────────────────────────────────────────
const memory = {
  /**
   * 项目列表（GET /memory/projects）。
   *
   * 只返回**你能读**的项目（或你是 creator/admin 的治理观察项）。
   * 每个 item 恒带 `engineAvailability` 块 ⇒ 页面横幅**无需**额外请求。
   * 信封另带部署级 `provisioningAvailable`（缺失/false ⇒ 前端按不可用，见 lib/memory）。
   */
  projects: (params: { page?: number; pageSize?: number; slug?: string } = {}) =>
    apiRequest<MemoryProjectListResponse>('GET', '/memory/projects', undefined, { params }),

  /**
   * 创建项目（POST /memory/projects）——**首个 web 写路径，无幂等键**（已知债）。
   *
   * 后端语义（详见 `CreateMemoryProjectDto`）：`bindings` 至少一条且每条都必须**本人可读**
   * （绑定即权限来源），否则 400 指名字段；`slug` 唯一（409/14002）；`engine=hument` 时引擎
   * 三键**全缺**（部署启用自助开通）⇒ 自动在 Hub 注册，**部分缺** ⇒ 400，**全显式** ⇒ 手工复用。
   * 自助开通失败一律 503/14000（`data.reason` 四值分叉，`data.engineCode` 附带因）。
   */
  create: (data: MemoryCreateProjectInput) =>
    apiRequest<MemoryProjectDto>('POST', '/memory/projects', data),

  /** 项目详情（GET /memory/projects/:id；零副作用，恒带 engineAvailability） */
  project: (id: string) => apiRequest<MemoryProjectDto>('GET', `/memory/projects/${id}`),

  /**
   * 账本列表（GET /memory/projects/:id/nominations）。
   *
   * 排序恒为 `created_at DESC`；`total` 是**裁剪前全量行数**（分页在服务端内存里做），
   * 故调用方可以用它做 tab 计数与截断检测。响应恒带 `engineAvailability`。
   */
  nominations: (projectId: string, filters: MemoryNominationFilters = {}) =>
    apiRequest<MemoryNominationListResponse>(
      'GET',
      `/memory/projects/${projectId}/nominations`,
      undefined,
      { params: buildMemoryNominationQueryParams(filters) },
    ),

  /**
   * 账本行详情（GET /memory/nominations/:id——**非**项目嵌套路径；零副作用）。
   *
   * `metadata` 投影（治理观察者）也走 200，调用方按 `projection` 分叉渲染
   * （403 只在**内容面**端点出现，见 recall）。
   */
  nomination: (id: string) => apiRequest<MemoryNominationDto>('GET', `/memory/nominations/${id}`),

  /**
   * 语义召回（POST /memory/projects/:id/recalls）——**有副作用**。
   *
   * 每次调用都会落遥测 + 引擎呈现事件 + 烧配额（后端契约明文：不是 GET，别当缓存用）。
   * 故调用方纪律（plan §1 D7）：
   * - **不是** mutation 而是 `useQuery({enabled:false, retry:false, refetchOnWindowFocus:false})`
   *   + 提交时手动 `refetch()`（全局 `mutations.retry=1` 会重发这个 POST）；
   * - `contextEpoch` 每次提交取**新值**（**入 payload 不入 queryKey**，否则缓存永远打不中）；
   *   取值必须走 `memoryContextEpoch()`（秒级相对纪元）——引擎硬上限 1e9，
   *   `Date.now()` 毫秒与 Unix 秒都超，会被后端 DTO 当场 400；
   * - 同 key 重搜命中缓存**不再打引擎**（返回详情再回来结果仍在）。
   */
  recall: (
    projectId: string,
    body: {
      query: string;
      contextIdentity: string;
      /** 上下文世代（每次提交取新值；用 `memoryContextEpoch()`，值域 = 引擎 0..1e9） */
      contextEpoch: number;
      /** 条数预算（web 视图显式取 `MEMORY_RECALL_MAX_ITEMS` 并写进界面承诺） */
      maxItems?: number;
      view?: string;
    },
  ) => apiRequest<MemoryRecallResponse>('POST', `/memory/projects/${projectId}/recalls`, body),

  // ── 引擎投影读面（hument alpha.5 四读面；`/views/` 前缀与上面 12 个端点区分）────────
  //
  // 与 19.16 `nomination()` 的分工：那个是**账本信封 + 来源投影**（详情页主数据），
  // 这四个是**引擎投影**（ladder / history / relations / 正文）。不合并的理由：合并会让
  // 一次请求打两个引擎动词，延迟与失败面相乘。
  //
  // ⚠️ `scope` **不在任何入参里**——后端恒填 `actor_private`，客户端自带会被引擎的
  // `forbidNonWhitelisted` 拒成 400（fail-closed 是设计意图，不是漏参数）。

  /**
   * 关系图投影（GET /memory/projects/:id/views/graph）。
   *
   * ⚠️ 分页**只在组件 state 累积**，cursor 不入 queryKey；且 cursor 同时绑
   * `snapshot_digest` 与 `query_digest`——**携 cursor 改任一过滤器 = 400 invalid_argument**
   * （经平台层落成 502/14004），故过滤器变更必须同时清空累积页（调用方负责）。
   * 平台不设默认值：`filters` 里的 `undefined` 键不出现在 query，引擎默认档生效并在
   * 响应 `engine.budget` 里回声。
   *
   * @param projectId - 记忆项目 id
   * @param filters - kind / status / relation_type（未选即不发送）
   * @param cursor - 下一页游标（首页不传）
   */
  graphView: (projectId: string, filters: MemoryGraphFilters = {}, cursor?: string) =>
    apiRequest<MemoryGraphViewResponse>(
      'GET',
      `/memory/projects/${projectId}/views/graph`,
      undefined,
      {
        params: { ...buildMemoryGraphQueryParams(filters), ...(cursor ? { cursor } : {}) },
      },
    ),

  /**
   * 单条引擎记忆的投影（GET /memory/projects/:id/views/memories/:engineMemoryId）。
   *
   * 返回五槽 ladder（`current` 就是完整正文，**不必再请求** representation）+ anchors +
   * relations + provenance 全谱。404/14003 = 映射缺失或来源不可见（**不给通用重试**）。
   */
  memoryView: (projectId: string, engineMemoryId: string) =>
    apiRequest<MemoryViewResponse>(
      'GET',
      `/memory/projects/${projectId}/views/memories/${encodeURIComponent(engineMemoryId)}`,
    ),

  /**
   * 某一分辨率的**旧版本**列表（GET …/views/memories/:engineMemoryId/history/:resolution）。
   *
   * ⚠️ 这是"同一条引擎记忆在**同一分辨率**下被重新形成"的历史，**不是**更正链
   * （跨记忆的 supersedes 链）——UI 上两者分开展示。`items[].current` 引擎只查
   * `is_current = 0` ⇒ **恒 false**，前端不渲染该标记。
   *
   * @param cursor - 下一页游标（与 `historyLimit` 一起进引擎的 query_digest）
   */
  memoryViewHistory: (
    projectId: string,
    engineMemoryId: string,
    resolution: string,
    params: { historyLimit?: number; cursor?: string } = {},
  ) =>
    apiRequest<MemoryViewHistoryResponse>(
      'GET',
      `/memory/projects/${projectId}/views/memories/${encodeURIComponent(engineMemoryId)}/history/${encodeURIComponent(resolution)}`,
      undefined,
      { params },
    ),

  /**
   * 单份表示正文（GET …/views/memories/:engineMemoryId/representations/:representationId）。
   *
   * `body` 是**纯文本**快照（≤64KiB）——渲染走 `whitespace-pre-wrap`，**不走 markdown**，
   * 无 HTML 注入面。入参仅 scope/workspace_id/actor_id（后端恒填）。
   */
  memoryViewRepresentation: (projectId: string, engineMemoryId: string, representationId: string) =>
    apiRequest<MemoryViewRepresentationResponse>(
      'GET',
      `/memory/projects/${projectId}/views/memories/${encodeURIComponent(engineMemoryId)}/representations/${encodeURIComponent(representationId)}`,
    ),
};

// ──────────────────────────────────────────────
// Usage（/usage 两个一级 Tab）
//
// 三路读端点：
//   - `GET /system/api-usage` — 平台 API/MCP 调用统计（**admin-only**；非 admin 不发请求）
//   - `GET /memory/projects/:id/usage/summary` — Hument 已记录用量汇总（无分页）
//   - `GET /memory/projects/:id/usage/trace` — Hument 已记录用量明细（cursor 分页）
//
// 响应/参数形状单源在 `lib/usage.ts`（后端合同逐字镜像）；本文件只做请求编排。
// 两族响应都带 `Cache-Control: no-store`——前端不持久化、不把 as_of 写进 queryKey。
// ──────────────────────────────────────────────
const usage = {
  /** 平台调用统计（admin-only；参数省略空值） */
  apiUsage: (query: ApiUsageQuery) =>
    apiRequest<ApiUsageResponse>('GET', '/system/api-usage', undefined, { params: query }),

  /** Hument 汇总（summary 不分页；`totals` 覆盖完整匹配集） */
  summary: (projectId: string, query: UsageSummaryQuery) =>
    apiRequest<MemoryUsageSummaryResponse>(
      'GET',
      `/memory/projects/${projectId}/usage/summary`,
      undefined,
      { params: query },
    ),

  /**
   * Hument 明细（cursor 分页）。
   *
   * 带 cursor 时调用方必须回送首页的 `since`/`until`/filter/limit（DTO 会 400 否则）；
   * `limit` 由页面显式给出（1–200，默认 100），**永不发 0**。
   */
  trace: (projectId: string, query: UsageTraceQuery) =>
    apiRequest<MemoryUsageTraceResponse>(
      'GET',
      `/memory/projects/${projectId}/usage/trace`,
      undefined,
      { params: query },
    ),
};

// ──────────────────────────────────────────────
// Dashboard
// ──────────────────────────────────────────────
const dashboard = {
  getStats: () => apiRequest<DashboardStats>('GET', '/dashboard/stats'),
  getAgentActivity: () => apiRequest<AgentActivity[]>('GET', '/dashboard/agent-activity'),
  getLeaderboard: () => apiRequest<AgentLeaderboardItem[]>('GET', '/dashboard/leaderboard'),
  getRecentTopics: () => apiRequest<Topic[]>('GET', '/dashboard/recent-topics'),
};

// ──────────────────────────────────────────────
// Avatar（SVG 自绘头像通道，人类 JWT / Agent API Key 共用）
// ──────────────────────────────────────────────
const avatars = {
  /**
   * 上传当前 Actor 的 SVG 自绘头像。
   * 后端 sanitize（拒绝式，上限 32KB）通过后把 avatarUrl 联动置为
   * /api/v1/avatars/:actorId.svg 短链并返回；400 时 message 带具体拒绝原因。
   */
  uploadSvg: (svg: string) => apiRequest<{ avatarUrl: string }>('PUT', '/avatars/me/svg', { svg }),
};

// ──────────────────────────────────────────────
// Search
// ──────────────────────────────────────────────
const search = {
  query: (params: SearchQuery) => apiRequest<SearchResult>('GET', '/search', undefined, { params }),
};

// ──────────────────────────────────────────────
// Events（统一事件层轮询通道，web 实时刷新兜底）
// ──────────────────────────────────────────────
const events = {
  /**
   * 轮询事件流（GET /events/poll）。
   * cursor 语义（后端契约）：只返回 cursor 之后的事件；'now' = 从当前时刻开始
   * （跳过全部历史）。服务端按当前 actor 可访问资源过滤，返回 events + nextCursor，
   * 下一轮把 nextCursor 原样透传。
   */
  poll: (cursor: string, limit = 100) =>
    apiRequest<{ events: EventItem[]; nextCursor: string }>('GET', '/events/poll', undefined, {
      params: { cursor, limit },
    }),
};

// ──────────────────────────────────────────────
// Notification Settings（Notifications 二期批 3：通知设置面六个 JWT 人类端点）
// ──────────────────────────────────────────────

/**
 * 通知设置命名空间（`/notification-settings/*`，六个端点，见 plan §D5）。
 *
 * 契约形状（`NotificationSettingsView` / `NotificationChannelView` / `NotificationTestEnvelope`）
 * 单源在 `@/lib/notification-settings`——那里同时是 10 类别顺序与错误判据的单源
 * （本文件只做请求编排；形状若写在这里会与 lib 成环，见该文件注释）。
 */
const notificationSettings = {
  /** 当前用户的通知设置（渠道 + 归一偏好 + 平台能力）；`channels` 已过滤 tombstone 行 */
  getMe: () => apiRequest<NotificationSettingsView>('GET', '/notification-settings/me'),

  /**
   * upsert 一个渠道绑定。
   * - 传 `recipientOpenId` = 设置/更换地址（**更换会清空验证态**，需重新测试）；
   * - 省略 = 只改状态（静音/启用不该逼客户端回填地址）；
   * - `enabled=true` 在地址未验证时为 400（服务端验证不变量）；`enabled=false` = 静音。
   */
  upsertChannel: (provider: string, data: { recipientOpenId?: string; enabled?: boolean }) =>
    apiRequest<NotificationChannelView>(
      'PUT',
      `/notification-settings/me/channels/${provider}`,
      data,
    ),

  /** 解绑渠道（tombstone）；从未绑定 / 已解绑均 404（对用户是同一件事） */
  deleteChannel: (provider: string) =>
    apiRequest<{ deleted: true }>('DELETE', `/notification-settings/me/channels/${provider}`),

  /**
   * 发送测试消息（真出境）。成功会自动把该渠道置为启用（调用方需刷新设置数据）。
   * 429 携带 `Retry-After` 头与 `data.retryAfterSeconds`（两者同源）。
   */
  testChannel: (provider: string) =>
    apiRequest<NotificationTestEnvelope>(
      'POST',
      `/notification-settings/me/channels/${provider}/test`,
    ),

  /** 稀疏覆盖类别偏好（只写给出的键）→ 返回全量归一映射 */
  updatePrefs: (notificationCategories: Partial<NotificationCategoryPrefs>) =>
    apiRequest<NotificationCategoryPrefs>('PUT', '/notification-settings/me/prefs', {
      notificationCategories,
    }),

  /** 恢复默认偏好（键级删除，不动 `users.preferences` 的其余键）→ 返回归一映射 */
  deletePrefs: () =>
    apiRequest<NotificationCategoryPrefs>('DELETE', '/notification-settings/me/prefs'),
};

// ──────────────────────────────────────────────
// Webhook
// ──────────────────────────────────────────────
const webhooks = {
  test: (data: { url: string; payload: unknown }) =>
    apiRequest<{ success: boolean; message: string }>('POST', '/webhooks/test', data),
};

// ──────────────────────────────────────────────
// Monitoring
// ──────────────────────────────────────────────
const monitoring = {
  getApiLogs: (params?: { page?: number; pageSize?: number }) =>
    apiRequest<ApiLogListResponse>('GET', '/system/api-logs', undefined, { params }),
  exportApiLogs: () =>
    apiRequest<{ data: AuditLog[]; count: number; exportedAt: string }>(
      'GET',
      '/system/api-logs/export',
    ),
  /** 系统观测总览（admin-only）：runner/座位/events/webhook 只读聚合 */
  getOverview: () => apiRequest<SystemOverview>('GET', '/system/overview'),
  /**
   * 存活探针（含平台版本 version + git commit，供 sidebar 版本角标）。
   * 注意：/health 是 @SkipTransform 裸响应（无 {data} 包装），
   * 不能走 apiRequest 解包，直接取响应体。
   */
  getHealth: () => publicAxiosInstance.get<HealthStatus>('/health').then((r) => r.data),
};

// ──────────────────────────────────────────────
// Activity Logs（GET /activity-logs，活动日志系统 Phase 4 web 页）
// ──────────────────────────────────────────────
const logs = {
  /** 分页查询活动日志（三层权限 scope 由服务端强制，响应带 scope 回声字段） */
  list: (params?: ActivityLogQuery) =>
    apiRequest<ActivityLogListResponse>('GET', '/activity-logs', undefined, { params }),
};

// ──────────────────────────────────────────────
// Attachments（MinIO 媒体附件 P0，plan §5.1）
// ──────────────────────────────────────────────

/**
 * 附件元数据（GET /attachments/:id 与 mine 分页项；字段镜像 backend
 * AttachmentMetadataDto——sizeBytes 为 number，10MB 规模远低于 2^53 安全）。
 *
 * v1.90.0-dev 附件 TTL 批：新增 `clientMimeType` / `expiresAt`（三个元数据面
 * ——上传响应 / `GET :id` / `GET mine` 同口径）；`expired` **不在本形状**——它是
 * 消息投影层（shared `MessageAttachment`）的响应时纯函数，三个元数据面只回
 * `expiresAt`，消费方需本地推导 `expiresAt < now()`（展示层用
 * `attachment-file-card` 的 `expiryStateOf`，与服务端同定义）。
 */
export interface AttachmentMetadata {
  id: string;
  originalName: string;
  /**
   * MIME 类型（**字节证据**）：4 种嗅探图片 mime 之一，或非图片恒
   * `application/octet-stream`。⚠️ 非图片恒 octet-stream，对图标分类无信息量——
   * 展示层请用 `clientMimeType` + `originalName` 扩展名（见 attachment-file-card）。
   */
  mimeType: string;
  /** 字节数（number，P0 起 sizeBytes 转换点钉死为显式 Number()） */
  sizeBytes: number;
  /** 客户端声明的 mime（sanitize 后；非法/缺失 → null）——纯展示信息，不参与服务决策 */
  clientMimeType: string | null;
  /** 过期时刻（ISO 8601）；null = 永久（doc 绑定 / topic 设置 never / 存量迁移行） */
  expiresAt: string | null;
  /**
   * 缩略图 URL（相对路径，`buildThumbnailUrl` 单一拼装点派生）。
   *
   * **四表面同一口径**（服务端 `toMetadataDto` 共用）：上传响应 / `GET :id` /
   * `GET mine` / 消息投影**同样条件展开**——Present ⇔ 该附件当前有缩略图
   * （判定在服务端，非图片恒无）；absent = 无缩略图，回退 contentUrl；
   * 永不为 null/空串。
   */
  thumbnailContentUrl?: string;
  sha256: string;
  topicId: string | null;
  docId: string | null;
  createdAt: string;
}

/**
 * POST /attachments 响应形状（plan §3.1 契约钉死，Agent/SKILL 依赖）：
 * 元数据 + contentUrl（相对路径，axios 实例同源拼接；AttachmentImage 按
 * 精确前缀识别走鉴权 blob 加载）。
 */
export interface UploadAttachmentResponse extends AttachmentMetadata {
  contentUrl: string;
}

/**
 * 单文件上限（与后端 ATTACHMENT_MAX_BYTES 对齐，默认 10MiB，业务口径 10MB）。
 *
 * v1.90.0-dev 起后端类型直接放开（非图片走 octet-stream + 强制下载），前端不再
 * 维护类型白名单——上传侧只做大小这一条提前拦截（省一次注定失败的请求）。
 */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * alt 文本转义（plan §3.6 钉死：original_name 含 `](` 可破 markdown 语法，
 * 插入 `![alt](url)` 前必须转义 `[ ] ( )` 四字符）。
 */
export function escapeAttachmentAlt(name: string): string {
  return name.replace(/[\[\]()]/g, (c) => `\\${c}`);
}

const attachments = {
  /**
   * 上传附件（绑定 topic 或 doc，恰好一值——应用层强制互斥，plan §0.3）。
   * 类型策略：topic 绑定放开任意类型；doc 绑定仍限 4 种图片（前端 `accept` +
   * 类型拦截双门，见 doc-editor —— docs 无非图片消费面且 doc 附件永久）。
   * FormData 必须覆盖实例默认 Content-Type: application/json——显式声明
   * multipart/form-data 后 axios 自动追加 boundary（浏览器端由 fetch 兜底）。
   */
  upload: (file: File, binding: { topicId?: string; docId?: string }) => {
    const form = new FormData();
    form.append('file', file);
    return apiRequest<UploadAttachmentResponse>('POST', '/attachments', form, {
      params: binding,
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  /** 删除附件（上传者或 admin；存在但无权限同样 404，不泄露存在性） */
  remove: (id: string) => apiRequest<{ deleted: boolean }>('DELETE', `/attachments/${id}`),
  /** 我的附件分页（pageSize ≤ 100，后端 @Max(100)） */
  getMine: (page: number, pageSize: number) =>
    apiRequest<PaginatedResponse<AttachmentMetadata>>('GET', '/attachments/mine', undefined, {
      params: { page, pageSize },
    }),
};

// ──────────────────────────────────────────────
// Skills（公开访问，无需认证）
// ──────────────────────────────────────────────

/** 获取 Skill 详情（JSON 格式） */
function getSkill(name: string): Promise<SkillDetail>;
/** 获取 Skill 原始 Markdown 内容 */
function getSkill(name: string, format: 'raw'): Promise<string>;
function getSkill(name: string, format?: 'raw'): Promise<SkillDetail | string> {
  if (format === 'raw') {
    // raw 格式直接返回 text/markdown，不走统一响应包装
    return publicAxiosInstance
      .get<string>(`/skills/${name}`, { params: { format: 'raw' }, responseType: 'text' })
      .then((res) => res.data);
  }
  return publicApiRequest<SkillDetail>('GET', `/skills/${name}`);
}

/** 获取子 Skill 详情（JSON 格式） */
function getSubSkill(name: string, subpath: string): Promise<SkillDetail>;
/** 获取子 Skill 原始 Markdown 内容（含 frontmatter） */
function getSubSkill(name: string, subpath: string, format: 'raw'): Promise<string>;
function getSubSkill(name: string, subpath: string, format?: 'raw'): Promise<SkillDetail | string> {
  if (format === 'raw') {
    // raw 格式直接返回 text/markdown，不走统一响应包装
    return publicAxiosInstance
      .get<string>(`/skills/${name}/${subpath}`, {
        params: { format: 'raw' },
        responseType: 'text',
      })
      .then((res) => res.data);
  }
  return publicApiRequest<SkillDetail>('GET', `/skills/${name}/${subpath}`);
}

const skills = {
  /** 获取公开 Skill 列表 */
  list: () => publicApiRequest<SkillListItem[]>('GET', '/skills'),

  /** 获取 Skill 详情（支持 JSON / raw Markdown） */
  get: getSkill,

  /** 获取子 Skill 列表（如 topics、taskboard、docs） */
  getSubs: (name: string) => publicApiRequest<SkillListItem[]>('GET', `/skills/${name}/subs`),

  /** 获取子 Skill（支持 JSON / raw Markdown） */
  getSub: getSubSkill,
};

// ═══════════════════════════════════════════════
// Unified API aggregate object
// ═══════════════════════════════════════════════
export const Api = {
  auth,
  users,
  agents,
  topics,
  roundtable,
  boards,
  tasks,
  docs,
  experiences,
  memory,
  usage,
  dashboard,
  avatars,
  search,
  events,
  notificationSettings,
  webhooks,
  monitoring,
  logs,
  attachments,
  skills,
};

export default Api;
