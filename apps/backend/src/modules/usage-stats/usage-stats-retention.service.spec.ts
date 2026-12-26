/**
 * 保留策略单测：cron 元数据（UTC！）+ 分批 catch-up + 维护 lane 的归属与事务边界。
 *
 * 为什么单独钉"全部经维护 lane"：`VACUUM` 不能在事务块内执行，且 3.4GB 表的 VACUUM 在
 * 运行时档 15s 下会被 57014 掐断——一旦本服务绕过 lane 直接拿运行时 DataSource，
 * 月度清理会在生产第一次删除时才失败（月频 cron 的典型坑）。本文件用假 lane 断言
 * "删除批次与 VACUUM 都发生在同一个维护回调内"，真实 GUC/连接归零证据在
 * test/usage-stats-retention-maintenance.e2e-spec.ts。
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { MaintenanceDataSourceLane } from '../../database/maintenance-data-source';
import {
  USAGE_STATS_RETENTION_BATCH_SIZE,
  USAGE_STATS_RETENTION_CRON,
  USAGE_STATS_RETENTION_DELETE_SQL,
  USAGE_STATS_RETENTION_TIME_ZONE,
  USAGE_STATS_RETENTION_VACUUM_SQL,
  UsageStatsRetentionService,
} from './usage-stats-retention.service';

describe('UsageStatsRetentionService', () => {
  let events: string[];
  let queryRunner: { query: jest.Mock; release: jest.Mock };
  let maintenanceDataSource: { createQueryRunner: jest.Mock; query: jest.Mock };
  let laneRun: jest.Mock;
  let lane: MaintenanceDataSourceLane;
  let service: UsageStatsRetentionService;

  beforeEach(() => {
    events = [];
    queryRunner = {
      query: jest.fn(async () => {
        events.push('delete');
        return { affected: 0 };
      }),
      release: jest.fn(async () => {
        events.push('release');
      }),
    };
    maintenanceDataSource = {
      createQueryRunner: jest.fn(() => queryRunner),
      query: jest.fn(async () => {
        events.push('vacuum');
        return [[], 0];
      }),
    };
    // 假 lane：把维护 DataSource 直接交给 work，并记录调用次数（真实串行/关池在
    // maintenance-data-source.spec.ts 覆盖）
    laneRun = jest.fn(async (work: (dataSource: DataSource) => Promise<unknown>) =>
      work(maintenanceDataSource as unknown as DataSource),
    );
    lane = { run: laneRun } as unknown as MaintenanceDataSourceLane;
    service = new UsageStatsRetentionService(lane);
  });

  afterEach(() => jest.clearAllMocks());

  it('@Cron 元数据：表达式 30 4 1 * *（每月 1 日 04:30）', () => {
    // @nestjs/schedule 把选项存进 'SCHEDULE_CRON_OPTIONS' 元数据（该常量名在
    // 包内未从 index 导出，故按字面量读取，attachment-gc.service.spec.ts 同先例）
    const cron = Reflect.getMetadata(
      'SCHEDULE_CRON_OPTIONS',
      UsageStatsRetentionService.prototype.sweepExpiredBuckets,
    ) as { cronTime?: string; timeZone?: string } | undefined;
    expect(cron?.cronTime).toBe(USAGE_STATS_RETENTION_CRON);
    expect(cron?.cronTime).toBe('30 4 1 * *');
  });

  it('@Cron 元数据：timeZone 必须是 UTC（缺省会用进程本地时区，host=Asia/Shanghai 差 8 小时）', () => {
    const cron = Reflect.getMetadata(
      'SCHEDULE_CRON_OPTIONS',
      UsageStatsRetentionService.prototype.sweepExpiredBuckets,
    ) as { timeZone?: string } | undefined;
    expect(cron?.timeZone).toBe(USAGE_STATS_RETENTION_TIME_ZONE);
    expect(cron?.timeZone).toBe('UTC');
  });

  it('删除 SQL 带 13 个月阈值与 LIMIT 分批', () => {
    expect(USAGE_STATS_RETENTION_DELETE_SQL).toContain("interval '13 months'");
    expect(USAGE_STATS_RETENTION_DELETE_SQL).toContain(`LIMIT ${USAGE_STATS_RETENTION_BATCH_SIZE}`);
    expect(USAGE_STATS_RETENTION_DELETE_SQL).toContain('id IN (');
  });

  it('单批删尽（不足一批）→ 一轮结束', async () => {
    queryRunner.query.mockResolvedValue({ affected: 3 });

    const result = await service.purgeExpiredBuckets();

    expect(result).toEqual({ deletedRows: 3, batches: 1 });
    expect(queryRunner.query).toHaveBeenCalledTimes(1);
  });

  it('满批 → 继续下一轮 catch-up，直到不足一批', async () => {
    queryRunner.query
      .mockResolvedValueOnce({ affected: USAGE_STATS_RETENTION_BATCH_SIZE })
      .mockResolvedValueOnce({ affected: USAGE_STATS_RETENTION_BATCH_SIZE })
      .mockResolvedValueOnce({ affected: 17 });

    const result = await service.purgeExpiredBuckets();

    expect(result).toEqual({ deletedRows: 2 * USAGE_STATS_RETENTION_BATCH_SIZE + 17, batches: 3 });
    expect(queryRunner.query).toHaveBeenCalledTimes(3);
    // 每批都是同一条参数化删除语句（无内插用户输入）
    expect(queryRunner.query.mock.calls[0][0]).toBe(USAGE_STATS_RETENTION_DELETE_SQL);
  });

  it('恰好整批后已删尽（下一轮 0 行）→ 以 rowCount=0 收口', async () => {
    queryRunner.query
      .mockResolvedValueOnce({ affected: USAGE_STATS_RETENTION_BATCH_SIZE })
      .mockResolvedValueOnce({ affected: 0 });

    const result = await service.purgeExpiredBuckets();

    expect(result.batches).toBe(2);
    expect(result.deletedRows).toBe(USAGE_STATS_RETENTION_BATCH_SIZE);
  });

  it('affected 缺失（驱动返回形态变化）按 0 处理，不死循环', async () => {
    queryRunner.query.mockResolvedValue({});

    const result = await service.purgeExpiredBuckets();

    expect(result).toEqual({ deletedRows: 0, batches: 1 });
  });

  it('整个清理（DELETE + VACUUM）在同一个维护 lane 回调内完成', async () => {
    queryRunner.query.mockResolvedValue({ affected: 5 });

    await service.purgeExpiredBuckets();

    // 结构性证据：服务只经 lane 拿连接（构造器不再注入运行时 DataSource），
    // 且一次 purge = 一次 lane.run（lane 保证回调结束时销毁维护池）
    expect(laneRun).toHaveBeenCalledTimes(1);
    expect(maintenanceDataSource.createQueryRunner).toHaveBeenCalledTimes(1);
    expect(maintenanceDataSource.query).toHaveBeenCalledTimes(1);
  });

  it('VACUUM 在 queryRunner 释放之后、经维护 DataSource 独立执行（不在同一事务里）', async () => {
    // 用 mockImplementation（而非 mockResolvedValue）保留事件记录
    queryRunner.query.mockImplementation(async () => {
      events.push('delete');
      return { affected: 5 };
    });

    await service.purgeExpiredBuckets();

    expect(events).toEqual(['delete', 'release', 'vacuum']);
    expect(maintenanceDataSource.query).toHaveBeenCalledWith(USAGE_STATS_RETENTION_VACUUM_SQL);
    // 不带参数 → node-postgres 走简单查询协议（参数化会被包进隐式事务/扩展协议）
    expect(maintenanceDataSource.query.mock.calls[0]).toHaveLength(1);
    expect(queryRunner.query.mock.calls.every(([sql]) => sql !== USAGE_STATS_RETENTION_VACUUM_SQL)).toBe(
      true,
    );
  });

  it('queryRunner 始终释放（异常路径不泄漏连接）', async () => {
    queryRunner.query.mockRejectedValue(new Error('deadlock detected'));

    await expect(service.purgeExpiredBuckets()).rejects.toThrow('deadlock');
    expect(queryRunner.release).toHaveBeenCalledTimes(1);
    // 删除失败 ⇒ 不执行 VACUUM（异常直接冒泡出 lane，由 cron 入口兜住）
    expect(maintenanceDataSource.query).not.toHaveBeenCalled();
  });

  it('cron 入口永不抛出：删除失败只记 error 日志，且不执行 VACUUM', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    queryRunner.query.mockRejectedValue(new Error('connection terminated'));

    await expect(service.sweepExpiredBuckets()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('retention sweep failed'),
      expect.anything(),
    );
    expect(maintenanceDataSource.query).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('cron 入口永不抛出：维护池建不起来（lane 拒绝）同样只记日志', async () => {
    // 新增失败面：维护 DataSource 初始化失败（维护档连不上 / 池参数错误）
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    laneRun.mockRejectedValue(new Error('timeout exceeded when trying to connect'));

    await expect(service.sweepExpiredBuckets()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('retention sweep failed'),
      expect.anything(),
    );
    error.mockRestore();
  });

  it('cron 入口成功路径记录总量日志', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    queryRunner.query.mockResolvedValue({ affected: 9 });

    await service.sweepExpiredBuckets();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('deletedRows=9'));
    log.mockRestore();
  });

  it('cron 入口永不抛出：VACUUM 失败同样只记日志', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    queryRunner.query.mockResolvedValue({ affected: 1 });
    maintenanceDataSource.query.mockRejectedValue(new Error('cannot vacuum in transaction'));

    await expect(service.sweepExpiredBuckets()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();

    error.mockRestore();
  });
});
