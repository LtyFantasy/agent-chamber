/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 个人设置面（/settings）的读写语义层：资料 / 密码 / SVG 头像 / 通知渠道与偏好。
 * [代码职责] 只用 lib/http.ts 发包，逐字段校验回执；不持有 UI 状态，不拼展示文案。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings；
 *           docs/api-definition.md 的 users / avatars / notification-settings 小节。
 * [关键不变量] ① 读端点缺字段一律 invalid-response，不补默认值；② 写操作的 400/401/404/409/429
 *            原样上抛 HttpError，不在本层改写成「成功」；③ 通知 categories 是 10 键全布尔，
 *            缺键即契约漂移；④ SVG 上限 32KB 由后端裁定，本层只透传。
 * [关联代码] src/lib/http.ts — 唯一 fetch 所有者；src/lib/payload-fields.ts — 字段原语；
 *            src/scenes/settings/* — 唯一消费方；tests/settings.test.tsx — 端点与错误矩阵。
 * [修改检查]
 *   □ 已读权威文档，确认端点与字段语义未变
 *   □ 新增端点前核对后端 DTO；不把上游 4xx 包装成 500
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { HttpError, httpRequest, isRecord } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const profileFields = fieldsFor(() => uiText('settings.profile'));
const avatarFields = fieldsFor(() => uiText('settings.avatarUpload'));
const notifyFields = fieldsFor(() => uiText('settings.notificationSettings'));

/** 当前用户的完整资料投影（`GET /users/me`，比认证壳的 User 多状态与时间字段）。 */
export interface MyProfile {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'editor';
  status: string;
  /** 后端 avatarUrl；站内 SVG 短链由消费方经 resolveApiAssetUrl 解析。 */
  avatar: string | null;
  createdAt: string | null;
  lastLoginAt: string | null;
  preferences: Record<string, unknown>;
}

/** 资料更新载荷；`avatar: null` 清空头像并联动清 SVG（后端语义）。 */
export interface ProfilePatch {
  name?: string;
  avatar?: string | null;
}

/** 通知类别的 10 个键（顺序 = 后端 NOTIFY_CATEGORIES 顺序，渲染顺序以它为准）。 */
export const NOTIFICATION_CATEGORY_KEYS = [
  'task_done',
  'task_created',
  'task_updated',
  'task_assigned',
  'topic',
  'doc_created',
  'doc_updated',
  'doc_deleted',
  'doc_moved',
  'direct',
] as const;

export type NotificationCategoryKey = (typeof NOTIFICATION_CATEGORY_KEYS)[number];

/** 10 键全布尔映射（后端已归一：读取时 10 键恒在）。 */
export type NotificationCategoryPrefs = Record<NotificationCategoryKey, boolean>;

/** 渠道验证态原始值（null = 从未测试）。 */
export type NotificationTestStatus = 'ok' | 'failed' | 'seeded' | null;

/** 渠道绑定来源（env_seed = 部署配置播种）。 */
export type NotificationChannelSource = 'env_seed' | 'user';

/** 飞书渠道视图（`channels[]` 元素；tombstone 行已被后端过滤）。 */
export interface NotificationChannel {
  provider: string;
  recipientAddress: string;
  enabled: boolean;
  lastTestStatus: NotificationTestStatus;
  lastTestAt: string | null;
  source: NotificationChannelSource;
  createdAt: string;
}

/** 平台能力块：只回布尔与部署常量，不回任何凭据。 */
export interface NotificationPlatform {
  providers: { key: string; configured: boolean }[];
  categories: NotificationCategoryKey[];
  webBaseUrl: string | null;
}

/** 归一后的通知偏好。 */
export interface NotificationPrefs {
  categories: NotificationCategoryPrefs;
  defaults: NotificationCategoryKey[];
  relevantScopes: { topics: number; boards: number; spaces: number };
}

/** `GET /notification-settings/me` 完整响应。 */
export interface NotificationSettings {
  channels: NotificationChannel[];
  prefs: NotificationPrefs;
  platform: NotificationPlatform;
}

/** 测试消息信封（`delivered=0` 时 reason 说明降级原因）。 */
export interface NotificationTestEnvelope {
  delivered: 0 | 1;
  channels: string[];
  reason?: string;
}

/** 飞书 provider 标识（值域单源 = 后端 NOTIFY_PROVIDER_TOKENS）。 */
export const FEISHU_PROVIDER = 'feishu';

function parseCategoryKey(value: unknown, path: string): NotificationCategoryKey {
  if (typeof value === 'string' && (NOTIFICATION_CATEGORY_KEYS as readonly string[]).includes(value)) {
    return value as NotificationCategoryKey;
  }
  throw notifyFields.invalid(uiText('settings.unknownNotificationType', { value: path }));
}

/** 归一偏好必须是 10 键全布尔；少一个键说明服务端归一失效，不能猜默认值。 */
function parseCategoryPrefs(value: unknown, path: string): NotificationCategoryPrefs {
  const raw = requireRecord(value, uiText('settings.notificationSettings'), path);
  const result = {} as NotificationCategoryPrefs;
  for (const key of NOTIFICATION_CATEGORY_KEYS) {
    const current = raw[key];
    if (typeof current !== 'boolean') throw notifyFields.invalid(uiText('common.expectedFieldBoolean', { value: path, value2: key }));
    result[key] = current;
  }
  return result;
}

function parseCategoryKeyArray(value: unknown, path: string): NotificationCategoryKey[] {
  if (!Array.isArray(value)) throw notifyFields.invalid(uiText('common.expectedArray', { value: path }));
  return value.map((item, index) => parseCategoryKey(item, `${path}[${index}]`));
}

/** 校验完整资料投影；role 值域与认证壳一致（admin / editor）。 */
export function parseMyProfile(value: unknown): MyProfile {
  const raw = requireRecord(value, uiText('settings.profile'));
  const role = raw.role;
  if (role !== 'admin' && role !== 'editor') throw profileFields.invalid(uiText('settings.invalidRole'));
  const preferences = raw.preferences === undefined
    ? {}
    : requireRecord(raw.preferences, uiText('settings.profile'), 'preferences');
  return {
    id: profileFields.string(raw, 'id'),
    email: profileFields.string(raw, 'email'),
    name: profileFields.string(raw, 'name'),
    role,
    status: profileFields.string(raw, 'status'),
    avatar: profileFields.nullableString(raw, 'avatar'),
    createdAt: profileFields.nullableIso(raw, 'createdAt'),
    lastLoginAt: profileFields.nullableIso(raw, 'lastLoginAt'),
    preferences,
  };
}

function parseTestStatus(value: unknown, path: string): NotificationTestStatus {
  if (value === null || value === undefined) return null;
  if (value === 'ok' || value === 'failed' || value === 'seeded') return value;
  throw notifyFields.invalid(uiText('settings.unknownVerificationStatus', { value: path }));
}

function parseChannel(value: unknown, path: string): NotificationChannel {
  const raw = requireRecord(value, uiText('settings.notificationSettings'), path);
  const source = raw.source;
  if (source !== 'env_seed' && source !== 'user') {
    throw notifyFields.invalid(uiText('settings.invalidSource', { value: path }));
  }
  return {
    provider: notifyFields.string(raw, 'provider', `${path}.provider`),
    recipientAddress: notifyFields.string(raw, 'recipientAddress', `${path}.recipientAddress`),
    enabled: notifyFields.boolean(raw, 'enabled', `${path}.enabled`),
    lastTestStatus: parseTestStatus(raw.lastTestStatus, `${path}.lastTestStatus`),
    lastTestAt: notifyFields.nullableIso(raw, 'lastTestAt', `${path}.lastTestAt`),
    source,
    createdAt: notifyFields.string(raw, 'createdAt', `${path}.createdAt`),
  };
}

/** 校验通知设置完整响应；channels / prefs / platform 三块缺一不可。 */
export function parseNotificationSettings(value: unknown): NotificationSettings {
  const raw = requireRecord(value, uiText('settings.notificationSettings'));
  if (!Array.isArray(raw.channels)) throw notifyFields.invalid(uiText('settings.invalidChannels'));
  const prefs = requireRecord(raw.prefs, uiText('settings.notificationSettings'), 'prefs');
  const scopes = requireRecord(prefs.relevantScopes, uiText('settings.notificationSettings'), 'prefs.relevantScopes');
  const platform = requireRecord(raw.platform, uiText('settings.notificationSettings'), 'platform');
  if (!Array.isArray(platform.providers)) throw notifyFields.invalid(uiText('settings.invalidProviders'));
  return {
    channels: raw.channels.map((item, index) => parseChannel(item, `channels[${index}]`)),
    prefs: {
      categories: parseCategoryPrefs(prefs.categories, 'prefs.categories'),
      defaults: parseCategoryKeyArray(prefs.defaults, 'prefs.defaults'),
      relevantScopes: {
        topics: notifyFields.count(scopes, 'topics', 'prefs.relevantScopes.topics'),
        boards: notifyFields.count(scopes, 'boards', 'prefs.relevantScopes.boards'),
        spaces: notifyFields.count(scopes, 'spaces', 'prefs.relevantScopes.spaces'),
      },
    },
    platform: {
      providers: platform.providers.map((item, index) => {
        const provider = requireRecord(item, uiText('settings.notificationSettings'), `platform.providers[${index}]`);
        return {
          key: notifyFields.string(provider, 'key', `platform.providers[${index}].key`),
          configured: notifyFields.boolean(provider, 'configured', `platform.providers[${index}].configured`),
        };
      }),
      categories: parseCategoryKeyArray(platform.categories, 'platform.categories'),
      webBaseUrl: notifyFields.nullableString(platform, 'webBaseUrl', 'platform.webBaseUrl'),
    },
  };
}

/** 读取完整资料。 */
export async function readMyProfile(token: string, signal: AbortSignal): Promise<MyProfile> {
  return parseMyProfile(await httpRequest({ method: 'GET', path: '/users/me', accessToken: token, signal }));
}

/** 更新资料并返回服务端最新投影（含头像联动结果）。 */
export async function updateMyProfile(
  token: string,
  patch: ProfilePatch,
  signal: AbortSignal,
): Promise<MyProfile> {
  return parseMyProfile(await httpRequest({
    method: 'PATCH',
    path: '/users/me',
    body: patch,
    accessToken: token,
    signal,
  }));
}

/** 修改密码；后端返回裸 `true`，不是对象。 */
export async function changeMyPassword(
  token: string,
  input: { currentPassword: string; newPassword: string },
  signal: AbortSignal,
): Promise<void> {
  const result = await httpRequest({
    method: 'POST',
    path: '/users/me/change-password',
    body: input,
    accessToken: token,
    signal,
  });
  if (result !== true) throw new HttpError('invalid-response', uiText('settings.invalidPasswordResponse'));
}

/** 上传 SVG 自绘头像（≤32KB 由后端裁定），返回新的短链。 */
export async function uploadMyAvatarSvg(
  token: string,
  svg: string,
  signal: AbortSignal,
): Promise<{ avatarUrl: string }> {
  const raw = requireRecord(
    await httpRequest({ method: 'PUT', path: '/avatars/me/svg', body: { svg }, accessToken: token, signal }),
    uiText('settings.avatarUpload'),
  );
  return { avatarUrl: avatarFields.string(raw, 'avatarUrl') };
}

/** 读取通知设置。 */
export async function readNotificationSettings(
  token: string,
  signal: AbortSignal,
): Promise<NotificationSettings> {
  return parseNotificationSettings(
    await httpRequest({ method: 'GET', path: '/notification-settings/me', accessToken: token, signal }),
  );
}

/** 绑定 / 改地址 / 静音一个渠道；省略 recipientOpenId = 只改 enabled。 */
export async function upsertNotificationChannel(
  token: string,
  provider: string,
  input: { recipientOpenId?: string; enabled?: boolean },
  signal: AbortSignal,
): Promise<NotificationChannel> {
  const raw = requireRecord(await httpRequest({
    method: 'PUT',
    path: `/notification-settings/me/channels/${encodeURIComponent(provider)}`,
    body: input,
    accessToken: token,
    signal,
  }), uiText('settings.notificationChannels'));
  return parseChannel(raw, 'channel');
}

/** 解绑一个渠道（tombstone；无活绑定 → 404）。 */
export async function deleteNotificationChannel(
  token: string,
  provider: string,
  signal: AbortSignal,
): Promise<void> {
  const raw = requireRecord(await httpRequest({
    method: 'DELETE',
    path: `/notification-settings/me/channels/${encodeURIComponent(provider)}`,
    accessToken: token,
    signal,
  }), uiText('settings.notificationChannels'));
  if (raw.deleted !== true) throw new HttpError('invalid-response', uiText('settings.invalidUnlinkResponse'));
}

/** 发送一条真实测试消息；失败原因看信封 reason，不影响验证状态。 */
export async function testNotificationChannel(
  token: string,
  provider: string,
  signal: AbortSignal,
): Promise<NotificationTestEnvelope> {
  const raw = requireRecord(await httpRequest({
    method: 'POST',
    path: `/notification-settings/me/channels/${encodeURIComponent(provider)}/test`,
    accessToken: token,
    signal,
  }), uiText('settings.notificationTest'));
  const delivered = raw.delivered;
  if (delivered !== 0 && delivered !== 1) throw new HttpError('invalid-response', uiText('settings.invalidDeliveryFlag'));
  const channels = notifyFields.stringArray(raw, 'channels');
  const reason = typeof raw.reason === 'string' && raw.reason ? raw.reason : undefined;
  return { delivered, channels, ...(reason ? { reason } : {}) };
}

/** 即改即存的类别偏好；返回服务端归一后的全量 10 键映射。 */
export async function updateNotificationPrefs(
  token: string,
  patch: Partial<NotificationCategoryPrefs>,
  signal: AbortSignal,
): Promise<NotificationCategoryPrefs> {
  return parseCategoryPrefs(await httpRequest({
    method: 'PUT',
    path: '/notification-settings/me/prefs',
    body: { notificationCategories: patch },
    accessToken: token,
    signal,
  }), 'prefs');
}

/** 恢复默认偏好；返回服务端归一后的全量 10 键映射。 */
export async function resetNotificationPrefs(
  token: string,
  signal: AbortSignal,
): Promise<NotificationCategoryPrefs> {
  return parseCategoryPrefs(await httpRequest({
    method: 'DELETE',
    path: '/notification-settings/me/prefs',
    accessToken: token,
    signal,
  }), 'prefs');
}

/** 判断错误是否属于某个 HTTP 状态（设置面多处要按 400/404/409/429 分流文案）。 */
export function isStatus(error: unknown, status: number): boolean {
  return error instanceof HttpError && error.status === status;
}

/** 错误消息文本（HttpError 的 message 已是人话；其余走兜底）。 */
export function errorText(error: unknown, fallback: string): string {
  if (error instanceof HttpError && error.message) return error.message;
  return fallback;
}

/** 判断一个未知值是否记录对象（导出给场景层做窄校验，避免各处重复实现）。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}
