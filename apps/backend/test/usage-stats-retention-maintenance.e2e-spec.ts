/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 维护连接档（maintenance DataSource）的**真 PG 生效证据**：
 *     ① 维护连接的服务端 `statement_timeout` 未被下发（运行时对照档是 50ms）；
 *     ② 维护 lane 内的长语句 / `VACUUM (ANALYZE)` 不被 50ms 上限截断（运行时连接作对照会 57014）；
 *     ③ retention sweep 的 DELETE 与 VACUUM 都走维护 lane，结束后维护池关闭
 *        （`isInitialized === false` + `pg_stat_activity` 归零），且**其他连接的服务端 GUC
 *        未被修改**（同一条运行时连接前后都还是 50ms）；
 *     ④ 两个 sweep 并发触发时只建一个维护池（lane 串行，创建次数 = 1）。
 *
 * [代码职责]
 *   - 用真库证明"维护档 = 不干预"不是纸面配置：`current_setting`（与**裸连接**同值，
 *     不是字面 `0`——对 DBA 角色级保护免疫）、`pg_sleep` 的 57014 对照、
 *     `pg_stat_activity.application_name` 三条证据链。
 *
 * [权威文档]
 *   - 主文档: src/database/maintenance-data-source.ts — lane 生命周期与池容量 rationale
 *   - 补充: src/database/pg-session-defaults.ts — 维护档与 CLI 档同源（0 = 不下发）
 *
 * [关键不变量]
 *   - **必须打真 PG**：mock 测不出 libpq 是否把 `options` 送到了服务端，也测不出
 *     `pg_stat_activity` 里的连接是否真的消失（单元测试分工见 maintenance-data-source.spec.ts）。
 *   - **50ms 是"测试时间尺度的 15s"**：15s 上限在单测/CI 里等不起，故把运行时档临时调到
 *     50ms 作对照；维护档必须连 50ms 都不受（`pg_sleep(0.2)` 能跑完）。若维护档误继承了
 *     运行时 extra，本套件会拿到 57014 而不是超时——失败信号是精确的。
 *   - **statement_timeout 断言必须对裸连接取基线**：维护档语义是"不下发"，不是"值 = 0"。
 *     钉死字面 `'0'` 会在 DBA 配置 `ALTER ROLE ... SET statement_timeout` 时假红；
 *     断言"维护连接 == 完全不带 options 的裸连接"才是正确命题。
 *   - **每个用例自建 lane，并断言池已关闭**：本套件不许把维护连接留给下一个 suite；
 *     `pg_stat_activity` 用 application_name 过滤，不靠猜 pid。
 *   - 插入的过期桶用**专属 route** 标识，清理按 route 精确删除（不删开发库其他数据）。
 *
 * [关联代码]
 *   - src/database/maintenance-data-source.ts — 被验证的实现
 *   - src/modules/usage-stats/usage-stats-retention.service.ts — 真实 sweep 路径
 *   - test/db-timeout-guardrails.e2e-spec.ts — 运行时/CLI 档的对应真库证据
 *   - test/require-db.guard.ts — `describeDb`（无库时收集期真 skip，不是假绿）
 *
 * [修改检查]
 *   □ 改了维护档取值 ⇒ 同步本文件的窗口值（50ms / 0.2s）与期望
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import { DataSource } from 'typeorm';
import type { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import {
  buildPgConnectionExtra,
  PG_RUNTIME_TIMEOUT_PROFILE,
  type PgConnectionExtra,
} from '../src/database/pg-session-defaults';
import {
  createMaintenanceDataSource,
  MAINTENANCE_APPLICATION_NAME,
  MAINTENANCE_POOL_SIZE,
  MaintenanceDataSourceLane,
} from '../src/database/maintenance-data-source';
import { UsageStatsRetentionService } from '../src/modules/usage-stats/usage-stats-retention.service';
import { DB_CONFIG, DB_TARGET, describeDb } from './require-db.guard';

/**
 * 运行时对照档的语句上限（测试时间尺度的 15s 替身）。
 * 必须小于 `LONG_SLEEP_SECONDS`，否则"维护连接没被截断"的断言失去区分度。
 */
const RUNTIME_CONTROL_TIMEOUT_MS = 50;

/** 长语句睡眠时长（秒）。0.2s = 50ms 窗口的 4 倍，稳定大于对照档上限。 */
const LONG_SLEEP_SECONDS = 0.2;

/** 插入的过期桶专属路由（清理/断言都按它精确定位，不碰开发库其他数据） */
const E2E_RETENTION_ROUTE = '/__e2e__/retention-maintenance';

/** 运行时对照档：trgm 阈值 + 50ms 语句上限（与生产同结构，只把窗口压到可测尺度） */
const RUNTIME_CONTROL_EXTRA: Readonly<PgConnectionExtra> = buildPgConnectionExtra({
  ...PG_RUNTIME_TIMEOUT_PROFILE,
  statementTimeoutMillis: RUNTIME_CONTROL_TIMEOUT_MS,
});

/**
 * 用测试库凭据 + 指定连接档造 DataSource 选项（与 data-source.ts 同形，但不挂迁移/实体）。
 *
 * @param extra 连接级参数（运行时对照档 / 维护档由被测代码自行替换）
 * @returns 可交给 `new DataSource()` 的选项
 */
function postgresOptions(extra: Readonly<PgConnectionExtra>): PostgresConnectionOptions {
  return {
    type: 'postgres',
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    username: DB_CONFIG.username,
    password: DB_CONFIG.password,
    database: DB_CONFIG.database,
    extra,
    poolSize: 2,
    entities: [],
    migrations: [],
    migrationsRun: false,
    synchronize: false,
    logging: false,
  } as PostgresConnectionOptions;
}

/**
 * 从任意层级的错误里挖出 SQLSTATE（TypeORM 包一层 `QueryFailedError.driverError`）。
 *
 * @param err 捕获到的异常
 * @returns SQLSTATE（57014 = statement_timeout），缺失时 undefined
 */
function sqlStateOf(err: unknown): string | undefined {
  const asError = err as { code?: string; driverError?: { code?: string } } | undefined;
  return asError?.driverError?.code ?? asError?.code;
}

describeDb(`维护连接档（真 PG 证据，${DB_TARGET}）`, () => {
  /** 运行时对照 DataSource：50ms 语句上限，用来证明"上限确实会掐断"以及"它没被污染" */
  let runtime: DataSource;

  beforeAll(async () => {
    runtime = new DataSource(postgresOptions(RUNTIME_CONTROL_EXTRA));
    await runtime.initialize();
  });

  afterAll(async () => {
    if (runtime?.isInitialized) await runtime.destroy();
  });

  /**
   * 读取某条 DataSource 连接上的服务端 `statement_timeout`（原样返回 PG 的文本形态）。
   *
   * @param dataSource 被探测的 DataSource
   * @returns 服务端当前值（`'0'` = 未设置；`'50ms'` = 运行时对照档）
   */
  async function readStatementTimeout(dataSource: DataSource): Promise<string> {
    const [row] = await dataSource.query<Array<{ statement_timeout: string }>>(
      `SELECT current_setting('statement_timeout') AS statement_timeout`,
    );
    return row.statement_timeout;
  }

  /**
   * 读取一条"完全不传 `extra` / `options`"的裸连接上的 `statement_timeout`。
   *
   * 为什么需要它：维护档的正确语义是**不下发**（让服务端/角色级设置生效），而不是把值
   * 钉成字面 `'0'`。以裸连接为基线断言"维护连接 == 裸连接"，既证明维护档没有下发任何
   * 超时 GUC，又对 DBA 在角色级设的保护（`ALTER ROLE ... SET statement_timeout`）免疫——
   * 否则代码正确、测试却会假红。
   *
   * @returns 裸连接上的服务端 `statement_timeout` 文本值
   */
  async function readBareStatementTimeout(): Promise<string> {
    const bare = new DataSource({
      type: 'postgres',
      host: DB_CONFIG.host,
      port: DB_CONFIG.port,
      username: DB_CONFIG.username,
      password: DB_CONFIG.password,
      database: DB_CONFIG.database,
      entities: [],
      migrations: [],
      migrationsRun: false,
      synchronize: false,
      logging: false,
      poolSize: 1,
      // 刻意不传 extra：连 pg_trgm 阈值都不下发，纯服务端默认
    } as PostgresConnectionOptions);
    await bare.initialize();
    try {
      return await readStatementTimeout(bare);
    } finally {
      await bare.destroy();
    }
  }

  /**
   * 统计当前仍存活的维护连接数（按 `application_name` 过滤）。
   *
   * @returns pg_stat_activity 中 application_name = 维护应用名的行数
   */
  async function countMaintenanceConnections(): Promise<number> {
    const [row] = await runtime.query<Array<{ count: string }>>(
      `SELECT count(*)::text AS count FROM pg_stat_activity WHERE application_name = $1`,
      [MAINTENANCE_APPLICATION_NAME],
    );
    return Number(row.count);
  }

  /**
   * 轮询等待维护连接归零（`destroy()` 后服务端回收有极小异步窗口，直接断言会偶发假红）。
   *
   * @param timeoutMs 最长等待（默认 2s）
   * @returns 超时后最后一次观测到的连接数（调用方断言 = 0）
   */
  async function waitForNoMaintenanceConnections(timeoutMs = 2_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let observed = await countMaintenanceConnections();
    while (observed !== 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      observed = await countMaintenanceConnections();
    }
    return observed;
  }

  /**
   * 造一条接在运行时 DataSource 上的维护 lane（生产同款派生路径）。
   *
   * @returns 未使用过的 lane（首次 run 才建维护池）
   */
  function makeLane(): MaintenanceDataSourceLane {
    return new MaintenanceDataSourceLane({
      // 运行时 options 是联合类型；本套件与生产一样固定 postgres
      resolveRuntimeOptions: () => runtime.options as PostgresConnectionOptions,
    });
  }

  it('维护连接不下发 statement_timeout（运行时对照 50ms 已生效），池关闭后连接归零', async () => {
    // 对照组：运行时档的 50ms 确实送到了服务端
    expect(await readStatementTimeout(runtime)).toBe('50ms');
    // 基线：完全不传 options 的裸连接。"维护档不下发"的正确断言是与它同值，
    // 而不是钉死字面 '0'——DBA 角色级保护会被合法继承，字面断言会假红。
    const bareTimeout = await readBareStatementTimeout();

    let maintenanceDataSource: DataSource | undefined;
    await makeLane().run(async (dataSource) => {
      maintenanceDataSource = dataSource;
      // 维护档 = 不干预：服务端值必须与裸连接逐字一致（既证明没下发，又对环境免疫）
      expect(await readStatementTimeout(dataSource)).toBe(bareTimeout);
      // 池容量 1 + application_name 已下发：维护池此刻恰好 1 条连接
      expect(await countMaintenanceConnections()).toBe(MAINTENANCE_POOL_SIZE);
    });

    // 回调结束 ⇒ lane 关闭维护池（连接级证据：DataSource 不再 initialized）
    expect(maintenanceDataSource?.isInitialized).toBe(false);
    expect(await waitForNoMaintenanceConnections()).toBe(0);
  }, 30_000);

  it('lane 内的长语句与 VACUUM 不被 50ms 上限截断；对照连接会被 57014 掐断', async () => {
    // 先证明 50ms 上限真的会掐（否则下面的"没被掐"可能只是上限没生效）
    const controlFailure = await runtime.query(`SELECT pg_sleep(${LONG_SLEEP_SECONDS})`).then(
      () => null,
      (err: unknown) => err,
    );
    expect(controlFailure).not.toBeNull();
    expect(sqlStateOf(controlFailure)).toBe('57014');

    // 小表用于真跑一次 VACUUM（临时表不可跨连接，故用普通表 + 专属表名）
    const table = `retention_maint_e2e_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
    await runtime.query(`CREATE TABLE ${table} (id int PRIMARY KEY, payload text)`);
    try {
      await runtime.query(
        `INSERT INTO ${table} SELECT g, repeat('x', 100) FROM generate_series(1, 2000) AS g`,
      );
      await runtime.query(`DELETE FROM ${table} WHERE id % 2 = 0`);

      let maintenanceDataSource: DataSource | undefined;
      const startedAt = Date.now();
      await makeLane().run(async (dataSource) => {
        maintenanceDataSource = dataSource;
        // 0.2s 是 50ms 的 4 倍：若维护档误继承运行时 extra，这里会 57014
        await dataSource.query(`SELECT pg_sleep(${LONG_SLEEP_SECONDS})`);
        // VACUUM 禁止进事务；维护池上独立 query = 简单查询协议，且没有语句上限
        await dataSource.query(`VACUUM (ANALYZE) ${table}`);
      });
      const elapsed = Date.now() - startedAt;

      // 睡眠本身跑满 ⇒ 没有被 50ms 截断（VACUUM 紧随其后成功返回）
      expect(elapsed).toBeGreaterThanOrEqual(LONG_SLEEP_SECONDS * 1000);
      expect(maintenanceDataSource?.isInitialized).toBe(false);
    } finally {
      await runtime.query(`DROP TABLE IF EXISTS ${table}`);
    }

    // 其他连接未被污染：运行时对照档的服务端值仍是 50ms
    expect(await readStatementTimeout(runtime)).toBe('50ms');
  }, 30_000);

  it('retention sweep 的 DELETE + VACUUM 走维护 lane：过期桶被删、池关闭、其他连接 GUC 不变', async () => {
    // 固定一条运行时连接，前后对比它自己的服务端 GUC（比"另借一条"更能证明没被 SET 污染）
    const runtimeRunner = runtime.createQueryRunner();
    await runtimeRunner.connect();
    try {
      const beforeRows = (await runtimeRunner.query(
        `SELECT current_setting('statement_timeout') AS st`,
      )) as Array<{ st: string }>;
      expect(beforeRows[0].st).toBe('50ms');

      // 造一条 14 个月前的桶（保留期 13 个月 ⇒ 必然被本轮 sweep 删除）
      await runtime.query(
        `INSERT INTO api_usage_stats_hourly
           (bucket_start, channel, mcp_surface, tool_name, method, route, actor_id, actor_type,
            status_class, call_count, latency_sum_ms, latency_max_ms)
         VALUES (now() - interval '14 months', 'rest', '', '', 'GET', $1, NULL, 'anonymous',
                 '2xx', 1, 1, 1)`,
        [E2E_RETENTION_ROUTE],
      );

      const lane = makeLane();
      const innerRun = lane.run.bind(lane);
      let maintenanceDataSource: DataSource | undefined;
      // 旁路捕获 lane 内使用的维护 DataSource（只读观测，不改变行为）
      lane.run = <T>(work: (dataSource: DataSource) => Promise<T>): Promise<T> =>
        innerRun(async (dataSource) => {
          maintenanceDataSource = dataSource;
          return work(dataSource);
        });

      const service = new UsageStatsRetentionService(lane);
      const result = await service.purgeExpiredBuckets();

      // 删除确实发生（专属 route 的行必须消失），且 VACUUM 成功后 purge 才返回
      expect(result.deletedRows).toBeGreaterThanOrEqual(1);
      expect(result.batches).toBe(1);
      const [left] = await runtime.query<Array<{ count: number }>>(
        `SELECT count(*)::int AS count FROM api_usage_stats_hourly WHERE route = $1`,
        [E2E_RETENTION_ROUTE],
      );
      expect(left.count).toBe(0);

      // 生命周期：sweep 结束即关闭维护池（成功路径），连接清零
      expect(maintenanceDataSource?.isInitialized).toBe(false);
      expect(await waitForNoMaintenanceConnections()).toBe(0);

      // 同一条运行时连接的服务端 GUC 前后完全一致 ⇒ 维护 lane 没有会话级 SET 泄漏
      const afterRows = (await runtimeRunner.query(
        `SELECT current_setting('statement_timeout') AS st`,
      )) as Array<{ st: string }>;
      expect(afterRows[0].st).toBe('50ms');
    } finally {
      await runtime.query(`DELETE FROM api_usage_stats_hourly WHERE route = $1`, [
        E2E_RETENTION_ROUTE,
      ]);
      await runtimeRunner.release();
    }
  }, 60_000);

  it('两个维护 sweep 并发触发只建一个维护池（lane 串行 + 末位离场销毁）', async () => {
    let creationCount = 0;
    const lane = new MaintenanceDataSourceLane({
      resolveRuntimeOptions: () => runtime.options as PostgresConnectionOptions,
      createDataSource: (options) => {
        creationCount += 1;
        return createMaintenanceDataSource(options);
      },
    });
    const service = new UsageStatsRetentionService(lane);

    // 两个 sweep 同时入队：第二个必须在第一个的 work 结束后才拿到同一条池（不并存）
    await Promise.all([service.purgeExpiredBuckets(), service.purgeExpiredBuckets()]);

    // 串行 lane 的证据：进程内只创建过 1 个维护池，而不是每个 sweep 各建一个
    expect(creationCount).toBe(1);
    expect(await waitForNoMaintenanceConnections()).toBe(0);
  }, 60_000);
});
