/**
 * DB 硬门自检 + 契约证据（P0-2 / M9 T3+T4）
 *
 * 与 `require-db.guard.ts` 的分工（为什么两者都保留）：
 *   - guard  = **机制**。Jest `globalSetup`，整轮 e2e 的任何 suite 之前跑一次，
 *              验证「库可达 + 迁移到 head」。
 *   - 本文件 = **契约的可执行证据**。它直接调用 guard 导出的真实函数，断言：
 *              取值严格解析（非法值必抛）、门开关行为、失败文案契约、
 *              迁移 diff 纯函数的四种形态，以及（B0504）**水位分支的接线证据**——
 *              在临时库里造一个真落后的库，断言 `runDbGate` 真的因此抛错、补齐后真的放行。
 *
 * 为什么必须 import 而不是各写一份：两份实现必然漂移，而「测试和被测量物是同一份
 * 代码」是这套门唯一站得住的前提。本文件不复制任何 guard 内部逻辑（造「落后」用的是
 * 真实迁移类 + TypeORM，不是手搓 migrations 表行，因此也没有第二份迁移清单）。
 *
 * 用法：
 *   pnpm --filter @agent-chamber/backend test:e2e            # 默认 gate on（需真实 PG + 迁移到 head）
 *   pnpm --filter @agent-chamber/backend test:e2e:no-db      # gate off（显式降级，无库也能跑）
 *   REQUIRE_DB=1 …                                        # 与省略等价，显式写明而已
 */
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { AppDataSource } from '../src/database/data-source';
import { MAINTENANCE_DB_NAME } from './db-config';
import {
  DB_CONFIG,
  DB_TARGET,
  MIGRATIONS_DIR,
  RUN_NONCE_ENV,
  dbAvailabilityStatePath,
  dbSuiteDecision,
  dbTargetOf,
  describeDb,
  diffMigrations,
  formatDbUnavailableError,
  formatGateLine,
  formatGateOffProbeLine,
  formatInvalidRequireDbError,
  formatMigrationGateError,
  formatMigrationsTableMissingError,
  parseRequireDb,
  probeDatabase,
  readAppliedMigrations,
  readDbAvailability,
  readMigrationFiles,
  runDbGate,
  writeDbAvailabilityState,
  type DbConfig,
  type DbProbe,
  type MigrationFile,
} from './require-db.guard';

/** 指向必定连不通的端口：用来构造「库不可达」而不依赖本机 PG 状态 */
const UNREACHABLE_CONFIG = { ...DB_CONFIG, host: '127.0.0.1', port: 1 };

/**
 * 临时改写 `REQUIRE_DB` 并保证还原。
 *
 * globalSetup 在**调用时**读 env（而不是 import 时），正是为了让这类断言能真实覆盖
 * 三种取值；如果哪天有人把它改回模块级常量，本文件的用例会立刻红——这是有意的。
 */
async function withRequireDb<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const original = process.env.REQUIRE_DB;
  if (value === undefined) delete process.env.REQUIRE_DB;
  else process.env.REQUIRE_DB = value;

  try {
    return await fn();
  } finally {
    if (original === undefined) delete process.env.REQUIRE_DB;
    else process.env.REQUIRE_DB = original;
  }
}

describe('DB 硬门：取值解析与开关语义', () => {
  it('省略 REQUIRE_DB → gate on（默认 fail-closed，不是历史 no-op）', () => {
    expect(parseRequireDb(undefined)).toBe(true);
  });

  it('REQUIRE_DB=1 → gate on；REQUIRE_DB=0 → gate off', () => {
    expect(parseRequireDb('1')).toBe(true);
    expect(parseRequireDb('0')).toBe(false);
  });

  it('非法取值一律抛错，文案列出合法取值（true/false/yes/空串都不猜）', () => {
    for (const bad of ['true', 'false', 'yes', 'no', 'on', 'off', '', ' 1', '01']) {
      expect(() => parseRequireDb(bad)).toThrow(/取值非法/);
    }

    const text = formatInvalidRequireDbError('true');
    expect(text).toContain('"true"');
    expect(text).toContain('REQUIRE_DB=1');
    expect(text).toContain('REQUIRE_DB=0');
  });

  it('gate 状态行开/关都能读出模式与原始取值', () => {
    expect(formatGateLine(true, undefined)).toBe('[require-db] gate=on (REQUIRE_DB=<unset>)');
    expect(formatGateLine(false, '0')).toBe('[require-db] gate=off (REQUIRE_DB="0")');
  });

  it('可达性失败文案说明 gate=on，并给出显式降级方式', () => {
    const text = formatDbUnavailableError(DB_TARGET, 'connect ECONNREFUSED 127.0.0.1:8744');

    expect(text).toContain(DB_TARGET);
    expect(text).toContain('ECONNREFUSED');
    expect(text).toContain('gate=on');
    expect(text).toContain('REQUIRE_DB=0');
  });
});

describe('DB 硬门：globalSetup 行为（真实函数，非复刻实现）', () => {
  it('默认（未设）+ 库不可达 → 抛错（默认 fail-closed）', async () => {
    await withRequireDb(undefined, async () => {
      await expect(runDbGate(UNREACHABLE_CONFIG)).rejects.toThrow(/gate=on 但 PostgreSQL 不可达/);
    });
  });

  it('REQUIRE_DB=1 + 库不可达 → 抛错', async () => {
    await withRequireDb('1', async () => {
      await expect(runDbGate(UNREACHABLE_CONFIG)).rejects.toThrow(/PostgreSQL 不可达/);
    });
  });

  it('REQUIRE_DB=0 + 库不可达 → 不抛（显式降级路径）', async () => {
    await withRequireDb('0', async () => {
      await expect(runDbGate(UNREACHABLE_CONFIG)).resolves.toBeUndefined();
    });
  });

  it('REQUIRE_DB=true + 库不可达 → 抛「取值非法」，而不是静默 no-op', async () => {
    await withRequireDb('true', async () => {
      await expect(runDbGate(UNREACHABLE_CONFIG)).rejects.toThrow(/取值非法/);
    });
  });
});

describe('DB 可用性自检（当前环境，不早退）', () => {
  let probe: DbProbe;

  beforeAll(async () => {
    probe = await probeDatabase();

    console.warn(
      probe.ok
        ? `[require-db] ${DB_TARGET} 可用 (PostgreSQL ${probe.serverVersion})`
        : `[require-db] ${DB_TARGET} 不可达${probe.code ? ` [${probe.code}]` : ''}: ${probe.error}`,
    );
  }, 15000);

  it('探测结果结构自洽：ok 必带版本号，失败必带原因', () => {
    // 这条不断言「库一定可用」（那是 globalSetup 的职责），只断言探针没有骗人：
    // 不允许出现 ok=true 却没有版本号、或 ok=false 却没有任何原因的实现。
    if (probe.ok) {
      expect(probe.serverVersion).toMatch(/^\d+/);
    } else {
      expect(probe.error.length).toBeGreaterThan(0);
    }
  });

  it('注入的坏配置会得到与默认目标同源的文案（target 随 config 走，不写死）', () => {
    // 期望值也从 config 派生：TEST_DB_DATABASE 被改指向临时库时，硬编码的库名会假红
    expect(dbTargetOf(UNREACHABLE_CONFIG)).toBe(
      `127.0.0.1:1/${DB_CONFIG.database} (user=${DB_CONFIG.username})`,
    );
  });
});

describe('探针落盘 + 收集期 skip 判定（M21：真 skipped 的唯一依据）', () => {
  /** 一个「本仓库任何一轮都不会写到」的目标：用它构造「状态文件不存在」 */
  const NEVER_WRITTEN = { ...DB_CONFIG, port: 6553 };

  it('状态文件路径按目标库分片：同目标稳定、异目标不同（多 worktree 互不覆盖）', () => {
    expect(dbAvailabilityStatePath(DB_CONFIG)).toBe(dbAvailabilityStatePath({ ...DB_CONFIG }));
    expect(dbAvailabilityStatePath(DB_CONFIG)).not.toBe(dbAvailabilityStatePath(NEVER_WRITTEN));
    expect(dbAvailabilityStatePath(DB_CONFIG)).toContain('agent-chamber-require-db-');
  });

  it('没有状态文件 → available=unknown（不是 false）', () => {
    // 关键区分：unknown 表示「机制没给出结论」，false 才是「探测到不可用」。
    // 前者必须按可用处理（失败即红），否则「门没跑起来」会被记成「环境没库」。
    expect(readDbAvailability(NEVER_WRITTEN)).toMatchObject({ available: 'unknown' });
  });

  it('写→读往返：可用 / 不可用 / 目标不符 三态各自成立', () => {
    const nonce = `self-check-${randomUUID()}`;
    const path = dbAvailabilityStatePath(NEVER_WRITTEN);
    const original = process.env[RUN_NONCE_ENV];
    process.env[RUN_NONCE_ENV] = nonce;

    try {
      expect(
        writeDbAvailabilityState(
          {
            nonce,
            target: dbTargetOf(NEVER_WRITTEN),
            probedAt: new Date().toISOString(),
            available: false,
            reason: 'connect ECONNREFUSED [ECONNREFUSED]',
          },
          NEVER_WRITTEN,
        ),
      ).toBe(path);
      expect(readDbAvailability(NEVER_WRITTEN)).toEqual({
        available: false,
        reason: 'connect ECONNREFUSED [ECONNREFUSED]',
      });

      writeDbAvailabilityState(
        {
          nonce,
          target: dbTargetOf(NEVER_WRITTEN),
          probedAt: new Date().toISOString(),
          available: true,
          serverVersion: '15.8',
        },
        NEVER_WRITTEN,
      );
      expect(readDbAvailability(NEVER_WRITTEN)).toEqual({
        available: true,
        serverVersion: '15.8',
      });

      // 代际号不符 = 上一轮遗留 ⇒ 不给结论（不能拿它 skip）
      process.env[RUN_NONCE_ENV] = `other-run-${randomUUID()}`;
      expect(readDbAvailability(NEVER_WRITTEN)).toMatchObject({ available: 'unknown' });
    } finally {
      rmSync(path, { force: true });
      if (original === undefined) delete process.env[RUN_NONCE_ENV];
      else process.env[RUN_NONCE_ENV] = original;
    }
  });

  it('REQUIRE_DB=0 → 不跑（理由明说 gate off），与库是否可用无关', async () => {
    await withRequireDb('0', async () => {
      expect(dbSuiteDecision()).toEqual({
        run: false,
        reason: 'REQUIRE_DB=0（gate off ⇒ 本轮不含 DB 证据）',
      });
    });
  });

  it('REQUIRE_DB=1 + 状态文件不存在 → 跑（宁可红，不静默 skip）', async () => {
    await withRequireDb('1', async () => {
      expect(dbSuiteDecision(NEVER_WRITTEN)).toEqual({ run: true });
    });
  });
});

// ─── gate=off 日志行：文案必须与真实行为一致（B0604 / 卡 e89227da）────────────────
//
// 旧文案在不可达分支断言「DB 套件将报 skipped」，而隔离库套件并不经过本门。实测复现
// （worktree 内，原始文案 + REQUIRE_DB=0 + 44664 族 env 齐全但无容器）：
//
//   [require-db] gate=off probe: unreachable 127.0.0.1:44664/chamber_transfer_dev
//                (user=chamber) [ECONNREFUSED] —— DB 套件将报 skipped
//   Tests: 21 failed, 7 passed, 28 total   ← 同一轮该套件真跑、真红，exit 1
//
// 因此这里断言两件事：① 纯函数不再承诺任何套件的结论，而是按契约分述（门控断言 vs
// 自建库/隔离库）；② 门**真实打出来的那一行**逐字等于纯函数输出——只改字符串不验
// 「运行时用的是新文案」等于没改。

describe('gate=off 日志行：只说门做了什么，不预告套件结论（B0604）', () => {
  /** 失败形态：端口 1 上真实会得到的错误码 */
  const unreachableProbe: DbProbe = {
    ok: false,
    error: 'connect ECONNREFUSED 127.0.0.1:1',
    code: 'ECONNREFUSED',
  };
  /** 成功形态：只用于「两支共用同一收尾」的对照 */
  const reachableProbe: DbProbe = { ok: true, serverVersion: '15.8' };

  it('不可达：前缀保留（可 grep），且不再断言「DB 套件将报 skipped」', () => {
    const line = formatGateOffProbeLine(dbTargetOf(UNREACHABLE_CONFIG), unreachableProbe);

    expect(line).toContain(
      `[require-db] gate=off probe: unreachable ${dbTargetOf(UNREACHABLE_CONFIG)} [ECONNREFUSED]`,
    );
    // 旧的假承诺：真实运行与它相反（上面复现的数字就是证据），不许回来
    expect(line).not.toContain('将报 skipped');
    expect(line).not.toMatch(/DB 套件[^；]*skipped/);
  });

  it('改按契约分述：门只降级 describeDb 判定的断言，别的套件由自身 env 契约决定', () => {
    const line = formatGateOffProbeLine(dbTargetOf(UNREACHABLE_CONFIG), unreachableProbe);

    // ① 点明降级范围是本门控的那一类（不是「全部 DB 断言」）
    expect(line).toContain('REQUIRE_DB=0');
    expect(line).toContain('describeDb');
    // ② 点名还有另一类套件，其执行与否归它自己的 env 契约
    expect(line).toContain('自建库/隔离库');
    expect(line).toContain('env 契约');
    // ③ 把排查时真正需要知道的事实写明：gate off 拦不住它们，连不上就红
    expect(line).toContain('gate=off 也真跑');
    expect(line).toContain('连不上会红');
  });

  it('可达 / 不可达两支共用同一收尾（防「改了一支、另一支留着旧承诺」）', () => {
    const reachable = formatGateOffProbeLine(dbTargetOf(DB_CONFIG), reachableProbe);
    const unreachable = formatGateOffProbeLine(dbTargetOf(DB_CONFIG), unreachableProbe);

    expect(reachable).toContain('gate=off probe: reachable');
    expect(unreachable).toContain('gate=off probe: unreachable');
    // 收尾（`——` 之后）逐字相同 ⇒ scope 说明只有一份
    expect(reachable.slice(reachable.indexOf('——'))).toBe(
      unreachable.slice(unreachable.indexOf('——')),
    );
    for (const line of [reachable, unreachable]) {
      expect(line).not.toContain('将报 skipped');
      expect(line).not.toContain('跳过全部 DB 断言');
    }
  });

  it('真实运行：runDbGate 打出来的就是这条，且逐字等于纯函数输出', async () => {
    // 期望值取自一次独立探测：两次都打端口 1，错误码必然同形（ECONNREFUSED），
    // 于是「日志里的行」与「纯函数拼出的行」的比对是逐字的，而不是「包含某几个词」。
    const probe = await probeDatabase(UNREACHABLE_CONFIG);
    expect(probe.ok).toBe(false);

    const logs = captureGateLogs();
    try {
      await withRequireDb('0', async () => {
        await expect(runDbGate(UNREACHABLE_CONFIG)).resolves.toBeUndefined();
      });
    } finally {
      logs.restore();
    }

    const gateOffLines = logs.lines.filter((line) => line.includes('gate=off probe:'));
    expect(gateOffLines).toHaveLength(1);
    expect(gateOffLines[0]).toBe(formatGateOffProbeLine(dbTargetOf(UNREACHABLE_CONFIG), probe));
    expect(gateOffLines[0]).not.toContain('将报 skipped');
  });
});

describe('迁移水位：diff 纯函数（无条件执行，不依赖库）', () => {
  const file = (timestamp: number, name: string): MigrationFile => ({
    timestamp,
    name,
    file: `${timestamp}-${name}.ts`,
  });

  it('缺失：文件有、库没应用', () => {
    const diff = diffMigrations([file(1, 'A'), file(2, 'B')], [{ timestamp: 1, name: 'A1' }]);

    expect(diff.missing.map((one) => one.timestamp)).toEqual([2]);
    expect(diff.extra).toEqual([]);
  });

  it('多余：库有、仓库已无此文件', () => {
    const diff = diffMigrations(
      [file(1, 'A')],
      [
        { timestamp: 1, name: 'A1' },
        { timestamp: 9, name: 'Gone9' },
      ],
    );

    expect(diff.missing).toEqual([]);
    expect(diff.extra.map((row) => row.timestamp)).toEqual([9]);
  });

  it('空集合：仓库空 + 库空 → 双空', () => {
    expect(diffMigrations([], [])).toEqual({ missing: [], extra: [] });
  });

  it('完全一致：双空', () => {
    const files = [file(1, 'A'), file(2, 'B')];
    const applied = [
      { timestamp: 1, name: 'A1' },
      { timestamp: 2, name: 'B2' },
    ];

    expect(diffMigrations(files, applied)).toEqual({ missing: [], extra: [] });
  });

  it('**按 timestamp 比对而非 name**：库里的「类名+时间戳」不算缺失', () => {
    // 真实形状：文件 1790200000000-AddExperiencePhase2 已应用，
    // 但 migrations.name 存的是 AddExperiencePhase2_1790200000000。
    // 若按 name 比对，这里会被误判成「文件未应用」——实测本机 67 行几乎全部如此。
    const diff = diffMigrations(
      [file(1790200000000, 'AddExperiencePhase2')],
      [{ timestamp: 1790200000000, name: 'AddExperiencePhase2_1790200000000' }],
    );

    expect(diff.missing).toEqual([]);
    expect(diff.extra).toEqual([]);
  });
});

describe('迁移水位：文案契约（纯函数，无条件执行）', () => {
  const file = (timestamp: number, name: string): MigrationFile => ({
    timestamp,
    name,
    file: `${timestamp}-${name}.ts`,
  });

  it('无差异 → null（放行，不制造噪音）', () => {
    expect(formatMigrationGateError(DB_TARGET, { missing: [], extra: [] })).toBeNull();
  });

  it('缺失 → 列出 timestamp-Name 清单 + 可执行的迁移命令 + DB_*/TEST_DB_* 差异提醒', () => {
    const text = formatMigrationGateError(DB_TARGET, {
      missing: [file(1792600000000, 'AddDocSpaceTransfers')],
      extra: [],
    }) as string;

    expect(text).toContain('1792600000000-AddDocSpaceTransfers');
    expect(text).toContain('migration:run');
    expect(text).toContain('DB_*');
    expect(text).toContain('TEST_DB_*');
  });

  it('多余 → 措辞是「schema 漂移 / 人工核对」，且不给 migration:run 这种机械动作', () => {
    const text = formatMigrationGateError(DB_TARGET, {
      missing: [],
      extra: [{ timestamp: 1789000000000, name: 'RemovedMigration1789000000000' }],
    }) as string;

    expect(text).toContain('1789000000000-RemovedMigration1789000000000');
    expect(text).toContain('schema 漂移');
    expect(text).toContain('人工核对');
    // 关键：多余场景不能给「跑迁移」这种会误导人的动作
    expect(text).not.toContain('migration:run');
    expect(text).not.toContain('未应用');
  });

  it('两种问题同时存在 → 分节表达，缺失与多余不混为一谈', () => {
    const text = formatMigrationGateError(DB_TARGET, {
      missing: [file(1792700000000, 'AddMemoryReformationExecutions')],
      extra: [{ timestamp: 1789000000000, name: 'RemovedMigration1789000000000' }],
    }) as string;

    expect(text).toContain('未应用');
    expect(text).toContain('已不存在');
    expect(text).toContain('migration:run');
    expect(text).toContain('人工核对');
  });

  it('migrations 表不存在 → 「库未迁移」，与水位不符分开', () => {
    const text = formatMigrationsTableMissingError(DB_TARGET);

    expect(text).toContain('库未迁移');
    expect(text).toContain('migrations');
    expect(text).toContain('migration:run');
  });
});

describe('迁移水位：仓库文件解析（读真实目录 + 命名漂移护栏）', () => {
  it('真实迁移目录：全部符合 ^(\\d+)-(.+)\\.ts$，timestamp 升序，无重复', () => {
    const files = readMigrationFiles();

    expect(files.length).toBeGreaterThan(0);
    for (const one of files) {
      expect(Number.isInteger(one.timestamp)).toBe(true);
      expect(one.timestamp).toBeGreaterThan(0);
      expect(one.name.length).toBeGreaterThan(0);
    }
    const timestamps = files.map((one) => one.timestamp);
    expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);
    expect(new Set(timestamps).size).toBe(timestamps.length);
  });

  it('命名漂移会抛错，而不是被静默跳过（少算一个迁移=水位永远对得上）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'require-db-naming-'));
    try {
      writeFileSync(join(dir, '1-Ok.ts'), '');
      writeFileSync(join(dir, '2-Bad-Name-Without-Ts-Prefix.ts'), '');
      writeFileSync(join(dir, 'no-timestamp.ts'), '');

      expect(() => readMigrationFiles(dir)).toThrow(/不符合/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── 接线证据（B0504）：真实落后的库会让门真的抛，补齐后真的放行 ──────────────────
//
// 上面所有水位用例都是**纯函数**证据：给 `diffMigrations` 什么它算什么，给
// `formatMigrationGateError` 什么它拼什么。它们全绿只证明「算得对、文案对」，
// 不证明 `runDbGate` 真把这两步接上了、真会因为库落后而在 suites 之前终止整轮。
// 纯函数全绿 ≠ 门接线正确——这个残留缺口是审计（卡片 6b334e16）留下的。
//
// 因此下面用**真实 PG + 真实迁移类**造「落后」，不使用任何 mock：
//   临时库 → 只跑前 `files.length - 4` 条迁移 → 门必抛，且清单精确等于剩下的 4 条
//   → 补齐剩下 4 条 → 同一个门必放行。
// 两次调用针对**同一个库**，「先抛后放行」直接证伪「门永远抛」。

/**
 * 临时库名（`require_db_<tag>_<pid>_<base36 时间戳>`）。
 *
 * 为什么带 pid + 时间戳：临时库是 PG 实例上的全局资源，并行 worker 与上轮残留库都可能
 * 撞名（`CREATE DATABASE` 撞名直接报错，不会静默复用）。
 */
function tempDbName(tag: string): string {
  return `require_db_${tag}_${process.pid}_${Date.now().toString(36)}`;
}

/**
 * 克隆 `AppDataSource.options`（**唯一** schema 事实源），连接项改指 TEST_DB_*。
 *
 * 为什么不在这里另抄 entities/migrations glob：抄一份就是第二个会漂移的源。
 * 覆盖仅限连接项 + 四个安全开关——`synchronize: true` 会让 `initialize()` 直接改库，
 * 是这里最不能出的事故。
 */
function cloneAppOptions(overrides: Partial<DataSourceOptions>): DataSourceOptions {
  return {
    ...(AppDataSource.options as DataSourceOptions),
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    username: DB_CONFIG.username,
    password: DB_CONFIG.password,
    database: DB_CONFIG.database,
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    logging: false,
    ...overrides,
  } as DataSourceOptions;
}

/** 临时库句柄（`created` 决定 afterAll 要不要 DROP） */
interface TempDbHandle {
  admin: DataSource;
  created: boolean;
}

/**
 * 建临时库：维护连接连 {@link MAINTENANCE_DB_NAME}，只做 `CREATE DATABASE`。
 *
 * 建库失败**不降级跳过**：PG 可达却建不出库 = 角色缺 CREATEDB，静默跳过等于这道门禁
 * 悄悄消失（与 `migration-drift.e2e-spec.ts` 同口径）。连不上则直接让错误暴露——本支
 * 只在 gate on 且库可用时运行（外层 `describeDb` 已在收集期判定）。
 */
async function createTempDb(name: string): Promise<TempDbHandle> {
  const admin = new DataSource(
    cloneAppOptions({
      name: `require-db-${name}-admin`,
      database: MAINTENANCE_DB_NAME,
      entities: [],
      migrations: [],
    }),
  );
  await admin.initialize();

  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (err) {
    await admin.destroy();
    throw new Error(
      `[require-db 接线证据] 无法创建临时库 "${name}"：${(err as Error).message}\n` +
        '本用例要求连接角色具备 CREATEDB 权限（本地 docker-compose 的 chamber 角色满足）；' +
        '换环境请用 TEST_DB_USERNAME/TEST_DB_PASSWORD 指向有该权限的角色。',
    );
  }

  return { admin, created: true };
}

/**
 * 删临时库 + 清掉本目标库的探针状态文件。
 *
 * `WITH (FORCE)`（PG 13+）兜底踢掉残留连接；`try/finally` 保证「测试红了也要 drop」，
 * 否则每红一次就漏一个库。
 */
async function dropTempDb(name: string, handle: TempDbHandle | undefined): Promise<void> {
  try {
    if (handle?.created && handle.admin.isInitialized) {
      await handle.admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  } finally {
    if (handle?.admin.isInitialized) await handle.admin.destroy();
    rmSync(dbAvailabilityStatePath({ ...DB_CONFIG, database: name }), { force: true });
  }
}

/** 在指定库上执行一条裸 SQL（造「migrations 表形状不对」这类异常用；不碰实体与迁移） */
async function execOn(database: string, sqlText: string): Promise<void> {
  const ds = new DataSource(
    cloneAppOptions({ name: `require-db-${database}-sql`, database, entities: [], migrations: [] }),
  );
  await ds.initialize();
  try {
    await ds.query(sqlText);
  } finally {
    await ds.destroy();
  }
}

/**
 * 在临时库上跑迁移。
 *
 * @param files 只跑这几条（精确文件路径 ⇒ 真只执行这几条）；省略则用
 *              `data-source.ts` 的原样 glob——即 `typeorm migration:run` 走的那条路
 * @returns 本次实际执行的迁移类名
 */
async function runMigrationsOn(database: string, files?: MigrationFile[]): Promise<string[]> {
  const ds = new DataSource(
    cloneAppOptions({
      name: `require-db-migrate-${database}`,
      database,
      entities: [],
      migrations: files
        ? files.map((one) => join(MIGRATIONS_DIR, one.file))
        : AppDataSource.options.migrations,
    }),
  );
  await ds.initialize();
  try {
    const executed = await ds.runMigrations();
    return executed.map((one) => one.name);
  } finally {
    await ds.destroy();
  }
}

/**
 * 捕获 `console.log`（门的「不静默」证据就在这些行里）。
 *
 * `restore()` 会把捕获到的行原样回放到真实 stdout：否则 CI 日志里看不到门到底说了什么，
 * 失败时只能靠猜。
 */
function captureGateLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((one) => String(one)).join(' '));
  });
  return {
    lines,
    restore: () => {
      spy.mockRestore();
      for (const line of lines) console.log(line);
    },
  };
}

/** 跑一次门并取回它抛出的文案；没抛则返回空串（用例先断言「必须非空」来暴露） */
async function gateErrorText(config: DbConfig, requireDb = '1'): Promise<string> {
  const error = await withRequireDb(requireDb, async () =>
    runDbGate(config).then(
      () => null,
      (err: unknown) => err as Error,
    ),
  );
  return error instanceof Error ? error.message : '';
}

describeDb('迁移水位接线：真落后必抛、补齐后必放行（临时库，真 PG）', () => {
  /** 与审计实测同形的「落后 4 个」——报告与日志能一眼对上卡片描述 */
  const MISSING_COUNT = 4;
  const files = readMigrationFiles();
  /** 只应用到「落后 4 个」的前缀 */
  const appliedPrefix = files.slice(0, files.length - MISSING_COUNT);
  /** 应当被门点名的 4 条（文件形状 `timestamp-Name`，不是 TypeORM 的类名） */
  const expectedMissing = files.slice(files.length - MISSING_COUNT);

  // 收集期就定名：cfg 因此不需要等 beforeAll 才有值（afterAll 也能清探针文件）
  const name = tempDbName('wm');
  const cfg: DbConfig = { ...DB_CONFIG, database: name };
  let handle: TempDbHandle | undefined;

  // 全链迁移远超 jest 默认 5s（与 migration-drift 同口径）
  jest.setTimeout(300_000);

  beforeAll(async () => {
    handle = await createTempDb(name);
    await runMigrationsOn(name, appliedPrefix);
  }, 180_000);

  afterAll(async () => {
    await dropTempDb(name, handle);
  });

  it('库只应用到 files.length-4 → runDbGate 抛错，缺失清单精确、无 extra 段', async () => {
    // 前提自证：临时库真的只应用了前缀（直接用门的读表函数读，不靠「门抛了」反推）
    const applied = await readAppliedMigrations(cfg);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return; // 仅供 TS 收窄；上一行断言已失败
    expect(applied.rows.map((row) => row.timestamp)).toEqual(
      appliedPrefix.map((one) => one.timestamp),
    );
    expect(applied.rows.length).toBe(files.length - MISSING_COUNT);

    const logs = captureGateLogs();
    const error = await runDbGate(cfg).then(
      () => null,
      (err: unknown) => err as Error,
    );
    logs.restore();

    expect(error).toBeInstanceOf(Error);
    const text = error?.message ?? '';

    // ① 抛的是**水位**分支，而不是可达性/取值/读表失败
    expect(text).toContain('迁移水位不符');
    expect(text).toContain(dbTargetOf(cfg));

    // ② 清单精确：4 条缺失全部以 `timestamp-Name` 出现，且已应用的前缀一条都不得误报
    expect(text).toContain(`仓库有 ${MISSING_COUNT} 个迁移**未应用**`);
    for (const one of expectedMissing) {
      expect(text).toContain(`${one.timestamp}-${one.name}`);
    }
    for (const one of appliedPrefix) {
      expect(text).not.toContain(`${one.timestamp}-${one.name}`);
    }

    // ③ 没有 extra 段：只缺 4 条时不该冒出「schema 漂移 / 人工核对」
    expect(text).not.toContain('已不存在');
    expect(text).not.toContain('人工核对');

    // ④ 处置行可执行，并提醒 DB_*（migration:run）与 TEST_DB_*（本门）要指同一个库
    expect(text).toContain('migration:run');
    expect(text).toContain('TEST_DB_*');

    // ⑤ 不静默：抛之前打出 gate=on 与可达行；抛在 suites 之前，不该有 at-head 行
    expect(logs.lines.some((line) => line.includes('gate=on'))).toBe(true);
    expect(logs.lines.some((line) => line.includes(`reachable: ${dbTargetOf(cfg)}`))).toBe(true);
    expect(logs.lines.some((line) => line.includes('migrations at head'))).toBe(false);
  }, 120_000);

  it('补齐剩余迁移 → 同一个门放行，并打出 at head 行（证明不是「永远抛」）', async () => {
    const executed = await runMigrationsOn(name);
    expect(executed.length).toBe(MISSING_COUNT);

    // 前提自证：库现在是满水位（不靠「门不抛」来推断水位）
    const applied = await readAppliedMigrations(cfg);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.rows.length).toBe(files.length);

    const logs = captureGateLogs();
    const error = await runDbGate(cfg).then(
      () => null,
      (err: unknown) => err as Error,
    );
    logs.restore();

    expect(error).toBeNull();
    // 「不抛」必须伴随这一行：否则「门放行」与「门没查水位」在日志里无法区分
    expect(logs.lines).toContain(
      `[require-db] migrations at head: ${files.length}/${files.length} applied`,
    );
  }, 120_000);
});

describeDb('门的非静默分支：gate=off / 表缺失 / 查询失败三条各自可区分（临时库，真 PG）', () => {
  const missingName = tempDbName('nomoattr');
  const brokenName = tempDbName('brokentbl');
  /** 建库但不迁移 ⇒ `migrations` 表不存在（42P01） */
  const missingCfg: DbConfig = { ...DB_CONFIG, database: missingName };
  /** 表存在但缺 `timestamp` 列 ⇒ 真 SQL 路径的查询失败（42703），不是 42P01 */
  const brokenCfg: DbConfig = { ...DB_CONFIG, database: brokenName };

  let missingHandle: TempDbHandle | undefined;
  let brokenHandle: TempDbHandle | undefined;
  /** gate=off 在「未迁移的库」上的日志行 */
  let offLines: string[] = [];
  /** gate=off 是否抛错（应为 undefined） */
  let offError: Error | null | undefined;
  /** 表缺失分支的文案 */
  let missingText = '';
  /** 查询失败分支的文案 */
  let failedText = '';

  jest.setTimeout(120_000);

  beforeAll(async () => {
    missingHandle = await createTempDb(missingName);
    brokenHandle = await createTempDb(brokenName);
    // 权限造不出这个失败：建库角色即 owner，owner 的权限无法被自身 REVOKE 掉，
    // 只能靠形状异常触发——列不存在正是「能连上但读不了迁移表」的真实形态之一。
    await execOn(brokenName, 'CREATE TABLE migrations (id serial PRIMARY KEY)');

    // gate=off：同一个「未迁移」的库，门 on 时会抛，门 off 时必须只探测、不抛
    const logs = captureGateLogs();
    try {
      offError = await withRequireDb('0', async () =>
        runDbGate(missingCfg).then(
          () => null,
          (err: unknown) => err as Error,
        ),
      );
      offLines = [...logs.lines];
    } finally {
      logs.restore();
    }

    missingText = await gateErrorText(missingCfg);
    failedText = await gateErrorText(brokenCfg);
  }, 180_000);

  afterAll(async () => {
    await dropTempDb(missingName, missingHandle);
    await dropTempDb(brokenName, brokenHandle);
  });

  it('gate=off + 未迁移的库 → 不抛，且日志走出 gate=off 专有线（与 gate=on 不同）', () => {
    expect(offError).toBeNull();
    // 模式行带原始取值：开/关在日志里必须能分辨，否则「门关着」是静默事件
    expect(offLines).toContain('[require-db] gate=off (REQUIRE_DB="0")');
    expect(
      offLines.some((line) => line.includes(`gate=off probe: reachable ${dbTargetOf(missingCfg)}`)),
    ).toBe(true);
    // gate=off 真的没查水位：既没有 at-head 行，也没有水位文案
    expect(offLines.some((line) => line.includes('migrations at head'))).toBe(false);
    expect(offLines.join('\n')).not.toContain('迁移水位不符');
  });

  it('gate=on + migrations 表不存在 → 「库未迁移」专有文案，不是查询失败', () => {
    expect(missingText.length).toBeGreaterThan(0);
    expect(missingText).toContain('库未迁移');
    expect(missingText).toContain('`migrations` 表不存在');
    expect(missingText).toContain('migration:run');
    // 与另两支互斥
    expect(missingText).not.toContain('无法读取');
    expect(missingText).not.toContain('迁移水位不符');
  });

  it('gate=on + migrations 表形状不对 → 「无法读取」专有文案，且透传原始原因', () => {
    expect(failedText.length).toBeGreaterThan(0);
    expect(failedText).toContain('无法读取 `migrations` 表');
    // 原始原因必须透传（列名即证据），否则只剩一句笼统的「查询失败」
    expect(failedText).toContain('timestamp');
    // 与另两支互斥
    expect(failedText).not.toContain('库未迁移');
    expect(failedText).not.toContain('迁移水位不符');
  });

  it('三条分支的文案两两不同（可区分，不是同一句话的变体）', () => {
    expect(missingText).not.toBe(failedText);
    expect(missingText.length).toBeGreaterThan(0);
    expect(failedText.length).toBeGreaterThan(0);
    // gate=off 没有错误文案：它不抛，只能靠日志行区分（上面第 1 条已断言专有线）
    expect(offError).toBeNull();
  });
});
