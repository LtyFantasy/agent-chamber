/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 连接级超时护栏的**真 PG 生效证据**：`statement_timeout` / `idle_in_transaction_session_timeout`
 *     经 libpq `options` 真的送到了服务端并真的会掐断；`connectionTimeoutMillis` /
 *     `idleTimeoutMillis` 真的被 pg-pool 当作池行为执行
 *
 * [代码职责]
 *   - 证明单源文件（src/database/pg-session-defaults.ts）产出的 `extra` **不是只写在纸上**：
 *     ① 运行时档位建连后服务端 `current_setting` = 设计值（毫秒级精确比较）；
 *     ② `SELECT pg_sleep(10)` 在 1.5s 窗口内被掐，SQLSTATE **57014**；
 *     ③ 事务里停着超过窗口 ⇒ 服务端以 **25P03** 终止会话；
 *     ④ 池满时第 2 个 `connect()` 在 connect 窗口内报 `timeout exceeded when trying to connect`
 *        （= LOCK-POOL-EXHAUST 的"永久挂死"降级为有界失败）；
 *     ⑤ 池内空闲连接按 idle 窗口被回收；
 *     ⑥ CLI 档位**不缩小**迁移通道：它的服务端值与"完全不下发 options"的裸连接一致。
 *
 * [权威文档]
 *   - 主文档: src/database/pg-session-defaults.ts — 两套档位 rationale、0 = 不干预的语义
 *   - 补充: node_modules/pg-pool/index.js:206-231（connectionTimeoutMillis 同时兜住排队借连接）、
 *     node_modules/typeorm/driver/postgres/PostgresDriver.js:1190-1206（extra 透传与 merge 顺序）
 *
 * [关键不变量]
 *   - **必须打真 PG**：mock 测不出 libpq 到底有没有下发 `options`（这是本套件与
 *     src/database/pg-session-defaults.spec.ts 的分工——那边只证装配形状）。
 *   - 断言必须用**窗口值而非固定秒数**：`statement_timeout` 取 1.5s、idle 取 1s，靠
 *     "耗时明显小于原始 sleep" 与 SQLSTATE 共同判定，避免慢机假红。
 *   - 每个用例自建池/连接并在 finally 关掉：本套件不许留下后台连接污染其他 suite。
 *
 * [关联代码]
 *   - src/database/pg-session-defaults.ts — 被验证的单源
 *   - test/require-db.guard.ts — `describeDb`（无库时收集期真 skip，不是假绿）
 *
 * [持久踩坑]
 *   - **idle_in_transaction 的报错不会回到"下一条查询"上**：服务端是在会话空闲时主动杀
 *     连接，pg 客户端把它作为 `error` 事件抛出并把 client 标记为不可查询。若写成"等 1s 再
 *     发 SELECT 1 并期望 25P03"，拿到的是 `Client has encountered a connection error`
 *     （没有 code）。故本套件用 `client.once('error')` 捕获那条 FATAL。
 *   - **裸 `pg.Client.query()` 与 TypeORM `DataSource.query()` 返回形状不同**：前者是
 *     `QueryResult`（行在 `.rows`），后者直接给行数组。混用会让断言拿到 `undefined` 而不是
 *     报错（本套件第一版就踩了：`rows[0].st` 读的是 QueryResult 的下标）。
 *   - 本套件**不**用 TypeORM 的 `pg_sleep` 断言迁移场景：迁移档位故意无界，
 *     想验它的"无界"只需验 ⑥（服务端值与裸连接一致）。
 *
 * [修改检查]
 *   □ 改了档位取值 ⇒ 同步本文件的窗口值与期望 SQLSTATE
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import { DataSource } from 'typeorm';
import {
  buildPgConnectionExtra,
  PG_CLI_CONNECTION_EXTRA,
  PG_CONNECTION_EXTRA,
  PG_RUNTIME_TIMEOUT_PROFILE,
  type PgConnectionExtra,
} from '../src/database/pg-session-defaults';
import { DB_CONFIG, DB_TARGET, describeDb } from './require-db.guard';

/**
 * `pg` 的最小形状（后端只把它当 typeorm 的传递依赖用，仓库里没有 `@types/pg`；
 * 不为此新增依赖，只声明本套件真正用到的成员）。
 */
interface PgRawError {
  code?: string;
  message?: string;
}
interface PgClientLike {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(sql: string): Promise<unknown>;
  once(event: 'error', listener: (err: PgRawError) => void): void;
}
interface PgPoolLike {
  readonly idleCount: number;
  readonly totalCount: number;
  connect(): Promise<{ release(): void }>;
  end(): Promise<void>;
  on(event: 'error', listener: (err: PgRawError) => void): void;
}

/** 直接取 pg 的构造函数（不新增 `@types/pg` 依赖，见上方 interface 注释） */
function loadPg(): {
  Client: new (config: Record<string, unknown>) => PgClientLike;
  Pool: new (config: Record<string, unknown>) => PgPoolLike;
} {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('pg') as {
    Client: new (config: Record<string, unknown>) => PgClientLike;
    Pool: new (config: Record<string, unknown>) => PgPoolLike;
  };
}

/** 与 `require-db.guard.ts` 同源的连接凭据（禁止各抄一套，见该文件 DB_CONFIG 注释） */
function connectionConfig(): Record<string, unknown> {
  return {
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    user: DB_CONFIG.username,
    password: DB_CONFIG.password,
    database: DB_CONFIG.database,
  };
}

/** 用某个 `extra` 建一个最小 DataSource（只为本套件验证连接级参数，不挂实体） */
function makeDataSource(extra: Readonly<PgConnectionExtra>): DataSource {
  return new DataSource({
    type: 'postgres',
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    username: DB_CONFIG.username,
    password: DB_CONFIG.password,
    database: DB_CONFIG.database,
    extra,
    poolSize: 2,
    synchronize: false,
  });
}

/**
 * 从任意层级的错误里挖出 SQLSTATE。
 *
 * TypeORM 把驱动错误包成 `QueryFailedError` 并同时挂 `driverError`（0.3.x 会 `Object.assign`
 * 顶层，但那是实现细节，不做唯一依赖）；裸 pg 错误则直接带 `code`。
 */
function sqlStateOf(err: unknown): string | undefined {
  const asError = err as { code?: string; driverError?: { code?: string } } | undefined;
  return asError?.driverError?.code ?? asError?.code;
}

/** 断言实际耗时落在"被窗口掐断"的区间（而不是把原始 sleep 睡完） */
function expectInterruptedBefore(elapsedMs: number, originalMs: number, windowMs: number): void {
  expect(elapsedMs).toBeLessThan(originalMs);
  // 下界只做宽松校验（慢机 timer 抖动、连接复用都可能晚个几百毫秒）
  expect(elapsedMs).toBeGreaterThanOrEqual(Math.max(0, windowMs - 300));
}

describeDb('DB 超时护栏（真 PG 生效证据）', () => {
  it(`运行时 extra 真的把两个 GUC 送到服务端（${DB_TARGET}）`, async () => {
    const ds = makeDataSource(PG_CONNECTION_EXTRA);
    await ds.initialize();
    try {
      const [row] = (await ds.query(
        `SELECT (extract(epoch from current_setting('statement_timeout')::interval) * 1000)::int AS statement_ms,
                (extract(epoch from current_setting('idle_in_transaction_session_timeout')::interval) * 1000)::int AS idle_ms`,
      )) as Array<{ statement_ms: number; idle_ms: number }>;

      // 毫秒级精确比较：'15s' / '1min' 这类文案形态交给 PG，本断言只认数值
      expect(row.statement_ms).toBe(PG_RUNTIME_TIMEOUT_PROFILE.statementTimeoutMillis);
      expect(row.idle_ms).toBe(PG_RUNTIME_TIMEOUT_PROFILE.idleInTransactionTimeoutMillis);
    } finally {
      await ds.destroy();
    }
  }, 30_000);

  it('statement_timeout 生效：pg_sleep(10) 在 1.5s 窗口内被掐，SQLSTATE 57014', async () => {
    const windowMs = 1_500;
    // 原始 sleep 取 10s（而不是 3s）：被掐的时刻恒等于窗口，故 `elapsed < originalMs` 的
    // 区分度随 originalMs 变大而变大——3s 时只剩 1.5s 调度余量，重载 CI 上 sleep/定时器
    // 抖动可能把 elapsed 推到 3s 以上造成**假红**（断言强度不变，只是把余量拉开）。
    const originalMs = 10_000;
    const ds = makeDataSource(
      buildPgConnectionExtra({ ...PG_RUNTIME_TIMEOUT_PROFILE, statementTimeoutMillis: windowMs }),
    );
    await ds.initialize();
    try {
      const startedAt = Date.now();
      const failure = await ds.query(`SELECT pg_sleep(${originalMs / 1000})`).then(
        () => null,
        (err: unknown) => err,
      );
      const elapsed = Date.now() - startedAt;

      expect(failure).not.toBeNull();
      // 57014 = query_canceled：这是"有界失败"的可识别凭据（不是 TCP 断连、不是 OOM）
      expect(sqlStateOf(failure)).toBe('57014');
      expect((failure as PgRawError).message ?? '').toMatch(/statement timeout/i);
      expectInterruptedBefore(elapsed, originalMs, windowMs);
    } finally {
      await ds.destroy();
    }
  }, 30_000);

  it('idle_in_transaction_session_timeout 生效：事务里停着超窗 ⇒ 25P03 终止会话', async () => {
    const windowMs = 1_000;
    const { Client } = loadPg();
    const client = new Client({
      ...connectionConfig(),
      // 只带 idle 窗口，statement_timeout 保持运行时的默认（与本用例无关）
      options: buildPgConnectionExtra({
        ...PG_RUNTIME_TIMEOUT_PROFILE,
        idleInTransactionTimeoutMillis: windowMs,
      }).options,
      connectionTimeoutMillis: PG_RUNTIME_TIMEOUT_PROFILE.connectTimeoutMillis,
    });
    await client.connect();
    try {
      // 服务端在会话**空闲**时主动杀连接 ⇒ 报错走 client 的 error 事件（见文件头 [持久踩坑]）
      const fatal = new Promise<PgRawError>((resolve) => client.once('error', resolve));
      await client.query('BEGIN');
      const err = await Promise.race([
        fatal,
        new Promise<PgRawError>((_resolve, reject) => {
          const timer = setTimeout(
            () =>
              reject(new Error(`idle-in-transaction 未在 ${windowMs}ms 窗口内触发（25P03 缺失）`)),
            windowMs + 4_000,
          );
          timer.unref?.();
        }),
      ]);

      // 25P03 = idle_in_transaction_session_timeout 的服务端终止码
      expect(sqlStateOf(err)).toBe('25P03');
    } finally {
      // 服务端已杀连接，end() 可能抛（"not queryable"）—— 这条路径上的失败不影响断言
      await client.end().catch(() => undefined);
    }
  }, 30_000);

  it('connectionTimeoutMillis 生效：池满时第 2 个 connect() 有界失败（LOCK-POOL-EXHAUST 兜底）', async () => {
    const windowMs = 500;
    const { Pool } = loadPg();
    const pool = new Pool({
      ...connectionConfig(),
      // max:1 制造"池满"；connect 窗口 0.5s ⇒ 排队者必须有界失败，而不是永远挂着
      max: 1,
      ...buildPgConnectionExtra({ ...PG_RUNTIME_TIMEOUT_PROFILE, connectTimeoutMillis: windowMs }),
    });
    pool.on('error', () => undefined); // 池级 error 必须有人接，否则 unhandled 会让进程崩
    const first = await pool.connect();
    try {
      const startedAt = Date.now();
      const failure = await pool.connect().then(
        () => null,
        (err: unknown) => err,
      );
      const elapsed = Date.now() - startedAt;

      expect(failure).not.toBeNull();
      // pg-pool 的排队超时文案（pg-pool/index.js:224）——它是"池等满"与"握手失败"的区分点
      expect((failure as PgRawError).message ?? '').toMatch(
        /timeout exceeded when trying to connect/i,
      );
      expectInterruptedBefore(elapsed, 5_000, windowMs);
    } finally {
      first.release();
      await pool.end();
    }
  }, 30_000);

  it('idleTimeoutMillis 生效：池内空闲连接按窗口回收', async () => {
    const idleWindowMs = 300;
    const { Pool } = loadPg();
    const pool = new Pool({
      ...connectionConfig(),
      max: 1,
      ...buildPgConnectionExtra({
        ...PG_RUNTIME_TIMEOUT_PROFILE,
        idleTimeoutMillis: idleWindowMs,
      }),
    });
    pool.on('error', () => undefined);
    try {
      const client = await pool.connect();
      expect(pool.totalCount).toBe(1);
      client.release();
      expect(pool.idleCount).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, idleWindowMs + 700));

      // 回收 = 池里连 idle 都没有了（pg-pool 在 idle 超时后 end() 该 client）
      expect(pool.idleCount).toBe(0);
      expect(pool.totalCount).toBe(0);
    } finally {
      await pool.end();
    }
  }, 30_000);

  it('CLI 档位不缩小迁移通道：服务端值与"完全不下发 options"的裸连接一致', async () => {
    // 迁移/回填/e2e 的长查询跑在 CLI 档位上。它的正确语义是"不干预"：不下发
    // statement_timeout / idle_in_transaction_session_timeout，让服务端（或 DBA 在角色级
    // 设的保护）说了算 —— 而不是显式下发 0 把别人的保护解除。
    const { Client } = loadPg();
    const bare = new Client({ ...connectionConfig() });
    const cli = new Client({ ...connectionConfig(), ...PG_CLI_CONNECTION_EXTRA });
    await bare.connect();
    await cli.connect();
    try {
      const probe = `SELECT current_setting('statement_timeout') AS st,
                            current_setting('idle_in_transaction_session_timeout') AS it`;
      // ⚠️ 裸 pg.Client 的 query() 解析成 QueryResult（行在 `.rows`），不是 TypeORM
      // DataSource.query() 那样直接给行数组——两者形状不同，别互相抄断言。
      const bareResult = (await bare.query(probe)) as {
        rows: Array<{ st: string; it: string }>;
      };
      const cliResult = (await cli.query(probe)) as {
        rows: Array<{ st: string; it: string }>;
      };
      const [bareRow] = bareResult.rows;
      const [cliRow] = cliResult.rows;

      expect(cliRow.st).toBe(bareRow.st);
      expect(cliRow.it).toBe(bareRow.it);
      // 反方向：CLI 档位也该把 pg_trgm 阈值带上（检索召回的同一份前提）
      const trgmResult = (await cli.query(
        `SELECT current_setting('pg_trgm.similarity_threshold') AS threshold`,
      )) as { rows: Array<{ threshold: string }> };
      expect(Number(trgmResult.rows[0].threshold)).toBeGreaterThan(0);
    } finally {
      await cli.end().catch(() => undefined);
      await bare.end().catch(() => undefined);
    }
  }, 30_000);
});
