/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 登录深链回跳与开放重定向防线。
 * [代码职责] 编码当前站内地址，并在消费 next 参数时执行形态与同源双重校验。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Login：真实认证与粒子接入。
 * [关键不变量] 只返回原始站内相对地址；反斜杠和控制字符必须经 WHATWG URL 同源断言，不能只靠正则。
 * [关联代码] apps/web/src/lib/login-redirect.ts — 旧 Web 兼容出口；apps/web-next/src/components/auth/AuthFrame.tsx — 新版消费者。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

/** 登录页路径；发送侧与消费侧共用，避免登录页自指。 */
export const LOGIN_PATH = '/login';

/** 站点相对路径必须先以单个斜杠开头；最终安全判定仍由 URL 解析器完成。 */
const SITE_RELATIVE_PATTERN = /^\/(?!\/)/;

/** 只用于完成 URL 归一化的固定基址，不出现在最终导航地址中。 */
const ORIGIN_SENTINEL = 'https://next-origin-sentinel.invalid';

/**
 * 生成保留路径、query 和 hash 的登录地址。
 * @param pathname 当前路径；为空或已在登录页时不生成 next。
 * @param search 含前导问号的查询串。
 * @param hash 含前导井号的片段。
 * @returns 可供路由直接消费的登录地址。
 */
export function buildLoginRedirect(pathname: string, search = '', hash = ''): string {
  if (!pathname || pathname === LOGIN_PATH) return LOGIN_PATH;
  return `${LOGIN_PATH}?next=${encodeURIComponent(pathname + search + hash)}`;
}

/**
 * 校验攻击者可控的 next 参数并返回原值，失败一律回首页。
 * URL 解析器会归一化反斜杠并剥离部分控制字符，因此同源断言不可省略。
 * @param next 已由 URLSearchParams 解码的原始参数。
 * @returns 安全的站内相对地址。
 */
export function resolveSafeNext(next: string | null): string {
  if (!next || next === LOGIN_PATH || !SITE_RELATIVE_PATTERN.test(next)) return '/';
  try {
    if (new URL(next, ORIGIN_SENTINEL).origin !== ORIGIN_SENTINEL) return '/';
  } catch {
    return '/';
  }
  return next;
}
