import { uiLocale, uiText } from '../../i18n/format';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Entities 场景的时间展示口径：绝对时间（详情）与相对天数（列表 Activity 列）。
 * [代码职责] 纯函数；不读当前时间以外的状态、不做时区推断、不生成任何业务数字。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md（§2 排版与信息密度）。
 * [关键不变量] ① 不可解析的时间返回 null，页面必须显式显示「未知 / 从未」而不是 Invalid Date；
 *            ② 「N 天前」按自然日差计算，同一天内恒为「今天」——不把小时差伪装成天数。
 * [关联代码] src/scenes/entities/sections.tsx、src/scenes/settings/SettingsConnect.tsx — 消费方。
 * =============================================================================
 */

/** 解析 ISO 字符串；null/空串/不可解析统一返回 null。 */
function parseOrNull(value: string | null): Date | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

/** 完整日期时间（本地时区、24 小时制）；详情面板用。 */
export function formatDateTime(value: string | null): string | null {
  const date = parseOrNull(value);
  if (!date) return null;
  return date.toLocaleString(uiLocale(), {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

/** 自然日差：按本地零点比较，避免「23:59 → 00:01」被算成 1 天。 */
function dayDiff(from: Date, to: Date): number {
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate()).getTime();
  const end = new Date(to.getFullYear(), to.getMonth(), to.getDate()).getTime();
  return Math.round((end - start) / 86_400_000);
}

/**
 * 相对天数文案。
 * @param value 目标时间（ISO）；null 表示从未发生（如从未登录）
 * @param now 参照时刻，默认取当前时间（测试注入固定值）
 * @returns 「从未」/「今天」/「N 天前」/「N 天后」（未来时间不隐藏，直接标出）
 */
export function relativeDay(value: string | null, now: number = Date.now()): string {
  const date = parseOrNull(value);
  if (!date) return uiText('entities.never');
  const diff = dayDiff(date, new Date(now));
  if (diff === 0) return uiText('entities.today');
  if (diff === 1) return uiText('entities.yesterday');
  return diff > 0 ? uiText('entities.daysAgo', { value: diff }) : uiText('entities.daysFromNow', { value: -diff });
}

/**
 * 账号年龄（整天，向下取整）。
 * @param createdAt 创建时间（ISO）
 * @param now 参照时刻，默认当前时间
 * @returns 非负天数；不可解析返回 null
 */
export function accountAgeDays(createdAt: string | null, now: number = Date.now()): number | null {
  const date = parseOrNull(createdAt);
  if (!date) return null;
  return Math.max(0, Math.floor((now - date.getTime()) / 86_400_000));
}
