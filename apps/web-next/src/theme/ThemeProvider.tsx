'use client';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 多主题运行时状态与跨标签页对账。
 * [代码职责] 独占 html data-theme/data-mode 写入、持久化、theme-color 和变更版本通知。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — Token 分层与 DOM/SVG/Canvas/Three。
 * [关键不变量] teal 等 Token 名保留主操作语义但可映射任意 hue；主题色值只从 tokens.css 经 resolver 读取。
 * [关键不变量] 相同主题不增加 revision；存储失败不撤销当前切换，session-only 时 pageshow/visibility 不读旧值覆盖。
 * [关键不变量] 服务端与客户端 hydrate 首渲染均为 DEFAULT_THEME；bootstrap DOM 只在挂载 effect 后进入 React 状态。
 * [关联代码] src/theme/resolve.ts — 色值解析；src/ui/MeshScene.tsx、Background.tsx — revision 消费者。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { resolveTokenValue } from './resolve';
import { TOKENS } from './tokens';
import { DEFAULT_THEME, isThemeId, THEME_STORAGE_KEY, themeDefinition, type ThemeId } from './themes';

interface ThemeContextValue {
  theme: ThemeId;
  /** Monotonic only when the effective theme changes; non-CSS consumers subscribe to this value. */
  themeRevision: number;
  setTheme: (theme: ThemeId) => void;
  storageAvailable: boolean;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function updateThemeColor() {
  const color = resolveTokenValue(TOKENS.bg);
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  }
  meta.content = color;
}

function applyDomTheme(theme: ThemeId) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.mode = themeDefinition(theme).mode;
  updateThemeColor();
}

function storedTheme(): ThemeId | null {
  const value = localStorage.getItem(THEME_STORAGE_KEY);
  return isThemeId(value) ? value : null;
}

/** Global preference owner; it deliberately lives outside authentication and logout state. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeId>(DEFAULT_THEME);
  const [themeRevision, setThemeRevision] = useState(0);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const themeRef = useRef<ThemeId>(DEFAULT_THEME);
  const storageAvailableRef = useRef(true);
  const updateStorageAvailability = useCallback((available: boolean) => {
    storageAvailableRef.current = available;
    setStorageAvailable(available);
  }, []);

  const commit = useCallback((next: ThemeId, persist: boolean) => {
    applyDomTheme(next);
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
        updateStorageAvailability(true);
      } catch {
        updateStorageAvailability(false);
      }
    }
    if (themeRef.current === next) return;
    themeRef.current = next;
    setThemeState(next);
    setThemeRevision((revision) => revision + 1);
  }, [updateStorageAvailability]);

  const reconcile = useCallback(() => {
    // A readable-but-unwritable store must not overwrite a newer session-only choice on resume.
    if (!storageAvailableRef.current) return;
    try {
      commit(storedTheme() ?? DEFAULT_THEME, false);
      updateStorageAvailability(true);
    } catch {
      updateStorageAvailability(false);
      const domTheme = document.documentElement.dataset.theme;
      commit(isThemeId(domTheme) ? domTheme : DEFAULT_THEME, false);
    }
  }, [commit, updateStorageAvailability]);

  useEffect(() => {
    // The inline bootstrap normally wins; this also recovers valid storage when scripts were delayed or absent.
    reconcile();
    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
      try {
        commit(isThemeId(event.newValue) ? event.newValue : DEFAULT_THEME, false);
        updateStorageAvailability(true);
      } catch {
        updateStorageAvailability(false);
      }
    };
    const onPageShow = () => reconcile();
    const onVisibility = () => { if (!document.hidden) reconcile(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [commit, reconcile, updateStorageAvailability]);

  const value = useMemo<ThemeContextValue>(() => ({
    theme,
    themeRevision,
    setTheme: (next) => { if (isThemeId(next)) commit(next, true); },
    storageAvailable,
  }), [theme, themeRevision, commit, storageAvailable]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('useTheme must be used within ThemeProvider');
  return context;
}
