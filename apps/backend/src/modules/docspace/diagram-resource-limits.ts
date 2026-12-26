/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Diagram 单进程频率与渲染并发预算。
 * [代码职责] 启动时解析局部正整数限额；不增加跨实例协调或全站频率限制。
 * [权威文档] Agent Chamber / docs/api-definition.md §16.20；plans/security-batches-20261110.md §2。
 * [关键不变量] TTL 固定 60 秒；非法 env 回落安全默认值，不能通过 0/NaN 关闭保护。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

/**
 * Parse safe positive integer strings. Existing search/transfer parsers are private and
 * have different failure policies, so this parser keeps the Diagram contract local.
 * @param name Environment variable read once during module loading.
 * @param fallback Protective default for missing/malformed values.
 * @returns A strictly positive finite safe integer.
 */
function positiveLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** Fixed one-minute window; only limits, never TTL, are configurable. */
export const DIAGRAM_VALIDATE_TTL_MS = 60_000;
/** Shared IP flood cap leaves room for several normal actors behind MCP/NAT. */
export const DIAGRAM_VALIDATE_IP_LIMIT = positiveLimit('DIAGRAM_VALIDATE_IP_LIMIT', 120);
/** Per Agent/user fairness budget, independent of key, IP and space. */
export const DIAGRAM_VALIDATE_ACTOR_LIMIT = positiveLimit('DIAGRAM_VALIDATE_ACTOR_LIMIT', 30);
/** One singleton admits at most this many entire render lifecycles, without queueing. */
export const DIAGRAM_RENDER_MAX_CONCURRENCY = positiveLimit('DIAGRAM_RENDER_MAX_CONCURRENCY', 2);
