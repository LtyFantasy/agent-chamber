/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 维护通道（maintenance DataSource）的**选项派生**与**串行 lane 生命周期**守卫
 *
 * [代码职责]
 *   - 钉住派生规则：连接坐标继承运行时、`extra` 与维护档同源（且不是运行时档）、
 *     `poolSize = 1`、entities/migrations 清空、`synchronize/migrationsRun/logging` 关闭；
 *   - 钉住 lane 生命周期：懒创建、并发调用共享同一池且串行执行、最后一个调用结束即
 *     `destroy()`（成功 / 抛错 / 建池失败都要走到）、关闭失败只告警不掩盖结果；
 *   - 钉住**重入防呆**：`work` 内再次调用 `run()` 必须**立即**抛错（不是互等死锁，也
 *     不是等超时）；同时保留并发共享同一池的用例——二者必须被区分，禁止用布尔简化；
 *   - 反向守卫：`extra` 里出现 `max`、把维护档换回运行时档、或从运行时 options 继承
 *     `migrationsRun: true` ⇒ 红。
 *
 * [权威文档]
 *   - 主文档: src/database/maintenance-data-source.ts — 文件头 [关键不变量] 与 [持久踩坑]
 *   - 补充: src/database/pg-session-defaults.ts — 维护档与 CLI 档同源的 rationale
 *
 * [关键不变量]
 *   - **本文件不连库**：lane 的 DataSource 工厂可注入，全部用假对象验证生命周期；
 *     真 PG 证据（GUC 未下发 / pg_stat_activity 归零）在
 *     test/usage-stats-retention-maintenance.e2e-spec.ts，二者分工不得混。
 *   - **并发用例必须断言"只建一个池"**：这是 lane 存在的唯一理由（两个维护池同时扫
 *     同一张大表）；只断言结果正确会放过"每次 run 各建一个池"的退化实现。
 *   - **重入用例必须断言"立即"**：用耗时上界（<500ms）证明不是死锁后超时收口；
 *     同时断言外层 finally 仍销毁了池、下一次 run 仍可懒创建。
 *   - 断言用**字面量**（`1` / 空数组 / false）而非回引常量，改设计值必须改本文件。
 *
 * [关联代码]
 *   - src/database/maintenance-data-source.ts — 被守卫的实现
 *   - src/database/pg-session-defaults.ts — `extra` 期望值来源
 *   - src/modules/usage-stats/usage-stats-retention.service.spec.ts — 消费方的行为单测
 *
 * [修改检查]
 *   □ 改了维护档取值/池容量 ⇒ 同步本文件字面量与 e2e 期望值
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import type { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import {
  buildMaintenanceDataSourceOptions,
  createMaintenanceDataSource,
  MAINTENANCE_APPLICATION_NAME,
  MAINTENANCE_DATA_SOURCE_NAME,
  MAINTENANCE_POOL_SIZE,
  MaintenanceDataSourceLane,
} from './maintenance-data-source';
import {
  PG_CLI_CONNECTION_EXTRA,
  PG_CONNECTION_EXTRA,
  PG_MAINTENANCE_CONNECTION_EXTRA,
  PG_POOL_SIZE,
} from './pg-session-defaults';

/**
 * 一份"运行时 DataSource 会实际持有"的选项（含迁移/同步/日志这些**必须被维护档覆盖**的字段）。
 *
 * 特意把 `migrationsRun` / `synchronize` / `logging` 都设成与维护通道相反的值：如果派生函数
 * 漏了覆盖，下面的断言立刻红——这比只断言"维护档字段对"更能挡住"spread 后忘了 override"。
 */
function runtimeOptions(): PostgresConnectionOptions {
  return {
    type: 'postgres',
    host: 'db.example.internal',
    port: 5433,
    username: 'runtime_user',
    password: 'runtime_password',
    database: 'runtime_db',
    extra: PG_CONNECTION_EXTRA,
    poolSize: PG_POOL_SIZE,
    entities: [],
    migrations: ['/tmp/migrations/*.js'],
    migrationsRun: true,
    synchronize: true,
    logging: true,
    applicationName: 'agent-chamber-runtime',
  } as PostgresConnectionOptions;
}

/** 假 DataSource 的最小形状（lane 只用到 initialize / destroy / isInitialized） */
interface FakeDataSource {
  isInitialized: boolean;
  initialize: jest.Mock<Promise<void>, []>;
  destroy: jest.Mock<Promise<void>, []>;
}

/**
 * 造一个假 DataSource，并把生命周期事件写进共享 log（断言顺序/次数）。
 *
 * `initialize` 成功时把 isInitialized 置 true；`destroy` 成功时置 false——lane 的
 * "关闭失败也置空"分支需要这个标志来区分。
 */
function makeFakeDataSource(log: string[]): FakeDataSource {
  const fake: FakeDataSource = {
    isInitialized: false,
    initialize: jest.fn(async () => {
      log.push('initialize');
      fake.isInitialized = true;
    }),
    destroy: jest.fn(async () => {
      log.push('destroy');
      fake.isInitialized = false;
    }),
  };
  return fake;
}

/** 让出若干轮微任务/宏任务，确保排队中的 lane 调用推进到下一个 await 点 */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('维护通道 DataSource 选项派生', () => {
  it('连接坐标整体继承运行时（host/port/账号/密码/库）', () => {
    const runtime = runtimeOptions();
    const options = buildMaintenanceDataSourceOptions(runtime);

    expect(options.type).toBe('postgres');
    expect(options.host).toBe(runtime.host);
    expect(options.port).toBe(runtime.port);
    expect(options.username).toBe(runtime.username);
    expect(options.password).toBe(runtime.password);
    expect(options.database).toBe(runtime.database);
  });

  it('extra 与维护档同源（同一对象），且不是运行时档', () => {
    const options = buildMaintenanceDataSourceOptions(runtimeOptions());

    expect(options.extra).toBe(PG_MAINTENANCE_CONNECTION_EXTRA);
    // 维护档本身与 CLI 档同一对象（单源，见 pg-session-defaults.spec.ts 的维护档小节）
    expect(options.extra).toBe(PG_CLI_CONNECTION_EXTRA);
    // 反方向：换回运行时档 ⇒ 15s 上限被带进维护池（VACUUM 3.4GB 表必被掐）
    expect(options.extra).not.toBe(PG_CONNECTION_EXTRA);
  });

  it('池容量只经顶层 poolSize 表达：=1，且 extra 里没有 max', () => {
    const options = buildMaintenanceDataSourceOptions(runtimeOptions());

    expect(options.poolSize).toBe(1);
    expect(options.poolSize).toBe(MAINTENANCE_POOL_SIZE);
    // 从运行时继承的 20 必须被覆盖（否则维护池白占 19 条连接的预算）
    expect(options.poolSize).not.toBe(PG_POOL_SIZE);
    expect(options.extra).not.toHaveProperty('max');
  });

  it('metadata 清空、schema 变更关闭：entities/migrations 空、synchronize/migrationsRun 关闭', () => {
    const options = buildMaintenanceDataSourceOptions(runtimeOptions());

    expect(options.entities).toEqual([]);
    expect(options.subscribers).toEqual([]);
    expect(options.migrations).toEqual([]);
    expect(options.migrationsRun).toBe(false);
    expect(options.synchronize).toBe(false);
  });

  it('日志与缓存关闭、连接名/应用名可识别（pg_stat_activity 的抓手）', () => {
    const options = buildMaintenanceDataSourceOptions(runtimeOptions());

    expect(options.logging).toBe(false);
    expect(options.cache).toBe(false);
    expect(options.name).toBe(MAINTENANCE_DATA_SOURCE_NAME);
    expect(options.name).toBe('maintenance');
    expect(options.applicationName).toBe(MAINTENANCE_APPLICATION_NAME);
    expect(options.applicationName).toBe('agent-chamber-maintenance');
  });

  it('不修改入参（派生是纯函数）', () => {
    const runtime = runtimeOptions();
    buildMaintenanceDataSourceOptions(runtime);

    expect(runtime.extra).toBe(PG_CONNECTION_EXTRA);
    expect(runtime.poolSize).toBe(PG_POOL_SIZE);
    expect(runtime.migrationsRun).toBe(true);
    expect(runtime.synchronize).toBe(true);
    expect(runtime.logging).toBe(true);
  });

  it('默认工厂确实用维护档建 DataSource（未初始化，连接交给 lane）', () => {
    const options = buildMaintenanceDataSourceOptions(runtimeOptions());
    const dataSource = createMaintenanceDataSource(options);

    expect(dataSource).toBeInstanceOf(DataSource);
    expect(dataSource.isInitialized).toBe(false);
    expect(dataSource.options.extra).toBe(PG_MAINTENANCE_CONNECTION_EXTRA);
    expect(dataSource.options.poolSize).toBe(1);
  });
});

describe('MaintenanceDataSourceLane 生命周期', () => {
  let log: string[];
  let created: FakeDataSource[];
  let lane: MaintenanceDataSourceLane;

  beforeEach(() => {
    log = [];
    created = [];
    lane = new MaintenanceDataSourceLane({
      resolveRuntimeOptions: runtimeOptions,
      createDataSource: () => {
        const fake = makeFakeDataSource(log);
        created.push(fake);
        return fake as unknown as DataSource;
      },
    });
  });

  it('懒创建：构造 lane 不建池，首次 run 才 initialize 并在结束后 destroy', async () => {
    expect(created).toHaveLength(0);

    const result = await lane.run(async () => 'ok');

    expect(result).toBe('ok');
    expect(created).toHaveLength(1);
    // 顺序证据：先建池，再关池（工作内容由回调自行记录，此处不插桩）
    expect(log).toEqual(['initialize', 'destroy']);
    expect(created[0].isInitialized).toBe(false);
  });

  it('单次 run 内多次使用同一条池（不会每条语句建一个池）', async () => {
    await lane.run(async (dataSource) => {
      // work 内的 ds 就是 lane 创建的那一条；此处只验证同一引用与创建次数
      expect(dataSource).toBe(created[0]);
    });

    expect(created).toHaveLength(1);
    expect(created[0].initialize).toHaveBeenCalledTimes(1);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
  });

  it('并发 run 串行执行且共享同一池：只 initialize 一次、最后统一 destroy', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = lane.run(async () => {
      order.push('first:start');
      await firstGate;
      order.push('first:end');
      return 1;
    });
    const second = lane.run(async () => {
      order.push('second:start');
      return 2;
    });

    // 先让第一个调用完成建池并进入 work，再断言"没有第二个池"
    await flush();
    expect(created).toHaveLength(1);
    expect(created[0].initialize).toHaveBeenCalledTimes(1);

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);

    // 串行证据：第二个 work 必须在第一个 work 结束之后才开始
    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
    // 共享证据：两个调用用的是同一个池实例；且只在最后一个离场后销毁一次
    expect(created).toHaveLength(1);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
    expect(created[0].isInitialized).toBe(false);
  });

  it('重入（work 内再次 run）立即抛明确错误：不死锁、不泄漏维护池', async () => {
    const startedAt = Date.now();

    // 若没有防呆，内层会 await 外层尚未 resolve 的 tail，而外层在等 work 返回 ⇒ 互等死锁
    // （评审实测 800ms 仍不返回）。这里断言的是"立即失败"，不是"超时后失败"。
    await expect(lane.run(async () => lane.run(async () => 'inner'))).rejects.toThrow(
      /\[maintenance-data-source\] lane 不可重入/,
    );

    // 立即抛错：远低于任何超时窗口（死锁形态会一直挂到 jest 超时）
    expect(Date.now() - startedAt).toBeLessThan(500);
    // 外层 finally 仍走完：池建一次、销毁一次；下一次 run 照常懒创建
    expect(created).toHaveLength(1);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
    await expect(lane.run(async () => 'after')).resolves.toBe('after');
    expect(created).toHaveLength(2);
  });

  it('work 抛错：资源仍释放，异常原样上抛', async () => {
    await expect(
      lane.run(async () => {
        throw new Error('deadlock detected');
      }),
    ).rejects.toThrow('deadlock detected');

    expect(created).toHaveLength(1);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
    expect(created[0].isInitialized).toBe(false);
  });

  it('建池失败：不缓存失败结果，下一次 run 重新建池并可成功', async () => {
    const failing = makeFakeDataSource(log);
    failing.initialize.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const succeeding = makeFakeDataSource(log);

    const factory = jest
      .fn<DataSource, [PostgresConnectionOptions]>()
      .mockReturnValueOnce(failing as unknown as DataSource)
      .mockReturnValueOnce(succeeding as unknown as DataSource);
    const retryingLane = new MaintenanceDataSourceLane({
      resolveRuntimeOptions: runtimeOptions,
      createDataSource: factory,
    });

    await expect(retryingLane.run(async () => 'never')).rejects.toThrow('ECONNREFUSED');
    // 初始化阶段失败时 isInitialized=false，此时调 destroy() 会另抛 CannotExecuteNotConnected；
    // 实现选择"不调用 destroy"，由 pg 驱动在 connect 失败时自行释放 socket。
    expect(failing.destroy).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledTimes(1);

    await expect(retryingLane.run(async () => 'ok')).resolves.toBe('ok');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(succeeding.destroy).toHaveBeenCalledTimes(1);
  });

  it('destroy 失败：结果不被吞掉（work 的返回值保留），只走告警出口', async () => {
    const warn = jest.fn();
    const failingDestroy = makeFakeDataSource(log);
    failingDestroy.destroy.mockRejectedValueOnce(new Error('socket already closed'));

    const factory = jest
      .fn<DataSource, [PostgresConnectionOptions]>()
      .mockReturnValueOnce(failingDestroy as unknown as DataSource)
      .mockReturnValueOnce(makeFakeDataSource(log) as unknown as DataSource);
    const warnLane = new MaintenanceDataSourceLane({
      resolveRuntimeOptions: runtimeOptions,
      createDataSource: factory,
      warn,
    });

    await expect(warnLane.run(async () => 'sweep-result')).resolves.toBe('sweep-result');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('维护连接池关闭失败');

    // 关闭失败不缓存：下一次 run 会重新建池（而不是复用可能已损坏的池）
    await warnLane.run(async () => 'second');
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('顺序 run 之间不复用池：第一次关闭后第二次重新懒创建', async () => {
    await lane.run(async () => 'first');
    await lane.run(async () => 'second');

    expect(created).toHaveLength(2);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
    expect(created[1].destroy).toHaveBeenCalledTimes(1);
  });
});
