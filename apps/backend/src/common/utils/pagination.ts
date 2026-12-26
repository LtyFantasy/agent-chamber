/**
 * 标准分页信封（7 键）的唯一构造入口。
 *
 * 契约（B0304 pagination-helper-foundation）：
 * - 输出严格等于 `PaginatedResponse<T>`（items/total/page/pageSize/totalPages/hasNext/hasPrev），
 *   不追加任何业务字段——需要 extras 的调用点自行 spread 追加（如 `scope` / `todayCount`）
 * - **不 clamp**：`page=0` 原样回显 0，`page` 超过末页原样回显。clamp 是调用点的业务决策，
 *   放进格式化函数会在"纯重构"名义下改变 27 处旧站点的 `skip` 计算（`page=0` 从
 *   `skip(-20)` 变 `skip(0)`），因此 clamp 独立成同文件的 `normalizePagination`
 *   ——需要夹逼的站点先 `normalizePagination(...)` 拿到实效值，再用同一对值喂本函数。
 * - **不做数值转换**：`page` / `pageSize` 按入参原样回显。旧站点的 `+page` 由调用点自己保留，
 *   格式化层不得替调用点改写回显值（否则 `page=0` 的 ToNumber 语义会在两处各算一遍）。
 * - `totalPages = Math.ceil(total / pageSize)`，`total=0` 时为 **0**（不做 `Math.max(1, …)`：
 *   空结果集没有"第 1 页"，前端靠 totalPages===0 判空页）。
 */
import type { PaginatedResponse } from '@agent-chamber/shared';

/**
 * 构造标准分页信封。
 *
 * 纯函数，无副作用。`hasNext` / `hasPrev` 用关系运算符直接比较：`<` / `>` 两侧都会走
 * ToNumber，与旧站点 `+page < totalPages` / `+page > 1` 逐项等价，因此替换后
 * `page` 为数字字符串（绕过类型）的运行时行为也与旧实现一致。
 *
 * @param items 当前页数据（原样透传，不拷贝、不过滤）
 * @param total 过滤后的总条数（与 items 同源的 count）
 * @param page 页码（原样回显，不 clamp、不转换）
 * @param pageSize 每页条数（原样回显。传 0 时 totalPages 为 Infinity/NaN，由调用点保证 >0）
 * @returns 标准 7 键分页信封
 */
export function buildPaginatedResponse<T>(
  items: T[],
  total: number,
  page: number,
  pageSize: number,
): PaginatedResponse<T> {
  const totalPages = Math.ceil(total / pageSize);
  return {
    items,
    total,
    page,
    pageSize,
    totalPages,
    hasNext: page < totalPages,
    hasPrev: page > 1,
  };
}

/**
 * 构造空页信封（total=0 分页响应）。
 *
 * `totalPages` 恒为 0，`hasNext` / `hasPrev` 恒为 false——这是旧空页字面量的既有语义
 * （哪怕调用点传入 `page>1` 也回 `hasPrev: false`）。注意它与
 * `buildPaginatedResponse([], 0, page>1, …)` **不等价**：后者会算出 `hasPrev: true`；
 * 两者差异是迁移前就存在的历史行为，本函数按空页站点原样保留，不做语义统一（统一属
 * B0304 后续 phase 的决策）。`page` / `pageSize` 同样原样回显（旧站点传 `+page`
 * 的保留 `+`，本函数不接管转换）。
 *
 * 用途：权限白名单为空、检索空查询短路等"不查库直接返回空页"的分支，
 * 避免各模块手抄 7 键字面量导致漂移。
 *
 * @param page 页码（原样回显）
 * @param pageSize 每页条数（原样回显）
 * @returns 空 items 的标准 7 键分页信封
 */
export function emptyPaginatedResponse<T>(page: number, pageSize: number): PaginatedResponse<T> {
  return {
    items: [],
    total: 0,
    page,
    pageSize,
    totalPages: 0,
    hasNext: false,
    hasPrev: false,
  };
}

/**
 * 单站点分页夹逼边界（缺省 = 下界 1、无上界，即只兜底不封顶）。
 *
 * 上界逐站点不同：admin 列表类多为 100，`findMyActivities` 是
 * `MY_ACTIVITIES_MAX_PAGE`（内存放大 = 3 × page × pageSize），少数站点无上界
 * （DTO `@Max` 已拦）。因此边界必须由调用点显式给出，本文件不设全局常量。
 */
export interface PaginationBounds {
  /** page 下界，默认 1 */
  minPage?: number;
  /** page 上界，默认不限（Infinity） */
  maxPage?: number;
  /** pageSize 下界，默认 1 */
  minPageSize?: number;
  /** pageSize 上界，默认不限（Infinity） */
  maxPageSize?: number;
}

/**
 * 把 page / pageSize 夹进站点各自的合法区间，返回**实际生效**的页号与页大小。
 *
 * 与 `buildPaginatedResponse` 的分工（为什么 clamp 不放进 builder）：
 * - builder 只做**格式化**——它把"已经生效的" page/pageSize 原样回显；
 * - 本函数只做**决策**——它算"实际要下发到 SQL LIMIT/OFFSET 或数组切片的那一对值"；
 * - 分开才能保住 builder 的不变量：builder 一旦 clamp，`page=0` 会被静默改写成 1，
 *   `skip` 与回显值就成了两个来源（回显 1、SQL 用 0，或反之），而且既有站点里多数
 *   **不允许**夹逼（DTO 已校验，再夹会吃掉 `page>totalPages` 的原样回显语义）。
 *   夹逼是逐站点的业务决策，所以留在调用点、由本函数统一写法。
 *
 * 数值转换**不在本函数内**：各站点入参形态不同（`+page` / `Math.floor(x) || 1` /
 * 解构默认值），转换表达式留在调用点原样不动，本函数只做
 * `Math.min(Math.max(v, min), max)`——搬迁 diff 可逐字核对，且 `Math.min(上限, …)`
 * 与旧站点 `Math.min(上限, Math.max(1, …))` 的参数顺序差异不影响结果。
 *
 * NaN **不兜底**：`Math.max(NaN, 1)` 仍是 NaN，本函数原样返回 NaN（与旧站点的
 * `Math.max` 逐位一致）。需要兜底的站点（如 `findMyActivities`）在调用点自己
 * `|| 1`——本函数不替调用点改变「NaN 是否被吞掉」这一行为。
 *
 * @param page 已转换的页码（调用点负责 `+page` / `Math.floor` / 默认值）
 * @param pageSize 已转换的每页条数（同上）
 * @param bounds 站点上下界；省略 = 下界 1、无上界
 * @returns 实际生效的 `{ page, pageSize }`，供 skip 计算与 builder 回显共用同一对值
 */
export function normalizePagination(
  page: number,
  pageSize: number,
  bounds: PaginationBounds = {},
): { page: number; pageSize: number } {
  const {
    minPage = 1,
    maxPage = Number.POSITIVE_INFINITY,
    minPageSize = 1,
    maxPageSize = Number.POSITIVE_INFINITY,
  } = bounds;
  return {
    page: Math.min(Math.max(page, minPage), maxPage),
    pageSize: Math.min(Math.max(pageSize, minPageSize), maxPageSize),
  };
}
