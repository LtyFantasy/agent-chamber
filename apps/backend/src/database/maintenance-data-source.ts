/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - **维护通道**（maintenance DataSource）：给"耗时由数据量决定、与请求延迟无关"的后台
 *     运维语句（VACUUM / 大批量 DELETE / 回填）使用的**独立连接池**
 *
 * [代码职责]
 *   - `buildMaintenanceDataSourceOptions()`：从**运行时 DataSource 的 options** 派生维护通道
 *     选项——连接坐标（host/port/账号/库）继承运行时，只有连接级参数与池容量换成维护档；
 *   - `createMaintenanceDataSource()`：默认 DataSource 工厂（单测可断言装配产物）；
 *   - `MaintenanceDataSourceLane`：进程内串行 lane——懒创建（首次用到才建）、并发调用共享
 *     同一条池、最后一个调用结束（含异常路径）立即 `destroy()`。
 *
 * [权威文档]
 *   - 主文档: src/database/pg-session-defaults.ts — 三档关系（运行时 / CLI / 维护）与
 *     "0 = 不下发 GUC"的语义
 *   - 补充: src/modules/usage-stats/usage-stats-retention.service.ts — 当前唯一消费方
 *     （VACUUM 不能进事务，故 `SET LOCAL` 豁免走不通）
 *
 * [关键不变量]
 *   - **`extra` 必须引用维护档常量**（`PG_MAINTENANCE_CONNECTION_EXTRA`，与 CLI 档同一对象），
 *     不许在本文件/业务模块另写 `statement_timeout=0` 之类字面量：连接级参数唯一装配源是
 *     pg-session-defaults.ts（见该文件 [关键不变量] 与 [持久踩坑] MAINT-VACUUM-TIMEOUT）。
 *   - **禁止 `extra.max`**：池容量只经顶层 `poolSize`（`MAINTENANCE_POOL_SIZE`）表达——
 *     TypeORM 的 merge 顺序是 `max: options.poolSize` 之后 `...options.extra`，两处取值
 *     必然漂移，且以 extra 为准。
 *   - **`entities: []`**：维护通道只跑原生 SQL（VACUUM/DELETE），不需要任何实体元数据；
 *     保留运行时实体列表会让建池时白白构建元数据，也在语义上暗示"这里能跑仓储"。
 *   - **`synchronize: false` / `migrationsRun: false` / `migrations: []`**：维护通道绝不改
 *     schema。从运行时 options 派生时**必须显式覆盖**这三项——运行时的 `migrationsRun: true`
 *     会把整条迁移链带进维护池（启动即跑迁移，完全违背本通道的定位）。
 *   - **生命周期归 lane 独占**：调用方拿到的 DataSource 只在 `work` 回调期间有效，禁止缓存 /
 *     跨回调复用——回调结束（成功或异常）lane 就会 `destroy()` 它。
 *   - **并发 = 串行**：同一 lane 实例内所有调用排队执行，至多存在 1 个维护池。这是"两个维护池
 *     同时扫 3.4GB 表"的防线；也是维护通道不得承载高并发请求的原因。**当前全仓只有
 *     usage-stats 模块注册了 lane provider**；新增消费方应复用它，而不是再 new 一个 lane
 *     （多个 lane = 多个可并存的维护池）。
 *   - **禁止重入**：`work` 回调内不得再次调用同一 lane 的 `run()`——内层会 await 外层尚未
 *     resolve 的排队尾，外层又在等 work 返回，互等死锁且 `pending` 永不为 0（维护池永不
 *     销毁）。lane 用 AsyncLocalStorage 识别同一条调用链，重入**同步**抛
 *     `[maintenance-data-source] lane 不可重入`；**不同调用链的并发仍排队复用同一池**
 *     ——两者语义不同，禁止用单个布尔 `running` 简化（会把并发 sweep 一起误杀）。
 *
 * [关联代码]
 *   - src/database/pg-session-defaults.ts — 维护档 `extra` 的单源（与 CLI 档同源）
 *   - src/modules/usage-stats/usage-stats-retention.service.ts — 消费方（DELETE 批次 + VACUUM）
 *   - src/modules/usage-stats/usage-stats.module.ts — lane 的 Nest provider（进程内单例）
 *   - src/database/maintenance-data-source.spec.ts — 选项派生与 lane 生命周期单测
 *   - test/usage-stats-retention-maintenance.e2e-spec.ts — 真 PG 证据（GUC 未下发 / 池归零）
 *
 * [持久踩坑]
 *   MAINT-VACUUM-TIMEOUT(维护语句被请求档掐断): 在运行时 DataSource 上跑 `VACUUM (ANALYZE)`
 *     3.4GB 表会撞 15s `statement_timeout`（57014）；而 VACUUM 禁止进事务 ⇒ `SET LOCAL`
 *     豁免无事务可挂。历史修法误区 = 会话级 `SET statement_timeout=0`：连接归还时把 0 留在
 *     池里，后续请求从此失去 fail-fast 保护（pg-session-defaults.ts 文件头明令禁止）。
 *     安全方向：独立维护池 + 建连时就不下发超时 GUC（0 = 不干预）。
 *   MAINT-LANE-LEAK(维护池泄漏): 只在成功路径 `destroy()` 会让失败路径留下一条常驻连接
 *     （cron 月频触发，泄漏到下次部署都不一定被发现）。安全方向：`run` 的 finally 里递减
 *     在途计数，归零即 destroy；本文件单测覆盖"work 抛错仍 destroy"。
 *   MAINT-LANE-REENTRY(重入死锁): `work` 内再次调用同一 lane 的 `run()` ⇒ 内层 await 外层
 *     尚未 resolve 的排队尾、外层又在等 work 返回，永久互等（评审实测 800ms 仍不返回），
 *     且 `pending` 永不为 0 ⇒ 维护池永不销毁。安全方向：AsyncLocalStorage 沿调用链识别
 *     重入并**在第一个 await 之前**同步抛错；**禁止**改用布尔 `running` —— 它会把合法的
 *     并发 sweep（不同调用链）一起误杀。
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 增删连接级参数 ⇒ 只改 pg-session-defaults.ts，本文件只引用常量
 *   □ 改动 lane 的并发/生命周期语义 ⇒ 同步维护"并发共享一池"与"重入立即抛错"两组单测
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import { Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DataSource } from 'typeorm';
import type { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import { PG_MAINTENANCE_CONNECTION_EXTRA } from './pg-session-defaults';

/** lane 内部告警出口的默认实现（测试可用 `deps.warn` 覆盖）；走 Nest Logger 与模块其余日志同形 */
const maintenanceLaneLogger = new Logger('MaintenanceDataSourceLane');

/**
 * 维护 DataSource 的连接名。
 *
 * TypeORM 的默认名是 `default`；维护通道用独立名字，让错误信息/日志能与运行时连接区分开
 * （该字段在 TypeORM 里已标记 deprecated，但仍用于标识，且不会自动注册到全局连接表）。
 */
export const MAINTENANCE_DATA_SOURCE_NAME = 'maintenance';

/**
 * 维护连接的应用名（`pg_stat_activity.application_name`）。
 *
 * 为什么必须显式设置：集成测试用它证明"维护池关闭后连接归零"——没有应用名就只能按
 * pid 猜，而 pid 在断言时已经消失。运维侧也多一个可 `pg_stat_activity` 过滤的抓手。
 */
export const MAINTENANCE_APPLICATION_NAME = 'agent-chamber-maintenance';

/**
 * 维护池容量（`pg.Pool` 的 `max`）。
 *
 * 取 1 的依据：维护 lane 把调用**串行化**（见 `MaintenanceDataSourceLane`），一次只有一个
 * 语句在跑，一条连接足够；多出来的连接只会白占 PG 的 `max_connections` 预算，并让"维护通道
 * 不影响请求路径"这条边界变模糊。**不得写进 `extra.max`**（会覆盖顶层 poolSize，见文件头）。
 */
export const MAINTENANCE_POOL_SIZE = 1;

/**
 * 从运行时 DataSource 的选项派生出维护通道选项。
 *
 * 连接坐标（host/port/账号/密码/库/SSL）整体继承——它们只应有一份事实源（运行时装配点），
 * 在维护通道里再抄一遍就是 PGCONN-DUAL-ASSEMBLY 的同款漂移。**只替换**与"这条连接用来
 * 干什么"有关的字段：连接级参数（`extra`）与池容量/生命周期。
 *
 * @param runtimeOptions 运行时 DataSource 的选项（`dataSource.options`）
 * @returns 新的维护通道选项（不修改入参；`extra` 为维护档同一对象）
 */
export function buildMaintenanceDataSourceOptions(
  runtimeOptions: PostgresConnectionOptions,
): PostgresConnectionOptions {
  return {
    ...runtimeOptions,
    // 独立连接名：错误信息里能区分 "maintenance" 与 "default"
    name: MAINTENANCE_DATA_SOURCE_NAME,
    // 连接级参数唯一装配源：与 CLI 档同一个对象（不下发 statement_timeout）
    extra: PG_MAINTENANCE_CONNECTION_EXTRA,
    // 池容量只在这里表达（禁止 extra.max）
    poolSize: MAINTENANCE_POOL_SIZE,
    // 应用名：集成测试据此断言"池关闭后 pg_stat_activity 归零"
    applicationName: MAINTENANCE_APPLICATION_NAME,
    // 只跑原生 SQL，不需要任何实体/订阅者元数据（见文件头 [关键不变量]）
    entities: [],
    subscribers: [],
    // 绝不改 schema：运行时 options 里 migrationsRun=true / migrations glob 必须被覆盖
    migrations: [],
    migrationsRun: false,
    synchronize: false,
    // 维护语句不该往请求日志里灌 SQL（dev 下运行时是 logging: true）
    logging: false,
    // 原生 SQL 不参与查询结果缓存；显式关闭避免继承运行时的 cache 配置
    cache: false,
  };
}

/**
 * 创建维护通道 DataSource（默认工厂）。
 *
 * 抽成函数是为了让单测能断言"默认工厂确实用了维护档选项"——lane 的依赖注入点允许测试
 * 换成假 DataSource，但默认路径本身也必须被覆盖一次，否则装配漏洞只能等到真库才暴露。
 *
 * @param options 维护通道选项（{@link buildMaintenanceDataSourceOptions} 的产物）
 * @returns 未初始化的 DataSource（连接由 lane 负责建立与关闭）
 */
export function createMaintenanceDataSource(options: PostgresConnectionOptions): DataSource {
  return new DataSource(options);
}

/** lane 的依赖（全部可注入，便于单测在不连库的前提下钉住生命周期） */
export interface MaintenanceDataSourceLaneDeps {
  /**
   * 运行时 DataSource 选项的**懒求值**提供者。
   *
   * 为什么不直接传 options 对象：`dataSource.options` 需要运行时 DataSource 已由 Nest
   * 初始化；lane 在 provider 构造期就被创建（早于首次 sweep），求值必须推迟到真正建池时。
   */
  readonly resolveRuntimeOptions: () => PostgresConnectionOptions;
  /** DataSource 工厂（默认 {@link createMaintenanceDataSource}；单测注入假对象） */
  readonly createDataSource?: (options: PostgresConnectionOptions) => DataSource;
  /** `destroy()` 失败时的告警出口（默认 Nest Logger；cron 通道不允许因此丢结果） */
  readonly warn?: (message: string, error: unknown) => void;
}

/**
 * 单次 `run()` 的调用链标记。
 *
 * `finished` 用于放行"work 已经结束、但同一条 async 调用链上的分离任务稍后才触发 run()"
 * 的场景（例如 work 内 setTimeout 里的收尾调用）——那不是死锁重入，应按普通调用排队。
 */
interface MaintenanceLaneRunToken {
  finished: boolean;
}

/**
 * 维护 DataSource 的进程内串行 lane。
 *
 * 生命周期契约（四个"必须"）：
 * - **必须懒创建**：构造 lane 不等于建池；首次 `run` 才 `initialize()`；
 * - **必须串行**：并发 `run` 排队复用同一条池（该 lane 内至多 1 个维护池）；
 * - **必须关闭**：最后一个在途调用结束（成功 / 抛错都算）立即 `destroy()`，下一次 `run`
 *   重新懒创建。这样月频 cron 不会留一条常驻连接，也不会跨 sweep 复用状态；
 * - **必须防重入**：`work` 回调内再次调用同一 lane 的 `run()` 会与外层的排队尾互等
 *   （内层等外层 work 返回，外层等内层完成）。lane 用 AsyncLocalStorage 识别同一条
 *   调用链并**同步**抛错；不同调用链的并发调用仍排队——两者语义不同，不能用单个布尔
 *   `running` 简化（会把并发 sweep 一起误杀）。
 *
 * 为什么不是"每个 sweep 自己建/关一个 DataSource"：两个 sweep 同时触发时会并存两个池
 * （各扫 3.4GB 表），且没有统一的生命周期出口。串行 lane 是能同时满足"不并存"与
 * "用完即关"的最小结构。
 */
export class MaintenanceDataSourceLane {
  /** 排队尾部：每个调用在它后面排队，形成互斥 */
  private tail: Promise<void> = Promise.resolve();

  /** 在途调用数（含排队者）；归零 = 没有调用方还需要这条池 */
  private pending = 0;

  /** 当前活跃的维护 DataSource；null = 尚未创建或已关闭 */
  private active: DataSource | null = null;

  /**
   * 调用链标记：判断"当前 async 调用链是否已处在某个 run 的 work 内"。
   *
   * 为什么不是布尔字段：并发 sweep 是设计内场景（不同调用链、应排队复用同一池），
   * 布尔会把它们与"同链重入"一起误杀；AsyncLocalStorage 只沿调用链传播，能精确区分。
   */
  private readonly runContext = new AsyncLocalStorage<MaintenanceLaneRunToken>();

  constructor(private readonly deps: MaintenanceDataSourceLaneDeps) {}

  /**
   * 在维护通道上执行一段工作。
   *
   * 调用方**不得**把 `dataSource` 带出 `work` 回调（回调结束后 lane 会销毁连接池），
   * 也**不得**在 `work` 内再次调用同一 lane 的 `run()`（见文件头 [关键不变量] 禁止重入）。
   *
   * @param work 使用维护 DataSource 的异步工作（DELETE 批次 / VACUUM 等）
   * @returns `work` 的返回值
   * @throws `work` 的异常原样向上传（lane 先完成资源回收再抛）；建池失败同样向上传；
   *         `work` 内重入时立即抛 `[maintenance-data-source] lane 不可重入`
   */
  async run<T>(work: (dataSource: DataSource) => Promise<T>): Promise<T> {
    // 重入防呆必须在**任何 await 之前**同步判定：work 内再调 run() 时，内层会拿到外层
    // 尚未 resolve 的 tail 并 await 它，而外层又在等 work 返回 ⇒ 互等死锁（pending 永不
    // 归零 ⇒ 维护池永不销毁）。AsyncLocalStorage 只沿调用链传播：同链重入立即抛错，
    // 不同调用链的并发调用仍按原语义排队（用单个布尔 running 会把并发 sweep 一起误杀）。
    const inherited = this.runContext.getStore();
    if (inherited && !inherited.finished) {
      throw new Error(
        '[maintenance-data-source] lane 不可重入：work 回调内再次调用同一 lane 的 run() ' +
          '会与外层互等死锁（内层等外层 work 返回，外层等内层完成）。' +
          '请把内层工作合并进同一次 run() 的 work。',
      );
    }

    const token: MaintenanceLaneRunToken = { finished: false };
    return this.runContext.run(token, async () => {
      this.pending += 1;
      const predecessor = this.tail;
      let release!: () => void;
      this.tail = new Promise<void>((resolve) => {
        release = resolve;
      });

      // 先排队：保证同一时刻只有一个调用在建池/用池/关池
      await predecessor;

      try {
        const dataSource = await this.acquire();
        return await work(dataSource);
      } finally {
        // 标记本轮调用链已结束：work 结束后才触发的分离任务不再被误判为重入
        token.finished = true;
        // 无论 work 成功与否都要走到这里：pending 归零 = 最后一位调用方离场 ⇒ 立即关池
        this.pending -= 1;
        if (this.pending === 0) await this.close();
        release();
      }
    });
  }

  /**
   * 取出当前可用池；没有则建一个（懒创建）。
   *
   * 只在 lane 的串行区内被调用，故不存在"两个调用同时 initialize"的竞争。
   *
   * @returns 已初始化的维护 DataSource
   * @throws DataSource 初始化失败时原样抛出（不缓存失败结果，下一次 run 会重试建池）
   */
  private async acquire(): Promise<DataSource> {
    if (this.active) return this.active;

    const factory = this.deps.createDataSource ?? createMaintenanceDataSource;
    const dataSource = factory(
      buildMaintenanceDataSourceOptions(this.deps.resolveRuntimeOptions()),
    );

    try {
      await dataSource.initialize();
    } catch (error) {
      // 初始化中途失败：TypeORM 只在"已连上但元数据构建失败"时自己 destroy；连接建立
      // 阶段失败时 isInitialized 仍为 false，此时 destroy() 会另抛 CannotExecuteNotConnected，
      // 故先判状态再兜底关一次（失败也不掩盖原始错误）。
      if (dataSource.isInitialized) {
        await dataSource.destroy().catch(() => undefined);
      }
      throw error;
    }

    this.active = dataSource;
    return dataSource;
  }

  /**
   * 关闭当前池（如果有）。
   *
   * **不向上抛**：调用点在 `finally` 里，抛出会掩盖 work 的原始错误；而维护通道的调用方
   * 是"绝不抛出"的 cron 入口，关闭失败的正确后果是"日志可见 + 下次重建"，不是停机。
   *
   * @returns 关闭完成的 Promise（无论成功/失败都 resolve）
   */
  private async close(): Promise<void> {
    const dataSource = this.active;
    this.active = null;
    if (!dataSource) return;

    try {
      await dataSource.destroy();
    } catch (error) {
      const warn =
        this.deps.warn ??
        ((message: string, cause: unknown) => {
          // 维护池泄漏是资源事故，不能静默（Logger 保证生产日志与模块其余部分同形）
          maintenanceLaneLogger.error(`${message}（${(cause as Error).message}）`);
        });
      warn(
        `[maintenance-data-source] 维护连接池关闭失败（连接可能泄漏，下一次 sweep 会新建池）：${
          (error as Error).message
        }`,
        error,
      );
    }
  }
}
