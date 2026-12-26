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
import { uiText } from '../i18n/format';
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
    get title() { return uiText('common.task'); },
    get description() { return uiText('api.taskEvents'); },
    keys: ['task_done', 'task_created', 'task_updated', 'task_assigned'],
  },
  {
    id: 'topics',
    get title() { return uiText('common.topic'); },
    get description() { return uiText('api.topicEvents'); },
    keys: ['topic'],
  },
  {
    id: 'docs',
    get title() { return uiText('common.document'); },
    get description() { return uiText('api.documentEvents'); },
    keys: ['doc_created', 'doc_updated', 'doc_deleted', 'doc_moved'],
  },
  {
    id: 'direct',
    get title() { return uiText('api.direct'); },
    get description() { return uiText('api.directEvents'); },
    keys: ['direct'],
  },
];

/** 10 类的中文名（顺序与后端一致）。 */
export const NOTIFICATION_CATEGORY_LABELS: Record<NotificationCategoryKey, string> = {
  get task_done() { return uiText('api.taskCompleted'); },
  get task_created() { return uiText('api.taskCreated'); },
  get task_updated() { return uiText('api.taskUpdated'); },
  get task_assigned() { return uiText('api.taskAssigned'); },
  get topic() { return uiText('api.topicMessage'); },
  get doc_created() { return uiText('api.documentCreated'); },
  get doc_updated() { return uiText('api.documentUpdated'); },
  get doc_deleted() { return uiText('api.documentDeleted'); },
  get doc_moved() { return uiText('api.documentMoved'); },
  get direct() { return uiText('api.directMessage'); },
};

/** 每类的一句话说明（回答「开了会收到什么」，不是免责声明）。 */
export const NOTIFICATION_CATEGORY_DESCRIPTIONS: Record<NotificationCategoryKey, string> = {
  get task_done() { return uiText('api.doneNotice'); },
  get task_created() { return uiText('api.createdNotice'); },
  get task_updated() { return uiText('api.updatedNotice'); },
  get task_assigned() { return uiText('api.assignedNotice'); },
  get topic() { return uiText('api.topicNotice'); },
  get doc_created() { return uiText('api.newDocNotice'); },
  get doc_updated() { return uiText('api.editedDocNotice'); },
  get doc_deleted() { return uiText('api.deletedDocNotice'); },
  get doc_moved() { return uiText('api.movedDocNotice'); },
  get direct() { return uiText('api.directNotice'); },
};

/** 渠道四态徽标（seeded 与 verified 刻意分开）。 */
export type ChannelBadgeState = 'unbound' | 'unverified' | 'seeded' | 'verified' | 'failed';

/** 徽标状态的中文名。 */
export const CHANNEL_BADGE_LABELS: Record<ChannelBadgeState, string> = {
  get unbound() { return uiText('api.unlinked'); },
  get unverified() { return uiText('api.unverified'); },
  get seeded() { return uiText('api.importedUnverified'); },
  get verified() { return uiText('api.verified'); },
  get failed() { return uiText('api.verificationFailed'); },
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
    return { title: uiText('api.actionFailed'), description: uiText('api.retryLater') };
  }
  if (error.status === 409) {
    return /another platform account/i.test(error.message)
      ? {
        title: uiText('api.feishuInUse'),
        description: uiText('api.feishuInUseHelp'),
      }
      : {
        title: uiText('api.alreadyLinked'),
        description: uiText('api.alreadyLinkedHelp'),
      };
  }
  if (error.status === 400) {
    return {
      title: uiText('api.requestRejected'),
      description: uiText('api.checkAddress'),
    };
  }
  if (error.status === 404) {
    return { title: uiText('api.noBinding'), description: uiText('api.notBound') };
  }
  if (error.status === 429) {
    return { title: uiText('api.tooFrequent'), description: uiText('api.testLimit') };
  }
  if (error.status === 401) {
    return { title: uiText('common.expired'), description: uiText('api.signInAgain') };
  }
  return { title: uiText('api.actionFailed'), description: error.message || uiText('api.retryLater') };
}

/** 测试消息降级 reason（后端八值）的中文说明。 */
const TEST_REASON_LABELS: Record<string, string> = {
  get notify_disabled() { return uiText('api.deliveryDisabled'); },
  get no_provider() { return uiText('api.feishuCredentialsMissing'); },
  get no_recipient() { return uiText('api.noRecipient'); },
  get delivery_failed() { return uiText('api.feishuFailed'); },
  get category_disabled() { return uiText('api.directDisabled'); },
  get self_echo() { return uiText('api.selfRecipient'); },
  get rate_limited() { return uiText('api.rateLimited'); },
  get recipient_not_bound() { return uiText('api.addressUnlinked'); },
};

/** 测试消息未送达时的说明（reason 未知也不回显英文原文）。 */
export function testFailureText(reason?: string): string {
  if (!reason) return uiText('api.testCheckAddress');
  return TEST_REASON_LABELS[reason] ?? uiText('api.testRetry');
}
