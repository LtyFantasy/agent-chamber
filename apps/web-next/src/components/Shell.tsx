'use client';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Shell 导航与全局搜索键盘入口。
 * [代码职责] 持有搜索框 ref、Ctrl/Cmd+K 监听和跨路由一次性聚焦意图；页面只注册原生输入框。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — §4 视觉、交互与可访问性不变量；
 *           docs/frontend/frontend-architecture.md 的「Web Next Search：全局搜索与结果导览」。
 * [关键不变量] 普通可编辑控件、IME、repeat、Alt/Shift、已阻止事件和任意 dialog 均不劫持；
 *            仅全局搜索框例外；跨页先协商可取消导航，proceed 幂等且仅执行后设置 focus intent；
 *            Docs dirty/busy 复用原 guard；跨页通过 ref + pathname effect 聚焦，移动 <sm 不自动聚焦；
 *            搜索不使用 URL focus 参数、autoFocus 或 storage。仅桌面导航宽度偏好持久化。
 *            侧栏独立滚动，深链只露出当前项，不抢焦点。手机抽屉保持完整菜单。
 * [关联代码] src/components/shell-search-context.ts — 最小注册合同；
 *           SiteUpdateProvider.tsx — 管理员站点更新提醒（前端架构「Web Next Ops」）；
 *           src/scenes/search/SearchScene.tsx — 全局搜索框；tests/shell.test.tsx — 键盘边界。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { useUiText } from '../i18n/client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { LOGIN_PATH } from '@agent-chamber/shared';
import {
  Avatar,
  Background,
  Button,
  Drawer,
  Icon,
  iconButtonClassName,
  Logo,
  useToast,
} from '../ui';
import { cn } from '../utils/cn';
import { useMediaQuery } from '../lib/use-media-query';
import { useAuth } from './auth/AuthProvider';
import { ExperienceReviewBadge } from './ExperienceReviewBadge';
import { SiteUpdateProvider, useSiteUpdate } from './SiteUpdateProvider';
import {
  SHELL_SEARCH_NAVIGATE_EVENT,
  ShellSearchInputContext,
  type ShellSearchNavigateDetail,
} from './shell-search-context';
import LanguageSelect from './LanguageSelect';
import ThemeSwitcher from './ThemeSwitcher';
import { NAV_ITEMS } from './shell-navigation';

export { NAV_ITEMS, type NavItem } from './shell-navigation';

function activeItem(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}

const NAVIGATION_KEY = 'agent-chamber.web-next.navigation-collapsed.v1';

// Generate the approved pattern once. Identical server/client positions keep hydration stable.
// Particles at label height fade near the icon, leaving the text clear.
function navigationParticles() {
  let seed = 9317;
  const sample = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  return Array.from({ length: 43 }, (_, index) => {
    const y = (sample() - 0.5) * 94;
    const outer = Math.abs(y) > 21;
    const seconds = 2 + sample() * 2.8;
    const opacity = sample() * 0.55 + 0.42;
    const size = 1.3 + sample() * 2.1;
    return (
      <i
        key={index}
        style={
          {
            top: 50 + y + '%',
            width: size,
            height: size,
            '--dust-y': (outer ? y * 0.24 : (sample() - 0.5) * 16) + 'px',
            '--dust-x': (outer ? 105 + sample() * 105 : 32 + sample() * 20) + 'px',
            '--dust-alpha': opacity,
            animationDuration: seconds + 's',
            animationDelay: -sample() * seconds + 's',
          } as CSSProperties
        }
      />
    );
  });
}
const particles = navigationParticles();

function Navigation({
  pathname,
  onNavigate,
  badgeEnabled,
  collapsed = false,
}: {
  pathname: string;
  onNavigate?: () => void;
  badgeEnabled: boolean;
  collapsed?: boolean;
}) {
  const tr = useUiText();
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const reminder = useSiteUpdate()?.reminder;
  const flyout = useRef<HTMLDivElement>(null);
  const glow = useRef<HTMLSpanElement>(null);
  const previousLink = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const marker = glow.current;
    const next = marker?.parentElement ?? null;
    const previous = previousLink.current;
    previousLink.current = next;
    if (
      !marker?.animate ||
      !next ||
      !previous?.isConnected ||
      previous === next ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;
    // Measure both links in the same frame so scrolling and collapsed rows need no offsets.
    const dy = previous.getBoundingClientRect().top - next.getBoundingClientRect().top;
    marker.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], {
      duration: 335,
      easing: 'cubic-bezier(.22,.8,.22,1)',
    });
  }, [pathname]);

  // Keep the label outside the scrolling clip but next to its link in Tab order.
  // Only track geometry while a compact item is being inspected.
  useLayoutEffect(() => {
    const panel = flyout.current;
    if (!anchor || !panel) return;
    const position = () => {
      const row = anchor.getBoundingClientRect();
      const viewport = anchor.closest('aside')?.getBoundingClientRect();
      if (viewport && (row.bottom <= viewport.top || row.top >= viewport.bottom)) {
        setAnchor(null);
        return;
      }
      panel.style.left = `${row.right}px`;
      panel.style.top = `${row.top + row.height / 2}px`;
    };
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (panel.contains(document.activeElement)) anchor.querySelector('a')?.focus();
      setAnchor(null);
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('keydown', dismiss);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('keydown', dismiss);
    };
  }, [anchor]);
  useEffect(() => {
    setAnchor(null);
  }, [collapsed, pathname, badgeEnabled]);

  return (
    <nav
      aria-label={tr('components.mainNavigation')}
      className={cn('flex shrink-0 flex-col gap-0.5 lg:grow', onNavigate && 'stagger')}
    >
      {NAV_ITEMS.map((item) => {
        const active = activeItem(pathname, item.href);
        const show = collapsed && anchor?.dataset.destination === item.href;
        const reviews = badgeEnabled && item.href === '/experiences';
        const update =
          item.href === '/ops' && reminder ? tr('siteUpdate.newer', { version: reminder }) : null;
        return (
          <div
            key={item.href}
            data-destination={item.href}
            className="group/entry relative lg:flex lg:min-h-11 lg:max-h-16 lg:flex-1"
            onMouseEnter={collapsed ? (e) => setAnchor(e.currentTarget) : undefined}
            onMouseLeave={
              collapsed
                ? (e) => {
                    if (!e.currentTarget.contains(document.activeElement)) setAnchor(null);
                  }
                : undefined
            }
            onFocus={collapsed ? (e) => setAnchor(e.currentTarget) : undefined}
            onBlur={
              collapsed
                ? (e) => {
                    if (!e.currentTarget.contains(e.relatedTarget)) setAnchor(null);
                  }
                : undefined
            }
          >
            <Link
              href={item.href}
              aria-current={active ? 'page' : undefined}
              onClick={onNavigate}
              title={update ?? undefined}
              className={cn(
                'group relative flex items-center gap-3 min-h-11 lg:flex-1 text-left cursor-pointer transition-colors',
                collapsed ? 'justify-center' : 'pl-3 pr-1 py-2 lg:py-1.5',
                active ? 'text-ink' : 'text-ink2 hover:text-ink',
              )}
            >
              {active ? (
                <span ref={glow} aria-hidden="true" className="nav-glow">
                  <span className="nav-rail" />
                  {particles}
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className="absolute inset-0 bg-gradient-to-r from-teal/10 to-transparent transition-opacity opacity-0 group-hover:opacity-50"
                />
              )}
              <Icon
                name={item.icon}
                size={collapsed ? 21 : 19}
                className={cn('relative', active && 'text-teal-d nav-glyph nav-' + item.icon)}
              />
              {collapsed && reviews && (
                <span
                  aria-hidden="true"
                  className="absolute left-1/2 top-1/2 ml-2 -mt-3 hidden size-1.5 rounded-full bg-amber group-has-[[data-review-count]]/entry:block"
                />
              )}
              <span
                className={
                  collapsed
                    ? 'sr-only'
                    : 'relative min-w-0 text-body-small font-medium leading-snug'
                }
              >
                {tr(item.labelKey)}
              </span>
              {update && (
                <span
                  className={cn(
                    'size-2 shrink-0 rounded-full bg-teal',
                    collapsed ? 'absolute left-1/2 top-1/2 ml-2 -mt-3' : 'relative ml-auto mr-3',
                  )}
                >
                  <span className="sr-only">{update}</span>
                </span>
              )}
            </Link>
            {/* The gap is part of the hover target. Keep the badge mounted across width changes. */}
            {(show || reviews) && (
              <div
                ref={show ? flyout : undefined}
                className={
                  collapsed ? (show ? 'fixed z-10 -translate-y-1/2 pl-4' : 'hidden') : 'contents'
                }
              >
                <div
                  className={
                    collapsed
                      ? 'flex items-center gap-3 border border-line bg-paper-raised p-1.5 pl-4 shadow-lift whitespace-nowrap'
                      : 'contents'
                  }
                >
                  {show && (
                    <span aria-hidden="true" className="pr-2 py-1.5 text-body-small text-ink">
                      {tr(item.labelKey)}
                    </span>
                  )}
                  {show && update && (
                    <span aria-hidden="true" className="pr-2 text-caption text-teal-d">
                      {update}
                    </span>
                  )}
                  {reviews && <ExperienceReviewBadge inline={collapsed} />}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </nav>
  );
}

/** Animus Shell shows the verified human session and the current navigation position; each page owns its own data and migration state. */
export default function Shell({ children }: { children: ReactNode }) {
  const tr = useUiText();
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  const { user, logout } = useAuth();
  const { toast } = useToast();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const desktopNavigation = useMediaQuery('(min-width: 1024px)');
  const [collapsed, setCollapsed] = useState(false);
  useLayoutEffect(() => {
    try {
      setCollapsed(localStorage.getItem(NAVIGATION_KEY) === '1');
    } catch {
      /* Storage is optional. */
    }
  }, []);
  const toggleNavigation = () => {
    setCollapsed(!collapsed);
    try {
      localStorage.setItem(NAVIGATION_KEY, collapsed ? '0' : '1');
    } catch {
      toast(tr('components.navigationNotSaved'), 'warning');
    }
  };
  const sidebar = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!desktopNavigation) return;
    // 直达深链或从抽屉切回桌面时也要能看见当前项。不要聚焦链接或重置主区滚动。
    sidebar.current
      ?.querySelector<HTMLElement>('a[aria-current="page"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [desktopNavigation, pathname, collapsed]);
  const searchInput = useRef<HTMLInputElement>(null);
  const shortcutFocusPending = useRef(false);
  const [searchInputRevision, setSearchInputRevision] = useState(0);
  const registerSearchInput = useCallback((node: HTMLInputElement | null) => {
    searchInput.current = node;
    setSearchInputRevision((value) => value + 1);
  }, []);
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        (!event.ctrlKey && !event.metaKey) ||
        event.key.toLowerCase() !== 'k'
      )
        return;
      if (document.querySelector('dialog[open], [role="dialog"], [aria-modal="true"]')) return;
      const target = event.target instanceof Element ? event.target : null;
      const globalSearch =
        target instanceof HTMLInputElement && target.dataset.globalSearchInput === 'true';
      if (
        !globalSearch &&
        target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
      )
        return;
      event.preventDefault();
      // Evaluate only for an actual shortcut; do not add a second persistent media listener to Shell navigation.
      const desktopSearchFocus = window.matchMedia('(min-width: 640px)').matches;
      if (pathname === '/search') {
        if (desktopSearchFocus) {
          searchInput.current?.focus();
          searchInput.current?.select();
        }
        return;
      }
      let proceeded = false;
      const proceed = () => {
        if (proceeded) return;
        proceeded = true;
        shortcutFocusPending.current = desktopSearchFocus;
        router.push('/search');
      };
      const negotiation = new CustomEvent<ShellSearchNavigateDetail>(SHELL_SEARCH_NAVIGATE_EVENT, {
        cancelable: true,
        detail: { proceed },
      });
      document.dispatchEvent(negotiation);
      if (!negotiation.defaultPrevented) proceed();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [pathname, router]);
  useEffect(() => {
    if (!shortcutFocusPending.current) return;
    const desktopSearchFocus = window.matchMedia('(min-width: 640px)').matches;
    if (pathname !== '/search' || !desktopSearchFocus) {
      shortcutFocusPending.current = false;
      return;
    }
    const node = searchInput.current;
    if (!node) return;
    shortcutFocusPending.current = false;
    node.focus();
    node.select();
  }, [pathname, searchInputRevision]);
  const current = NAV_ITEMS.find((item) => activeItem(pathname, item.href));
  // The component catalog has a direct URL but no position in the workspace menu.
  const pageName = current
    ? tr(current.labelKey)
    : pathname === '/ui'
      ? tr('common.componentPreview')
      : tr('components.unknownPage');
  // 聊天正文与图片保留原色。
  const remote = activeItem(pathname, '/remote');

  const onLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    const result = await logout();
    if (!result.remoteRevoked) toast(result.message ?? tr('components.localLogoutOnly'), 'warning');
    router.replace(LOGIN_PATH);
  };

  return (
    <ShellSearchInputContext.Provider value={registerSearchInput}>
      <SiteUpdateProvider>
        <div className="group/shell relative h-dvh flex flex-col overflow-hidden">
          <Background />
          <div
            className="pointer-events-none fixed inset-0 z-[1] grid-bg opacity-60"
            style={{
              maskImage:
                'radial-gradient(ellipse at center, var(--color-pure-black) 20%, transparent 75%)',
            }}
          />
          <header className="relative z-20 h-header flex group-has-[[data-remote-detail]]/shell:hidden items-center gap-3 px-4 max-[380px]:gap-1 max-[380px]:px-2 sm:px-6 lg:px-8 shrink-0">
            <svg
              className="absolute inset-0 w-full h-full pointer-events-none overflow-visible"
              aria-hidden="true"
              stroke="var(--color-header-line)"
            >
              <line x1="1%" x2="42%" y1="66" y2="66" />
              <line x1="42%" x2="43%" y1="66" y2="61" />
              <line x1="43%" x2="98.6%" y1="61" y2="61" />
              <line x1="98.6%" x2="99.2%" y1="61" y2="55" />
            </svg>
            <span aria-hidden="true" className="header-breath" />
            <button
              type="button"
              aria-label={tr('components.openNavigation')}
              aria-expanded={drawerOpen}
              aria-controls="mobile-navigation"
              onClick={() => setDrawerOpen(true)}
              className="lg:hidden relative w-11 h-11 shrink-0 grid place-items-center border border-line text-ink2"
            >
              <Icon name="menu" size={18} />
            </button>
            <Link
              href="/"
              className="relative flex items-center gap-3 max-[380px]:gap-1 text-ink min-w-0"
              aria-label={tr('components.brandOverview')}
            >
              <Logo size={38} animated />
              <span className="w-px h-5 bg-ink/40 hidden sm:block" />
              <span className="font-display tracking-brand text-step-15 font-normal max-sm:tracking-wider max-sm:text-step-12 max-[430px]:sr-only">
                AGENT CHAMBER
              </span>
            </Link>
            <div className="ml-auto relative flex shrink-0 items-center gap-2 max-[380px]:gap-0 sm:gap-3">
              <Link
                href="/search"
                aria-label={tr('components.openSearch')}
                aria-keyshortcuts="Control+K Meta+K"
                title={tr('components.searchShortcut')}
                className={iconButtonClassName('hidden sm:grid')}
              >
                <Icon name="search" size={15} />
              </Link>
              <LanguageSelect />
              <ThemeSwitcher />
              {user && (
                <span className="hidden md:flex items-center gap-2 border-l border-line pl-3">
                  <Avatar identity={{ id: user.id, name: user.name, kind: 'human' }} size={30} />
                  <span className="max-w-32 truncate text-body-small text-ink2">{user.name}</span>
                </span>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="whitespace-nowrap max-[380px]:[&>span]:px-2"
                loading={loggingOut}
                loadingLabel={tr('components.signingOut')}
                data-chamber-logout=""
                onClick={onLogout}
                aria-label={tr('common.signOutLabel')}
              >
                {tr('components.signOut')}
              </Button>
            </div>
          </header>
          <div className="relative z-10 flex flex-1 min-h-0">
            <div
              className={cn(
                'relative z-10 hidden min-h-0 shrink-0 flex-col lg:flex',
                collapsed ? 'w-20' : 'w-sidebar',
              )}
            >
              <div
                aria-hidden="true"
                className="pointer-events-none absolute right-0 top-10 bottom-6 w-px bg-line"
              />
              {/* Rows share the available height (44–64px). Only the list scrolls on short screens. */}
              <aside
                ref={sidebar}
                id="desktop-navigation"
                aria-label={tr('components.workspaceSidebar')}
                className={cn(
                  'flex min-h-0 w-full flex-1 flex-col overflow-y-auto overscroll-y-contain scroll-py-2 pt-5 pb-2 [@media(max-height:48rem)]:pt-2',
                  collapsed ? 'px-3' : 'pl-4 pr-3',
                )}
              >
                <Navigation
                  pathname={pathname}
                  badgeEnabled={desktopNavigation}
                  collapsed={collapsed}
                />
              </aside>
              <div
                className={cn(
                  'shrink-0 border-t border-line py-2',
                  collapsed ? 'mx-3' : 'ml-4 mr-3',
                )}
              >
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  aria-controls="desktop-navigation"
                  aria-label={
                    collapsed
                      ? tr('components.expandNavigation')
                      : tr('components.collapseNavigation')
                  }
                  title={
                    collapsed
                      ? tr('components.expandNavigation')
                      : tr('components.collapseNavigation')
                  }
                  onClick={toggleNavigation}
                  className={cn(
                    'flex w-full min-h-11 items-center gap-4 text-caption tracking-wider text-ink2 transition-colors hover:bg-teal/5 hover:text-teal-d cursor-pointer',
                    collapsed ? 'justify-center' : 'pl-4',
                  )}
                >
                  <Icon name={collapsed ? 'arrow' : 'back'} size={19} />
                  {!collapsed && tr('components.collapseNavigation')}
                </button>
              </div>
            </div>
            <main
              id="main-content"
              className={cn(
                'relative flex-1 min-w-0 overflow-y-auto overflow-x-hidden has-[[data-remote-detail]]:overflow-hidden',
                !remote && !activeItem(pathname, '/docs') && 'scan-overlay',
              )}
            >
              <div aria-live="polite" className="sr-only">
                {tr('components.currentPage', { value: pageName })}
              </div>
              <div className="px-4 sm:px-6 xl:px-10 py-2 md:py-5 min-h-full max-w-panel mx-auto has-[[data-page-fill]]:h-full has-[[data-remote-detail]]:p-0">
                {children}
              </div>
            </main>
          </div>
          <Drawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            title={tr('components.mainNavigation')}
          >
            <div id="mobile-navigation">
              <Navigation
                pathname={pathname}
                onNavigate={() => setDrawerOpen(false)}
                badgeEnabled={!desktopNavigation}
              />
            </div>
          </Drawer>
        </div>
      </SiteUpdateProvider>
    </ShellSearchInputContext.Provider>
  );
}
