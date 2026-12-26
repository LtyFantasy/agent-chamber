import { uiLocale, uiText } from '../../i18n/format';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/ops` 三个 Tab 共用的纯展示格式化（时间 / 运行时长 / 比率 / 毫秒）。
 * [代码职责] 只做字符串投影，不发请求、不读 DOM、不持有状态。
 * [关键不变量] `null` 一律显示为「未知」文案（如 `—` / `—（无完结样本）`），
 *             绝不显示 0 / 0% / 0ms——后端用 null 表达「没有可计算样本」。
 * [关联代码] src/scenes/ops/OpsStatus.tsx、OpsActivity.tsx、OpsApi.tsx。
 * =============================================================================
 */

/** 秒数 → 紧凑可读（3d 4h / 45m / 30s）；与老 Web 同口径。 */
export function formatUptime(seconds: number): string {
  if (seconds >= 86_400) return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3_600)}h`;
  if (seconds >= 3_600) return `${Math.floor(seconds / 3_600)}h ${Math.floor((seconds % 3_600) / 60)}m`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds)}s`;
}

/** ISO → 本地完整时间；空值返回 `—`，坏值原样返回（不伪装成当前时间）。 */
export function formatTime(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(uiLocale(), { hour12: false });
}

/** ISO → 本地短时间（月-日 时:分），用于密度更高的日志行。 */
export function formatCompactTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(uiLocale(), {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

/** 0–1 比率 → 一位小数百分比；null = 后端无完结样本。 */
export function formatRate(value: number | null): string {
  return value === null ? uiText('ops.noCompletedSamples') : `${(value * 100).toFixed(1)}%`;
}

/** 0–1 比率 → 百分比（errorRate 专用；null 不存在，后端恒给数字）。 */
export function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

/** 毫秒 → 整数毫秒；null = 无耗时记录。 */
export function formatMs(value: number | null): string {
  return value === null ? uiText('ops.noRecords') : `${Math.round(value)} ms`;
}
