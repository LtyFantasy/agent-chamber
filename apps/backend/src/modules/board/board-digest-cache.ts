/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Board digest「roundtable」段的**进程内短 TTL 缓存 + single-flight**
 *
 * [代码职责] 给一个纯函数式的加载器加两层保护：
 *   ① 命中：TTL 内直接返回上次快照，不打 DB；
 *   ② 未命中：**并发只放一个请求穿透**（single-flight），其余调用方 await 同一个
 *      Promise——这是本码存在的第二个理由（不只是省查询）：圆桌段的座位消息 COUNT
 *      是全表 `metadata->>'seatLabel'` 扫描，冷启动并发风暴下若不合并会同时打 N 条。
 *
 * [权威文档] DocSpace Agent Chamber: docs/api-definition.md §7（GET /boards/:id/digest
 *   的 roundtable 段契约）；docs/architecture.md §3.2.3（Board）
 *
 * [关键不变量]（改本文件前逐条确认，违反即静默错数/卡死）
 *   1. **陈旧上界 = TTL + 加载耗时（单次响应）**：`expiresAt` 在加载**完成后**才取
 *      `now + ttl`，所以一个响应最旧可能落后 DB 约「TTL + 一次加载耗时」。这正是
 *      文档里对外的陈旧契约，**不要**再说成「TTL × 实例数」——那既过保守，又容易被
 *      误读成「多实例要把 TTL 除以 N」。
 *      多实例只放大**两个实例快照之间**的差：各进程独立计时、互不失效，两实例的
 *      快照最大相差「TTL + 时钟偏移」（实例 A 刚刷新、实例 B 恰好到期前）。
 *      这是本缓存的**契约，不是缺陷**：圆桌段是平台级派生指标，60s 级陈旧可接受；
 *      需要即时性的段（nextUp/risks/recentDone）**一律不进本缓存**。
 *   2. **per-process**：缓存挂在进程内（BoardService 单例字段）；多实例不共享、不失效。
 *   3. **异常不毒化（含同步抛错）**：加载器失败只释放本次在途位、**不写缓存**，下一次
 *      调用重新加载。两条实现约束缺一不可：
 *      ① loader 一律经 `Promise.resolve().then(loader)` 调用——直接 `loader()` 时**同步
 *        抛错**会让 async IIFE 的清理在赋值前同步跑完，随后 `inflight = flying` 又把已
 *        reject 的 Promise 写回，造成**永久毒化**（P2-1，用例锁死）；
 *      ② 在途位释放与缓存写入都带**身份校验**（`this.inflight === flying`），保证
 *         "在途位只能由仍在位的那次调用释放/回写"，`clear()` 或新一代 flight 之后的
 *         旧 flight 无法复活旧值或误清新槽位。
 *   4. **TTL 单位 = 毫秒**（env 键名带 `_MS`）；`ttlMs <= 0` = 关闭缓存（每次实时加载，
 *      single-flight 仍生效——合并并发不引入陈旧，没有理由关掉）。
 *   5. 缓存值必须是**不可变标量快照**：消费方每次新建投影对象，禁止把缓存对象直接挂进
 *      响应（下游改字段会反向污染缓存，且下一请求看到的是被改过的值）。
 *
 * [关联代码]
 *   - modules/board/board.service.ts — 唯一消费方（`loadRoundtableStats` 是加载器；
 *     `onLoad` 回调负责把它接到 Nest Logger）
 *   - board-digest-cache.spec.ts — 命中/过期/异常不毒化/同步抛错/single-flight/观测 契约锁
 *
 * [踩坑索引] P2-1（同步抛错 + 赋值顺序 ⇒ 在途位永久毒化）
 *
 * [铁律关联] #11(注释强制) #17(测试契约) #18(不变量检查)
 *
 * [详细踩坑]
 *   P2-1: `get` 里若直接 `await loader()` 且清理放在 `finally`，loader **同步抛错**时
 *       finally 在 async IIFE 返回前同步执行（清空 inflight），随后 `this.inflight =
 *       flying` 又把已 reject 的 Promise 写回 —— 之后每次 `get` 都返回同一个 rejected
 *       promise，直到进程重启。当前唯一 loader 是 async（丢进去也只会 reject），所以
 *       线上不可达；但本类已 export、且不变量明确承诺覆盖"同步抛错"，故必须修。
 *       修法：`Promise.resolve().then(loader)` 抹平同步/异步差异 + 先占位后挂清理 +
 *       身份校验 + 清理链尾部 catch（防 unhandled rejection）。
 *
 * [修改检查]
 *   □ 不变量是否仍成立（尤其 ③：任何新增分支都不得绕过"身份校验 + 不写缓存"）
 *   □ 新增消费方是否真的能容忍 ≤ TTL + 加载耗时 的陈旧
 *   □ 「陈旧」表述是否仍是 TTL + 加载耗时（禁止写回 TTL × 实例数）
 *   □ 圆桌重构（模块整体重做/迁出 board）时本缓存是否整块删除——见 board.service.ts
 *     中 `roundtableDigestCache` 字段上方的删除路径说明
 * =============================================================================
 */

/**
 * 圆桌段缓存 TTL 缺省值（毫秒）。
 *
 * 取值 rationale：digest 是会话冷启动的高频读面，圆桌段 5 条查询里 1 条是全表 jsonb
 * 扫描（合并后）；60s 足以把同一批冷启动/轮询折叠成一次加载，同时对"刚打完一轮圆桌"
 * 的可见性延迟仍在人类感知阈值内（使用者刷新一次即可看到）。调用方若需要更实时，把
 * env 调小。
 */
export const BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS = 60_000;

/**
 * 解析 TTL env 覆盖（`BOARD_DIGEST_ROUNDTABLE_TTL_MS`）。
 *
 * 防御纪律（对齐 common/utils/search/search-tuning.ts）：非法值（非数字 / NaN /
 * Infinity / 负数）一律回落缺省——"配置写错就静默改语义"是最糟的失败模式；
 * `0` 是**显式合法值**（= 关闭缓存），因此只拒绝负数而非"非正数"。
 */
export function parseBoardDigestRoundtableTtl(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS;
  return Math.floor(parsed);
}

/** 一次"真正加载"的观测事件（不含业务数据，避免日志泄敏） */
export interface TtlSingleFlightCacheLoadEvent {
  /** 缓存标签（构造时给定，用于在日志里区分是哪个缓存） */
  key: string;
  /** 本次加载耗时（毫秒，含 loader 内部全部 I/O） */
  durationMs: number;
  /** 加载是否成功（失败也会上报，便于区分"慢"与"慢且失败"） */
  ok: boolean;
}

/** 构造选项 */
export interface TtlSingleFlightCacheOptions {
  /** 观测回调：**只在未命中且真正执行了 loader 时**触发（命中与合流都不触发） */
  onLoad?: (event: TtlSingleFlightCacheLoadEvent) => void;
  /** 缓存标签，随观测事件回传（缺省 `'cache'`） */
  key?: string;
  /** 时钟（缺省 `Date.now`；测试注入以确定性推进过期） */
  now?: () => number;
}

/**
 * 进程级 TTL 缓存 + single-flight。
 *
 * @typeParam T - 缓存值类型（必须是不可变快照；消费方禁止原地修改）
 *
 * 时间源可注入（`now`）纯粹为了测试能确定性推进过期，生产走 `Date.now`——不引入
 * fake timers 依赖（本类被 board.service.spec.ts 的多个用例共享进程时钟）。
 *
 * 观测走**构造注入的回调**而不是直接 `import { Logger } from '@nestjs/common'`：
 * 本类是通用工具（无 Nest 依赖），回调让它在纯单测里可断言、也把"日志格式/级别"的
 * 决定权留给消费方（board 模块用 `this.logger.debug`）。代价是消费方必须显式接线，
 * 漏接线不会报错、只是没有日志——所以接线处有注释说明。
 */
export class TtlSingleFlightCache<T> {
  /** 当前有效快照；`null` = 无（未加载过 / 已过期但未清理——过期判定在 get 里做） */
  private cached: { value: T; expiresAt: number } | null = null;

  /** 在途加载（single-flight 合并点）；`null` = 无在途请求 */
  private inflight: Promise<T> | null = null;

  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly key: string;
  private readonly onLoad?: (event: TtlSingleFlightCacheLoadEvent) => void;

  /**
   * @param ttlMs   - 缓存存活时长（毫秒）；`<= 0` = 关闭缓存（仍保留 single-flight）
   * @param options - `now`（测试时钟）/ `key` + `onLoad`（观测）
   */
  constructor(
    ttlMs: number = BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS,
    options: TtlSingleFlightCacheOptions = {},
  ) {
    this.ttlMs = ttlMs;
    this.now = options.now ?? (() => Date.now());
    this.key = options.key ?? 'cache';
    this.onLoad = options.onLoad;
  }

  /**
   * 取缓存值，未命中则在途加载。
   *
   * 三条路径：① TTL 内命中 → 直接返回；② 有在途 → 合流（不新增加载）；
   * ③ 都没有 → 创建在途并返回。
   *
   * 失败（含 loader 同步抛错）只释放本次在途位、不写缓存 ⇒ 下一次调用重新加载；
   * 已 reject 的 Promise 绝不会被写回在途位（见文件头不变量 ③ / 踩坑 P2-1）。
   *
   * ⚠️ 本类**不设加载超时**：loader 永不 settle（例如 DB 连接挂死）时，在途位会一直被
   * 占用，后续调用全部合流到同一个挂起的 Promise，直到进程重启。这是刻意的——超时要么
   * 需要真正的取消语义（TypeORM 查询无 AbortSignal），要么只能"假超时"（让调用方先失败、
   * 后台查询继续跑），两者都会把"连接级故障"变成"缓存级行为不一致"。DB 连接超时是
   * pg pool / statement_timeout 的职责，不在这里兜。已知代价：一个挂死的加载会挡住该段
   * 的**所有**后续请求（旧实现是每个请求各自挂死，同样不可用，但不会互相牵连）。
   *
   * @param loader - 未命中时的加载器（并发时只会被执行一次）
   * @returns 缓存值或本次加载结果
   */
  async get(loader: () => Promise<T>): Promise<T> {
    if (this.ttlMs > 0 && this.cached && this.now() < this.cached.expiresAt) {
      return this.cached.value;
    }
    const joined = this.inflight;
    if (joined) return joined;

    const startedAt = this.now();
    // `Promise.resolve().then(loader)` 不是风格问题：它把 loader 的**同步抛错**转成
    // 异步 rejection。直接 `loader()` 时同步抛错会让下面的清理在 `this.inflight =
    // flying` 赋值之前同步跑完，赋值再把已 reject 的 Promise 写回 ⇒ 永久毒化（P2-1）。
    const flying: Promise<T> = Promise.resolve()
      .then(loader)
      .then((value) => {
        // 身份校验：只有"我仍是当前在途"才写缓存。clear() 或新一代 flight 之后，
        // 旧 flight 的迟到结果不得复活旧值（否则会覆盖更新的快照）。
        if (this.ttlMs > 0 && this.inflight === flying) {
          this.cached = { value, expiresAt: this.now() + this.ttlMs };
        }
        return value;
      });

    // 顺序要求：**先占位，再挂清理**。反过来在同步失败路径上会被上面的赋值覆盖。
    this.inflight = flying;

    // 观测 + 释放：成功/失败都经过这里；`finally` 保证释放不被观测回调影响。
    // 尾部 catch 只为吞掉这条辅助链自身的异常——调用方拿到的是本次加载（async 包装），
    // 错误照常传播给它，不会被这里吞掉。
    void flying
      .then(
        () => this.reportLoad(startedAt, true),
        () => this.reportLoad(startedAt, false),
      )
      .finally(() => {
        // 身份校验：只释放"我这一槽"，不会误清 clear() 之后新建的 flight
        if (this.inflight === flying) this.inflight = null;
      })
      .catch(() => {
        // 观测回调自身抛错不得影响缓存语义（reportLoad 已内部兜底，这里是第二道防线）
      });

    return flying;
  }

  /**
   * 丢弃缓存与在途状态（测试与"需要立刻重学"的运维入口用）。
   *
   * 不取消已发出的加载，但其结果**不再入缓存**（写缓存带身份校验）：`clear()` 之后
   * 缓存保持为空，直到下一次 `get` 触发新一代加载。这样"忘记旧快照"不会被迟到的
   * 旧加载悄悄撤销。
   */
  clear(): void {
    this.cached = null;
    this.inflight = null;
  }

  /** 上报一次真正加载的观测事件；回调异常一律吞掉（观测不得改变缓存语义） */
  private reportLoad(startedAt: number, ok: boolean): void {
    if (!this.onLoad) return;
    try {
      this.onLoad({ key: this.key, durationMs: this.now() - startedAt, ok });
    } catch {
      // 观测是旁路：消费方的 logger 写失败不该让请求失败
    }
  }
}
