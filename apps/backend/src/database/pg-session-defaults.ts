/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - PostgreSQL **连接级参数**的唯一装配源（建连即下发的 GUC + 连接池容量 + 连接/池
 *     超时），供全部 DataSource 装配点（运行时 / CLI / 真库测试克隆源）共用同一份定义
 *
 * [代码职责]
 *   - 定义 `pg_trgm.similarity_threshold` 取值 + node-postgres `extra` 对象
 *     （`options` 启动串 + `connectionTimeoutMillis` / `idleTimeoutMillis`）；
 *   - 定义**两套取值 + 一个维护别名**：`PG_RUNTIME_TIMEOUT_PROFILE`（运行时，有界）、
 *     `PG_CLI_TIMEOUT_PROFILE`（CLI / 迁移 / 真库 e2e，不设语句上限）与
 *     `PG_MAINTENANCE_CONNECTION_EXTRA`（生产后台维护通道，与 CLI 档同一对象）；
 *   - 定义连接池容量 `PG_POOL_SIZE`（见文件尾 rationale）；
 *   - 被 src/database/typeorm-options.ts（生产运行时，app.module.ts 的唯一选项源）、
 *     src/database/data-source.ts（TypeORM CLI 与真库 e2e 的克隆源）与
 *     src/database/maintenance-data-source.ts（维护通道派生源）同时引用。
 *
 * [权威文档]
 *   - 主文档: docs/architecture.md §3.2 (DocSpace 模块)
 *   - 补充: src/modules/docspace/doc-search.service.ts — 消费方（检索预过滤 `%` 算子）
 *     与「阈值 / 权重 / 地板」三角耦合的完整推导与零召回损失证明
 *
 * [关键不变量]
 *   - **单源**：阈值与超时数字只在本文件出现一次。`options` 串由常量插值生成；禁止在
 *     typeorm-options.ts / data-source.ts 里另写字面量——两份字面量必然漂移。
 *     **连接池容量同此纪律**（`PG_POOL_SIZE`），两个装配点各自引用同一常量。
 *   - **连接级下发（禁止事后 SET）**：`%` 算子读的是**会话**参数，而 TypeORM 连接池
 *     按需取用/归还连接。事后 `SET` 会随连接归还而残留（池化污染，别人拿到脏阈值）；
 *     `SET LOCAL` 无事务时只 WARNING 不生效（静默收窄召回，最坏的一种失败）；
 *     `set_limit()` 写的就是同一个会话参数，同样残留。唯一可靠形态 = 建连时经
 *     libpq `options` 下发（PG 对未加载扩展的 GUC 前缀先存占位值，扩展加载后自动生效）。
 *     超时 GUC 同此纪律（且更硬：`statement_timeout` 事后 SET 会让「谁先借到连接谁说了算」）。
 *   - **两套取值 + 一个维护别名，差异是设计而非疏忽**：运行时必须有界（否则单请求挂死会经
 *     M12 的 digest single-flight 放大成端点全量挂死）；CLI/迁移/e2e **必须无界**（否则 70 个
 *     迁移里的建索引/回填、慢 CI 上的 e2e 长查询会被误杀，而 TypeORM 默认
 *     `migrationsTransactionMode: 'all'` 会因此回滚**整条**迁移事务）；维护通道
 *     （VACUUM / 大批量 DELETE）**必须无界且独立池**（3.4GB 表的 VACUUM 时长与请求延迟
 *     无关，共享运行时池会同时污染两侧）。取值与推演见两个 PROFILE 常量与维护别名的注释。
 *   - **0 的语义是"不干预"，因此 0 **不下发** GUC**：显式下发 `statement_timeout=0` 会
 *     **覆盖并解除** DBA 在角色/库级设下的保护（`ALTER ROLE ... SET statement_timeout`）。
 *     所以 CLI 档位与维护档位在 `options` 里根本不出现这两个键，而不是写成 0。
 *   - **两个装配点必须同时引用**（typeorm-options.ts = 生产运行时事实源；data-source.ts =
 *     CLI/测试事实源），且各自引用**本档位**的 `extra`（运行时 `PG_CONNECTION_EXTRA`、
 *     CLI `PG_CLI_CONNECTION_EXTRA`）。只改其一 = 「测试绿、生产静默丢召回/挂死」——这是
 *     本文件存在的理由。维护档是第三处引用（maintenance-data-source.ts），**与 CLI 档同一
 *     对象**（单测用 `toBe` 钉住），不是又一份字面量。
 *
 * [关联代码]
 *   - src/database/typeorm-options.ts — 生产运行时选项工厂（引 `PG_CONNECTION_EXTRA`）
 *   - src/database/data-source.ts — TypeORM CLI / 真库 e2e 的事实源（引 `PG_CLI_CONNECTION_EXTRA`）
 *   - src/database/maintenance-data-source.ts — 维护通道派生源（引 `PG_MAINTENANCE_CONNECTION_EXTRA`）
 *   - src/modules/docspace/doc-search.service.ts — 预过滤 `%` 的消费方
 *   - src/modules/docspace/doc-search-constants.spec.ts — 三角耦合不变量单测
 *   - src/database/pg-session-defaults.spec.ts — 本文件的常量/串/档位反向断言
 *   - test/db-timeout-guardrails.e2e-spec.ts — 打真 PG 的生效证据（57014 / 25P03 / 池等待）
 *   - test/usage-stats-retention-maintenance.e2e-spec.ts — 维护档真 PG 证据（GUC 未下发 / 池归零）
 *   - src/modules/task/task.service.ts — `PG_POOL_SIZE` 的约束方（LOCK-POOL-EXHAUST）
 *
 * [持久踩坑]
 *   PGCONN-DUAL-ASSEMBLY(双装配点): 本仓有两个互不继承的 DataSource 装配点
 *     （data-source.ts 供 CLI/测试、typeorm-options.ts 供运行时），config 里没有共享的
 *     连接选项对象。历史教训形态 = 「只给测试那条加了参数」→ 单测全绿而生产行为不同。
 *     安全方向: 任何连接级参数一律落本文件，两个装配点各自引用同一常量。
 *   LOCK-POOL-EXHAUST(池容量与行锁叠加): 任务更新乐观锁事务持有 1 条连接期间仍用**全局
 *     Repository** 查权限/派生写，每条并发请求还要临时再借 1 条。池全满且都在等第 2 条时，
 *     pg `Pool.connect()` 默认**不超时** ⇒ 请求永久挂死。条件 = 带 token 的并发 PATCH 数
 *     ≥ poolSize。取值依据与残余风险见 `PG_POOL_SIZE` 注释；彻底修法（事务 manager 透传）
 *     属跨模块改造，见 task.service.ts 的 LOCK-POOL-EXHAUST。
 *     **2026-11-12 起本文件给它加了一道兜底**：`connectionTimeoutMillis` 不只管 TCP 建连，
 *     pg-pool 也用它给**池满排队借连接**挂定时器（`pg-pool@3/index.js:206-231`，超时报
 *     `timeout exceeded when trying to connect`）。故"永久挂死"降级为"有界失败"，但死锁
 *     本身仍在（见该注释的残余风险声明）。
 *   MIGRATION-STATEMENT-TIMEOUT(超时误杀迁移): 运行时池上 `migrationsRun: true`，即
 *     fallback 场景下**迁移会在运行时会话里跑**。生产/本机的主迁移通道是 CLI
 *     （deploy.sh:1049 / rebuild.sh:208,222 都是 `migration:run`，走本文件的 CLI 档位 ⇒
 *     无界），但若有人只靠应用启动补迁移，15s 的运行时上限就可能掐掉建索引/回填。
 *     安全方向: 主通道永远先在 CLI 档位把迁移跑完；确需在启动路径跑重迁移时用
 *     `PG_STATEMENT_TIMEOUT_MS=0` 显式解除（.env.example 已登记），**不要**把运行时默认值
 *     调大到失去 fail-fast 意义。
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 改阈值必须复核 `(TRGM_CONTENT + 活 headingW) × 阈值 < SCORE_FLOOR`（零召回损失
 *     证明的残余作用域——v1.87 `%` 腿消融后只覆盖「两 trgm 腿都在阈值下」的行与
 *     trgm-only 模式，见 doc-search.service.ts 文件头 [关键不变量]）并同步该文件
 *     [持久踩坑]
 *   □ 改超时档位必须同步 test/db-timeout-guardrails.e2e-spec.ts 的期望值与本文件 rationale
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */

/**
 * pg_trgm 相似度阈值（`%` 算子的判定线）——连接级会话默认值。
 *
 * rationale（2026-09-25 生产实证，勿凭直觉调大）：
 * - 本值只影响 `%` **算子**（`%` ⇔ `similarity(a,b) >= pg_trgm.similarity_threshold`），
 *   **不影响** `similarity()` **函数**打分——故检索打分公式与 SCORE_FLOOR 语义完全不变，
 *   本参数只放宽「候选集」，不改变任何分数。
 * - DocSpace 检索用 `%` 做索引化预过滤，候选集在**保留该腿的模式/分臂**下必须是
 *   「合成分 ≥ SCORE_FLOOR」的**超集**（trgm-only 模式两腿都在；normal 模式仅 arms=0
 *   的 heading 腿在——v1.87 REV-2 消融了 content 腿与 arms≥1 的两腿，覆盖面见
 *   doc-search.service.ts 文件头 [关键不变量]）。
 *   PG 默认 0.3 会让 `0.05 < similarity < 0.3` 的候选被静默剔除，而这类候选的合成分
 *   可达 0.6×0.2727 ≈ 0.16 > 0.08 ⇒ 默认阈值下预过滤会**丢召回**。
 * - 0.05 的正当性由零召回损失证明给出（三角耦合，见 doc-search.service.ts [持久踩坑]）：
 *   被排除且两 trgm 腿都在阈值下 ⇒ sv 无任一查询词项（ts_rank = 0）且 content/heading
 *   相似度 < 阈值 ⇒ 合成分 < (0.6 + 活 headingW 0.5) × 阈值 = 0.055 < SCORE_FLOOR(0.08)。
 *   余量 0.025 ⇒ 阈值、权重、地板三者中任何一个上调都可能击穿该证明（有单测钉住）。
 * - 为什么不是更低（如 0.01）：`%` 是**索引化**预过滤，越低则 BitmapOr 候选越多、
 *   回表打分的行数越多；0.05 是「证明成立的最高安全档」与「索引收益」的平衡。
 */
export const PG_TRGM_SIMILARITY_THRESHOLD = 0.05;

/**
 * 一套连接超时档位的形状（**语义见下，单位一律毫秒**）。
 *
 * 为什么要一个类型而不是四个散常量：档位是**整组**语义（运行时有界 / CLI 无界），
 * 散常量会让"只改其中一个"变得毫无摩擦，而这类改动正是本批要消灭的隐性行为变更。
 */
export interface PgTimeoutProfile {
  /**
   * 单条**语句**的服务端执行上限（PG `statement_timeout`）。
   * 0 = 不设（不下发 GUC，让服务端/角色的既有设置生效）。
   *
   * 注意语义边界：它掐的是**单条语句**，不是整条请求——多查询端点不受"总和 15s"约束。
   */
  readonly statementTimeoutMillis: number;
  /**
   * 会话**停在事务里且空闲**（等客户端说话）的上限（PG
   * `idle_in_transaction_session_timeout`）。0 = 不设。
   *
   * 与 `statementTimeoutMillis` 互补：后者管"在跑太久"，前者管"锁持着不说话"（漏掉的
   * BEGIN / 代码路径抛错前忘了 ROLLBACK）。正在执行的语句**不**受它影响。
   */
  readonly idleInTransactionTimeoutMillis: number;
  /**
   * 建连（TCP+认证）**以及池满时排队借连接**的上限（pg `connectionTimeoutMillis`）。
   * 0 = 不设（pg 默认，= 永久等待）。
   */
  readonly connectTimeoutMillis: number;
  /**
   * 池内**空闲**连接被回收前的存活时长（pg `idleTimeoutMillis`）。
   * 0 = 永不回收（pg 的 0 语义即关闭该机制）。
   */
  readonly idleTimeoutMillis: number;
}

/**
 * node-postgres 连接附加参数（TypeORM 顶层 `extra`）：**一个连接档位 = 一个对象**。
 *
 * 为什么 `options` 是单个字符串：libpq 的 `options` 是启动包里的**一个**字段，多个 GUC
 * 必须用空格分隔的多个 `-c key=value` 拼在同一个值里（PG 侧等价于建连后依次 SET）。
 *
 * 为什么 `connectionTimeoutMillis` / `idleTimeoutMillis` 放这里而不是顶层：TypeORM 的
 * `PostgresDriver.createPool` 只把顶层 `poolSize`（→`max`）、`connectTimeoutMS`、
 * `applicationName` 映射进 pg 配置，其余池选项**只能经 `extra` 透传**
 * （`typeorm@0.3.30 driver/postgres/PostgresDriver.js:1190-1206`：先 `max: options.poolSize`
 * 再 `...options.extra`）。⚠️ 反向约束：`extra` 在 merge 的**后面**，故 `extra.max` 会覆盖
 * 顶层 `poolSize`——`extra` 里禁止出现 `max`（同一份容量只许一处取值）。
 */
export interface PgConnectionExtra {
  /** libpq 启动参数串（`-c key=value` 用空格分隔；建连即生效，无池化残留风险） */
  readonly options: string;
  /** 建连 + 池满排队借连接的等待上限（ms；0 = 永久等待） */
  readonly connectionTimeoutMillis: number;
  /** 池内空闲连接回收阈值（ms；0 = 永不回收） */
  readonly idleTimeoutMillis: number;
}

/**
 * 运行时档位的**默认值**（可被 env 覆盖，见 {@link PG_TIMEOUT_ENV}）。
 *
 * 取值依据（2026-11-12，B0202b；15s 不是拍的）：
 * - `statementTimeoutMillis = 15_000`：以**可复核的实测最坏值**为分母——同一份 df 降级
 *   闸门标定记录（`search-tuning.ts:139`）给出同一条长查询 **优化后最坏 2699ms**、
 *   优化前最坏 **12100ms**；15s 对**现役口径 ≈ 5.5×**、对**历史最坏 ≈ 1.24×**。
 *   ⚠️ **前提必须一起读**：2699ms 这个口径由 df 降级闸门
 *   （`SEARCH_DF_DEGRADE_THRESHOLD=20000`，候选集超阈即走单字同杠杆降级）维持。**闸门
 *   一旦调高、或新增一条重查询，1.24× 就是最近的悬崖**——那一步必须先把最坏值重测出来，
 *   再决定抬不抬本默认值，而不是让 57014 先在生产上出现。
 *   （防误读：`search-tuning.ts:144` 的 1.9s 只是那条 `content % q` trgm 回表腿的**单点**，
 *   不是最慢合法语句，不能拿它当余量分母——早期版本的本注释就是这么写错的。）
 *   上限的意义**不是**给慢查询留空间：池只有 20 条（PG_POOL_SIZE），单请求挂死在 M12 的
 *   digest single-flight 加持下会从"一个人慢"变成"所有人一起慢"，所以要**尽快把挂死转成
 *   可观测失败**。超时后的行为：PG 报 SQLSTATE **57014**
 *   （`canceling statement due to statement timeout`）→ TypeORM `QueryFailedError` →
 *   当前 API 边界落到通用 500，但**不再挂起**（会话仍可复用——这一点与下面
 *   `idle_in_transaction` 的 25P03 不同，后者会被服务端终止连接；错误码细化见 O3 的独立卡）。
 * - `idleInTransactionTimeoutMillis = 60_000`：本仓事务块内没有跨进程长 await（抽查
 *   notify 播种、docspace transfer、task 乐观锁均为纯 DB），60s 足够任何合法事务；
 *   它的目标形态是**泄漏的会话**（漏 ROLLBACK/分支抛错）持锁占池。与上面 15s 配合：
 *   被它挡住的**等待者**早在 15s 就 57014 失败，泄漏者自身在 60s 被 PG 踢掉。
 * - `connectTimeoutMillis = 5_000`：生产 PG 与后端同机（宿主机进程 + Docker PG，走
 *   loopback），握手是毫秒级，5s 已是 1000× 余量。**关键收益**：pg-pool 用它给池满
 *   排队挂定时器 ⇒ LOCK-POOL-EXHAUST 的"永久挂死"降级为 5s 有界失败（见文件头踩坑）。
 *   不给更大值的理由：多出来的每一秒都是 Agent 那条 HTTP 请求被吊着的秒数。
 * - `idleTimeoutMillis = 10_000`：**等于 pg-pool 现行默认值**，显式写死只是为了不让
 *   依赖升级静默改变池行为。不调大（无测量到的收益）；不调小（重连要走 libpq 握手 +
 *   重建 GUC，池只有 20 条，省不下多少服务端 slot，却增加抖动）。
 */
export const PG_RUNTIME_TIMEOUT_DEFAULTS: Readonly<PgTimeoutProfile> = Object.freeze({
  statementTimeoutMillis: 15_000,
  idleInTransactionTimeoutMillis: 60_000,
  connectTimeoutMillis: 5_000,
  idleTimeoutMillis: 10_000,
});

/**
 * CLI / 迁移 / 真库 e2e 档位（**故意不设语句上限**，且**故意不可被 env 覆盖**）。
 *
 * 为什么不设 `statement_timeout`（0 = 不下发）：
 * - 迁移链有 70 个迁移，含 GIN/BTree 建索引与数据回填；`migrationsTransactionMode`
 *   默认 `'all'` ⇒ 任一语句被掐都会回滚**整条**迁移事务，代价远大于"多等一会"。
 * - 真库 e2e 会克隆 `AppDataSource.options` 建临时库并 `runMigrations()`，慢机上
 *   单条 DDL/回填超过 15s 完全可能 ⇒ 15s 会制造**与产品无关的假红**。
 * - DBA 若在角色/库级配了保护，0 语义（不下发）让它继续生效；显式下发 0 反而会解除它。
 * 为什么不设 `idle_in_transaction_session_timeout`：CLI 会话在事务里"停着"是常态
 *   （迁移 runbook、psql 排障、e2e 在事务中准备 fixture），踢它等于随机毁掉一次迁移。
 * 为什么不给这档位开 env：让 CLI/迁移通道**没有**任何一键收紧的入口，是防"某个环境
 *   顺手设了 `PG_STATEMENT_TIMEOUT_MS` 结果迁移随机失败"的结构性保护。要收紧运行时就
 *   改运行时那四个 env，二者互不影响。
 * `connectTimeoutMillis = 10_000`（2× 运行时）：CLI 的典型故障是"连错 host / PG 还没起来"，
 *   需要**有界**但可以容忍慢 CI；`idleTimeoutMillis = 10_000` 同 pg 默认（CLI 短命，
 *   取值只影响本地反复起停时的回收节奏）。
 */
export const PG_CLI_TIMEOUT_PROFILE: Readonly<PgTimeoutProfile> = Object.freeze({
  statementTimeoutMillis: 0,
  idleInTransactionTimeoutMillis: 0,
  connectTimeoutMillis: 10_000,
  idleTimeoutMillis: 10_000,
});

/**
 * 运行时档位的 env 键名（`.env.example` 必须逐条登记；单位一律毫秒）。
 *
 * 为什么键名带 `_MS`：本仓已有一个 `BOARD_DIGEST_ROUNDTABLE_TTL_MS` 同样带单位后缀，
 * 而"秒/毫秒"混读是这类旋钮最常见的现场事故。
 */
export const PG_TIMEOUT_ENV = Object.freeze({
  statementTimeoutMillis: 'PG_STATEMENT_TIMEOUT_MS',
  idleInTransactionTimeoutMillis: 'PG_IDLE_IN_TRANSACTION_TIMEOUT_MS',
  connectTimeoutMillis: 'PG_CONNECT_TIMEOUT_MS',
  idleTimeoutMillis: 'PG_POOL_IDLE_TIMEOUT_MS',
});

/**
 * 读取一个"毫秒"env 覆盖；未设则用默认值。
 *
 * 严格解析（不猜 truthy、不静默回落）：非法值直接抛错并在文案里点名键与文件——
 * 这类旋钮一旦被静默忽略，症状是"设了没生效"，比启动失败难查得多（同仓
 * `test/require-db.guard.ts` 对 `REQUIRE_DB` 的取值纪律）。
 *
 * @param key      env 键名
 * @param fallback 未设时的默认值
 * @param env      环境变量表（默认 `process.env`，测试可注入）
 * @returns 非负安全整数（毫秒）
 * @throws 值存在但不是非负十进制整数时
 */
export function readMillisEnv(
  key: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  // 空串不是"未设"：`KEY=` 与"没这一行"是两种意图，按未设处理会静默吞掉一次配置错误
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `[pg-session-defaults] 环境变量 ${key} 取值非法（收到 "${raw}"）：` +
        `必须是毫秒的非负整数（0 = 关闭该项）。请修正 .env，或删掉这一行使用默认值 ${fallback}。`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `[pg-session-defaults] 环境变量 ${key} 取值超出安全整数范围（收到 "${raw}"）。`,
    );
  }
  return value;
}

/**
 * 解析运行时档位（env 覆盖 + 默认值）。
 *
 * @param env 环境变量表（默认 `process.env`；测试注入用）
 * @returns 运行时档位（四项均为非负毫秒）
 * @throws 任一 env 值非法时（见 {@link readMillisEnv}）
 */
export function resolveRuntimeTimeoutProfile(
  env: NodeJS.ProcessEnv = process.env,
): PgTimeoutProfile {
  return Object.freeze({
    statementTimeoutMillis: readMillisEnv(
      PG_TIMEOUT_ENV.statementTimeoutMillis,
      PG_RUNTIME_TIMEOUT_DEFAULTS.statementTimeoutMillis,
      env,
    ),
    idleInTransactionTimeoutMillis: readMillisEnv(
      PG_TIMEOUT_ENV.idleInTransactionTimeoutMillis,
      PG_RUNTIME_TIMEOUT_DEFAULTS.idleInTransactionTimeoutMillis,
      env,
    ),
    connectTimeoutMillis: readMillisEnv(
      PG_TIMEOUT_ENV.connectTimeoutMillis,
      PG_RUNTIME_TIMEOUT_DEFAULTS.connectTimeoutMillis,
      env,
    ),
    idleTimeoutMillis: readMillisEnv(
      PG_TIMEOUT_ENV.idleTimeoutMillis,
      PG_RUNTIME_TIMEOUT_DEFAULTS.idleTimeoutMillis,
      env,
    ),
  });
}

/**
 * 把一个档位编译成 TypeORM 的 `extra` 对象（`options` 串 + 两个池超时）。
 *
 * `options` 串的组装规则：pg_trgm 阈值**恒在首位**（既有行为，测试按此断言），其后按
 * 档位非零值追加 `statement_timeout` 与 `idle_in_transaction_session_timeout`；
 * **值为 0 的项不下发**（0 = 不干预，见文件头 [关键不变量] 对"下发 0 会解除 DBA 保护"的说明）。
 *
 * @param profile             超时档位（运行时 / CLI，或测试注入的自定义档位）
 * @param similarityThreshold pg_trgm 相似度阈值（默认取本文件常量；测试可覆盖）
 * @returns 冻结的 `extra`（键集合恒为 `options` / `connectionTimeoutMillis` / `idleTimeoutMillis`）
 * @throws 档位内出现非非负整数时（防手改档位把 '15s' 这类字符串塞进来 ⇒ PG 侧静默无效）
 */
export function buildPgConnectionExtra(
  profile: PgTimeoutProfile,
  similarityThreshold: number = PG_TRGM_SIMILARITY_THRESHOLD,
): Readonly<PgConnectionExtra> {
  const gcKeys = [
    'statementTimeoutMillis',
    'idleInTransactionTimeoutMillis',
    'connectTimeoutMillis',
    'idleTimeoutMillis',
  ] as const;
  for (const key of gcKeys) {
    const value = profile[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(
        `[pg-session-defaults] 超时档位字段 ${key} 非法（收到 ${String(value)}）：必须是毫秒的非负整数。`,
      );
    }
  }

  const startupParams: string[] = [`pg_trgm.similarity_threshold=${similarityThreshold}`];
  if (profile.statementTimeoutMillis > 0) {
    startupParams.push(`statement_timeout=${profile.statementTimeoutMillis}`);
  }
  if (profile.idleInTransactionTimeoutMillis > 0) {
    startupParams.push(
      `idle_in_transaction_session_timeout=${profile.idleInTransactionTimeoutMillis}`,
    );
  }

  return Object.freeze({
    options: startupParams.map((param) => `-c ${param}`).join(' '),
    // pg-pool 用它同时兜住「建连」与「池满排队借连接」两件事（见文件头 LOCK-POOL-EXHAUST）
    connectionTimeoutMillis: profile.connectTimeoutMillis,
    idleTimeoutMillis: profile.idleTimeoutMillis,
  });
}

/**
 * **生产运行时**实际生效的超时档位（module load 时解析一次；env 在进程启动前已就位，
 * 部署脚本 `set -a && source .env` 后由子进程继承）。
 */
export const PG_RUNTIME_TIMEOUT_PROFILE: Readonly<PgTimeoutProfile> =
  resolveRuntimeTimeoutProfile();

/**
 * node-postgres 连接附加参数（**生产运行时**档位）：建连即下发 pg_trgm 阈值与语句/事务
 * 空闲上限，并把建连/池等待与空闲回收交给 pg-pool。
 *
 * 消费方唯一：`src/database/typeorm-options.ts`（`app.module.ts` 的唯一选项源）。
 * 绝不可给 `data-source.ts` 用——那会把 15s 语句上限套到迁移与 e2e 上（见 CLI 档位注释）。
 */
export const PG_CONNECTION_EXTRA: Readonly<PgConnectionExtra> = buildPgConnectionExtra(
  PG_RUNTIME_TIMEOUT_PROFILE,
);

/**
 * node-postgres 连接附加参数（**CLI / 迁移 / 真库 e2e** 档位）：只有 pg_trgm 阈值进
 * `options`（两个超时 GUC 按 0 = 不干预的语义不下发），池超时取 CLI 档位。
 *
 * 消费方唯一：`src/database/data-source.ts`。
 */
export const PG_CLI_CONNECTION_EXTRA: Readonly<PgConnectionExtra> =
  buildPgConnectionExtra(PG_CLI_TIMEOUT_PROFILE);

/**
 * node-postgres 连接附加参数（**维护通道**档位）：与 CLI 档**同一个对象引用**，不另立取值。
 *
 * 场景：`VACUUM (ANALYZE)`、月度大批量 DELETE 这类"耗时由数据量决定、与请求延迟无关"的
 * 后台语句。它们在运行时档的 15s 上限下会被 57014 掐断，而 VACUUM **禁止进事务** ⇒
 * 想在运行时池上用 `SET LOCAL` 临时豁免也没有事务可挂（语义与事务边界见
 * modules/usage-stats/usage-stats-retention.service.ts 文件头）。
 *
 * 为什么直接复用 CLI 档（而不是自建一套"很大但有限"的数字）：
 * - 维护语句的正确上限是**没有上限**：3.4GB 表的 VACUUM 时长取决于数据量，任何拍出来的
 *   数字都只是把"必失败"推迟到下次数据增长；
 * - 0 的语义是"不干预"＝不下发 GUC，让 DBA 在角色/库级设的保护继续生效（同 CLI 档；
 *   显式下发 0 反而会解除它，见文件头 [关键不变量]）；
 * - 另立一套字面量必然与 CLI 档漂移——这正是本文件要消灭的形态。**同一对象**是唯一能用
 *   单测 `toBe` 钉死"同源"的形态（见 pg-session-defaults.spec.ts 维护档小节）。
 *
 * 与另外两档的关系（三档速查）：
 * - 运行时档（`PG_CONNECTION_EXTRA`）：**所有请求路径**（HTTP/MCP 查询与写入）。有界，
 *   挂死要尽快变成可观测失败；
 * - CLI 档（`PG_CLI_CONNECTION_EXTRA`）：TypeORM CLI / 迁移 / 真库 e2e。无界；
 * - 维护档（本常量）：生产进程内的**后台运维通道**。无界，且**独立连接池**（池容量见
 *   database/maintenance-data-source.ts 的 `MAINTENANCE_POOL_SIZE`）——绝不许给请求路径用，
 *   也绝不许把运行时 DataSource 的 `extra` 换成本常量。
 *
 * 消费方唯一：`src/database/maintenance-data-source.ts`。
 */
export const PG_MAINTENANCE_CONNECTION_EXTRA: Readonly<PgConnectionExtra> = PG_CLI_CONNECTION_EXTRA;

/**
 * node-postgres 连接池容量上限（`pg.Pool` 的 `max`；TypeORM 侧由顶层 `poolSize` 透传，
 * 见 typeorm/driver/postgres/PostgresDriver.js:1205 `max: options.poolSize`——未配置时
 * pg 自己默认 10）。
 *
 * **为什么必须显式写死**（2026-10-16，卡 09ffa9a8）：任务更新的乐观锁路径在**持有 1 条
 * 连接的事务**里还要用全局 Repository 查权限与派生写，每条并发请求临时再借 1 条。
 * `pg.Pool.connect()` 默认**不超时**，所以一旦池里所有连接都被这类事务占住、且它们都在
 * 等第 2 条，就是**永久挂死**（不是变慢）。触发条件是「带 token 的并发 PATCH 数 ≥ poolSize」，
 * 而隐式默认 10 是个没有经过任何评估的数字。
 *
 * **取值依据**（不是拍的）：
 * - 下界：必须严格大于「可能同时进行的带 token PATCH 数」。取 **20** ⇒ 需要 20 条并发
 *   带 token 的 PATCH 才可能挂死，是隐式默认值的 2 倍余量；平台现网量级是"少量 Agent 轮询"，
 *   20 已远超现实峰值，同时给普通查询留出并发空间。
 * - 上界：单进程占用 ≤ `PG` 的 `max_connections`。本机 Docker PG **实测 100**（本批未上生产
 *   核对该参数，取 20 时余量足够宽，部署时可顺手复核）。后端 1 个进程 + automcp +
 *   CLI/测试共用该预算；本机常态活跃连接为个位数（实测 6）。
 * - 反向约束：`extra.max` 会**覆盖**本值（TypeORM 先取 `poolSize` 再 merge `extra`），
 *   故禁止在 `extra` 里再写 `max`，否则两处取值漂移且以 extra 为准（同一份数字只许出现一次）。
 *
 * **残余风险（诚实声明，勿读成"已解决"）**：抬高上限只**抬高挂死阈值**，不消除死锁本身。
 * 根因是"事务 + 行锁内再用全局 Repository"，同款形态在本仓还有
 * task.service.ts 的 patchDescription、doc.service.ts、doc-move.service.ts、
 * docspace.service.ts —— 彻底修法（把事务 `manager` 透传进这些查询）是跨模块改造，
 * 需单独立卡；详见 task.service.ts [持久踩坑] LOCK-POOL-EXHAUST。
 * 2026-11-12 补充：`connectionTimeoutMillis`（见运行时档位）已把该形态的**永久挂死**
 * 降级为**有界失败**（`timeout exceeded when trying to connect`），死锁本身仍未消除。
 */
export const PG_POOL_SIZE = 20;
