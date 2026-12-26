import { uiText } from '../i18n/format';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 多主题标识与首帧恢复。
 * [代码职责] 提供主题白名单、静态元数据、存储键和不含色值的首帧脚本。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — Token 分层与完整类别。
 * [关键不变量] 色值只能声明于 tokens.css；本文件和 bootstrap 不得复制颜色或跟随系统主题。
 * [关联代码] src/theme/ThemeProvider.tsx — 唯一运行时 DOM 写入者；src/app/layout.tsx — 首帧脚本入口。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

export const THEMES = [
  { id: 'animus', get name() { return uiText('theme.islet'); }, englishName: 'Lagoon', get description() { return uiText('theme.isletHelp'); }, mode: 'light' },
  { id: 'obsidian', get name() { return uiText('theme.obsidian'); }, englishName: 'Obsidian', get description() { return uiText('theme.obsidianHelp'); }, mode: 'dark' },
  { id: 'paper', get name() { return uiText('theme.paper'); }, englishName: 'Paper', get description() { return uiText('theme.paperHelp'); }, mode: 'light' },
  { id: 'abyss', get name() { return uiText('theme.abyss'); }, englishName: 'Abyss', get description() { return uiText('theme.abyssHelp'); }, mode: 'dark' },
  { id: 'iris', get name() { return uiText('theme.iris'); }, englishName: 'Iris', get description() { return uiText('theme.irisHelp'); }, mode: 'light' },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];
export const DEFAULT_THEME: ThemeId = 'animus';
export const THEME_STORAGE_KEY = 'agent-chamber.web-next.theme.v1';

/** Storage and DOM input cross this allowlist before becoming application state. */
export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEMES.some((theme) => theme.id === value);
}

export function themeDefinition(theme: ThemeId) {
  return THEMES.find((candidate) => candidate.id === theme) ?? THEMES[0];
}

/**
 * Inline first-frame recovery: invalid/unavailable storage is a quiet default, never a startup error.
 * Keep this static so App Router does not need cookies or dynamic rendering for a visual preference.
 */
export const THEME_BOOTSTRAP_SCRIPT = `(()=>{try{const v=localStorage.getItem('${THEME_STORAGE_KEY}');const t=${JSON.stringify(THEMES.map(({ id, mode }) => ({ id, mode })))}.find(x=>x.id===v)||{id:'${DEFAULT_THEME}',mode:'light'};document.documentElement.dataset.theme=t.id;document.documentElement.dataset.mode=t.mode}catch{document.documentElement.dataset.theme='${DEFAULT_THEME}';document.documentElement.dataset.mode='light'}})()`;
