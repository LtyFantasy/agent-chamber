/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 个人设置页的纯展示单源：通知 10 类 4 组的中文标签、渠道四态徽标、open_id 预检与错误人话。
 * [代码职责] 只做常量与纯函数推导；不读网络、不持有状态、不渲染组件。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings；
 *           老 Web 对照：apps/web/src/lib/notification-settings.ts（值域与判据同源，文案已按 Animus 重写）。
 * [关键不变量] ① 10 类键与顺序 = 后端 NOTIFY_CATEGORIES，四组并集恰好覆盖 10 类且组间不重；
 *            ② seeded ≠ verified：播种行投递可信但用户没验证过，徽标不得合并；
 *            ③ 409 两种语义靠 message 关键字分流（后端共用 RESOURCE_CONFLICT，无独立 code）；
 *            ④ 前端预检不是安全边界，后端仍会校验。
 * [关联代码] src/lib/settings-api.ts — 类型来源；src/scenes/settings/SettingsNotifications.tsx — 唯一消费方；
 *            tests/settings.test.tsx — 分组覆盖与错误分流矩阵。
 * [修改检查]
 *   □ 后端 NOTIFY_CATEGORIES 增减时同步本文件与测试的 10 类断言
 *   □ 新增错误分流前确认后端是否已提供独立 code，避免继续依赖文案
 * =============================================================================
 */
import { HttpError } from './http';
import {
  FEISHU_PROVIDER,
  type NotificationCategoryKey,
  type NotificationChannel,
} from './settings-api';

/** 飞书 open_id 形状预检（后端仍是最终裁判）。 */
export const FEISHU_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{1,200}$/;

/** open_id 是否形如合法值。 */
export function isValidFeishuOpenId(value: string): boolean {
  return FEISHU_OPEN_ID_PATTERN.test(value.trim());
}

/** 偏好分组（组顺序 = 渲染顺序；keys 必须是 10 类的子集且四组不重不漏）。 */
export interface NotificationCategoryGroup {
  id: 'tasks' | 'topics' | 'docs' | 'direct';
  title: string;
  description: string;
  keys: readonly NotificationCategoryKey[];
}

/** 4 组 = 任务 / 话题 / 文档 / 直发。 */
export const NOTIFICATION_GROUPS: readonly NotificationCategoryGroup[] = [
  {
    id: 'tasks',
    title: '任务',
    description: '看板任务的创建、指派、更新与完成',
    keys: ['task_done', 'task_created', 'task_updated', 'task_assigned'],
  },
  {
    id: 'topics',
    title: '话题',
    description: '你参与的话题出现新消息',
    keys: ['topic'],
  },
  {
    id: 'docs',
    title: '文档',
    description: '文档创建、更新、移动与删除',
    keys: ['doc_created', 'doc_updated', 'doc_deleted', 'doc_moved'],
  },
  {
    id: 'direct',
    title: '直发',
    description: '点名找你本人处理的消息',
    keys: ['direct'],
  },
];

/** 10 类的中文名（顺序与后端一致）。 */
export const NOTIFICATION_CATEGORY_LABELS: Record<NotificationCategoryKey, string> = {
  task_done: '任务完成',
  task_created: '新建任务',
  task_updated: '任务更新',
  task_assigned: '任务指派给我',
  topic: '话题新消息',
  doc_created: '文档创建',
  doc_updated: '文档更新',
  doc_deleted: '文档删除',
  doc_moved: '文档移动',
  direct: '直发消息',
};

/** 每类的一句话说明（回答「开了会收到什么」，不是免责声明）。 */
export const NOTIFICATION_CATEGORY_DESCRIPTIONS: Record<NotificationCategoryKey, string> = {
  task_done: '你关注的任务被标记完成',
  task_created: '看板里新建了任务',
  task_updated: '任务字段、状态或描述变化',
  task_assigned: '有人把任务指派给你',
  topic: '你参与的话题有新消息',
  doc_created: '文档空间新增文档',
  doc_updated: '文档正文或元数据更新',
  doc_deleted: '文档被删除',
  doc_moved: '文档路径或所属空间变化',
  direct: '有人点名发消息给你',
};

/** 渠道四态徽标（seeded 与 verified 刻意分开）。 */
export type ChannelBadgeState = 'unbound' | 'unverified' | 'seeded' | 'verified' | 'failed';

/** 徽标状态的中文名。 */
export const CHANNEL_BADGE_LABELS: Record<ChannelBadgeState, string> = {
  unbound: '未绑定',
  unverified: '未验证',
  seeded: '已导入·未验证',
  verified: '已验证',
  failed: '验证失败',
};

/** 徽标配色（与 ui/Tag 的 tone 值域一致：line / teal / amber / rose）。 */
export const CHANNEL_BADGE_TONES: Record<ChannelBadgeState, 'line' | 'teal' | 'amber' | 'rose'> = {
  unbound: 'line',
  unverified: 'amber',
  seeded: 'amber',
  verified: 'teal',
  failed: 'rose',
};

/** 由渠道行推导徽标状态（null = 未绑定）。 */
export function channelBadgeState(channel: NotificationChannel | null): ChannelBadgeState {
  if (!channel) return 'unbound';
  if (channel.lastTestStatus === 'ok') return 'verified';
  if (channel.lastTestStatus === 'failed') return 'failed';
  if (channel.lastTestStatus === 'seeded') return 'seeded';
  return 'unverified';
}

/** 该地址是否满足「可以置 enabled=true」的服务端不变量（ok / seeded）。 */
export function isChannelVerified(channel: NotificationChannel | null): boolean {
  return channel?.lastTestStatus === 'ok' || channel?.lastTestStatus === 'seeded';
}

/** 平台是否未配置飞书应用（configured=false ⇒ 表单应禁用）。 */
export function isFeishuProviderUnconfigured(providers: readonly { key: string; configured: boolean }[]): boolean {
  const feishu = providers.find((provider) => provider.key === FEISHU_PROVIDER);
  return !!feishu && !feishu.configured;
}

/** 渠道写操作失败的人话（标题 + 说明）。 */
export interface ChannelErrorCopy {
  title: string;
  description: string;
}

/**
 * 把渠道写操作错误映射成人话。
 *
 * 409 有两种语义且后端共用 RESOURCE_CONFLICT，只能按 message 关键字分流：
 * “already bound to another platform account” = 地址被他人占用；
 * “already has a binding for your account” = 自己已有绑定（并发双提交）。
 */
export function channelErrorCopy(error: unknown): ChannelErrorCopy {
  if (!(error instanceof HttpError)) {
    return { title: '操作失败', description: '请稍后重试。' };
  }
  if (error.status === 409) {
    return /another platform account/i.test(error.message)
      ? {
        title: '该飞书账号已被占用',
        description: '这个 open_id 已绑定到另一个平台账号。如果那是你，请用原账号；否则联系管理员解绑。',
      }
      : {
        title: '绑定已存在',
        description: '你的账号已有该渠道绑定，刷新后重试即可。',
      };
  }
  if (error.status === 400) {
    return {
      title: '请求未被接受',
      description: '地址格式需要形如 ou_ 开头的 open_id；未通过测试验证的地址不能直接启用。',
    };
  }
  if (error.status === 404) {
    return { title: '没有可用的绑定', description: '该渠道尚未绑定或已解绑。' };
  }
  if (error.status === 429) {
    return { title: '操作太频繁', description: '请稍等一会儿再试；测试消息有独立频率限制。' };
  }
  if (error.status === 401) {
    return { title: '登录状态已失效', description: '请重新登录后再操作。' };
  }
  return { title: '操作失败', description: error.message || '请稍后重试。' };
}

/** 测试消息降级 reason（后端八值）的中文说明。 */
const TEST_REASON_LABELS: Record<string, string> = {
  notify_disabled: '本部署已关闭通知投递',
  no_provider: '本部署没有可用的飞书应用凭据',
  no_recipient: '没有解析到可投递的收件人',
  delivery_failed: '飞书侧投递失败',
  category_disabled: '直发类别被部署配置关闭',
  self_echo: '收件人就是发送者本人',
  rate_limited: '触发频率限制',
  recipient_not_bound: '该地址尚未完成绑定',
};

/** 测试消息未送达时的说明（reason 未知也不回显英文原文）。 */
export function testFailureText(reason?: string): string {
  if (!reason) return '测试消息未送达，请检查地址后重试。';
  return TEST_REASON_LABELS[reason] ?? '测试消息未送达，请稍后重试。';
}
