// AGENT-CODE-HOOK | docs/frontend/web-next-foundation.md §4 · docs/frontend/i18n.md
import { MEMORY_FEATURE_ENABLED } from '@agent-chamber/shared';
import type { MessageKey } from '../i18n/format';
import type { IconName } from '../ui';

export interface NavItem {
  href: string;
  labelKey: MessageKey;
  icon: IconName;
}

const destinations = [
  { href: '/', labelKey: 'nav.overview', icon: 'overview' },
  { href: '/topics', labelKey: 'nav.chat', icon: 'topic' },
  { href: '/remote', labelKey: 'nav.remoteSessions', icon: 'terminal' },
  { href: '/boards', labelKey: 'nav.boards', icon: 'board' },
  { href: '/docs', labelKey: 'nav.documents', icon: 'docs' },
  { href: '/experiences', labelKey: 'nav.experiences', icon: 'exp' },
  { href: '/memory', labelKey: 'nav.memory', icon: 'memory' },
  { href: '/search', labelKey: 'nav.search', icon: 'search' },
  { href: '/ops', labelKey: 'nav.monitoring', icon: 'ops' },
  { href: '/logs', labelKey: 'nav.activityLog', icon: 'history' },
  { href: '/users', labelKey: 'nav.users', icon: 'users' },
  { href: '/settings', labelKey: 'nav.settings', icon: 'settings' },
] as const satisfies readonly NavItem[];

/** Desktop, mobile and the page announcement share the same visible routes. */
export const NAV_ITEMS: readonly NavItem[] = destinations.filter(
  (item) => item.href !== '/memory' || MEMORY_FEATURE_ENABLED,
);
