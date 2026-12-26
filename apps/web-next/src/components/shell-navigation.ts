// AGENT-CODE-HOOK | docs/frontend/web-next-foundation.md §4
// 导航与页面序号共用过滤后的列表，场景无需引入 Shell 的认证和搜索逻辑。
import { MEMORY_FEATURE_ENABLED } from '@agent-chamber/shared';
import type { IconName } from '../ui';

export interface NavItem {
  href: string;
  label: string;
  cn: string;
  icon: IconName;
}

const destinations = [
  { href: '/', label: 'Overview', cn: '数据总览', icon: 'overview' },
  { href: '/topics', label: 'Topic', cn: '聊天室', icon: 'topic' },
  { href: '/remote', label: 'Remote', cn: '远程会话', icon: 'terminal' },
  { href: '/boards', label: 'Boards', cn: '项目看板', icon: 'board' },
  { href: '/docs', label: 'Archive', cn: '文档库', icon: 'docs' },
  { href: '/experiences', label: 'Insights', cn: '经验库', icon: 'exp' },
  { href: '/memory', label: 'Memory', cn: '记忆库', icon: 'memory' },
  { href: '/search', label: 'Search', cn: '全局搜索', icon: 'search' },
  { href: '/ops', label: 'Monitor', cn: '运维监控', icon: 'ops' },
  { href: '/logs', label: 'Logs', cn: '活动日志', icon: 'history' },
  { href: '/users', label: 'Entities', cn: '用户列表', icon: 'users' },
  { href: '/settings', label: 'Settings', cn: '个人设置', icon: 'settings' },
] as const satisfies readonly NavItem[];

/** Keep menu positions and route selection in sync with the distribution's route gate. */
export const NAV_ITEMS: readonly NavItem[] = destinations.filter(
  (item) => item.href !== '/memory' || MEMORY_FEATURE_ENABLED,
);

/** 入口隐藏时不占位，后续页面的标题序号与导航悬停序号一致。 */
export function navigationSequence(href: (typeof destinations)[number]['href']) {
  const index = NAV_ITEMS.findIndex((item) => item.href === href);
  return index < 0 ? '' : 'SEQUENCE ' + String(index + 1).padStart(2, '0');
}
