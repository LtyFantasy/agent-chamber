/**
 * e2e DB 硬门 —— Jest `globalSetup`
 *
 * **默认 fail-closed**（M9 T3 起）：整轮 e2e 在跑任何 suite 之前，先验这台机器上的库
 * 是否真的能支撑这些断言——
 *   1) 可达性：连得上、目标库存在（T2）；
 *   2) 迁移水位：仓库里的迁移文件是否都已应用到该库（T4）。
 *
 * 为什么默认开启而不是 opt-in：`scripts/rebuild.sh:139`、`scripts/report-metrics.mjs:68`、
 * `apps/backend/package.json` 的 `test:e2e` 三处都是**裸跑**，没有任何一处会去设
 * `REQUIRE_DB=1`。opt-in 的硬门在真实链路上永远不会被打开——那正是「测试全绿但
 * 零 DB 断言」的成因（M17 DEV-01）。
 *
 * 取值语义（严格，不猜 truthy）：
 *   REQUIRE_DB 省略 / =1  → gate on（默认）
 *   REQUIRE_DB=0          → gate off（显式降级：DB 断言整轮 skipped，结果不具备 DB 证据力）
 *   其他任何取值           → 抛错。`true` / `false` / `yes` / 空串一律拒绝：
 *                           静默 no-op 本身就是本 mission 要消灭的东西，
 *                           而 truthy 猜测会让「关掉硬门」变成一件不需要写清楚的事。
 *
 * **探针结果落盘（M21）**：本门除了「拦」，还要「告诉 spec 能不能跑」。Jest 的
 * `describe.skip` 只能在**收集期**（模块加载）决定，而收集发生在 `beforeAll` 之前，
 * 所以由本门（主进程、最早执行）把一次探测结果写进 `os.tmpdir()` 下的状态文件，
 * 需要真 skip 的套件用 {@link describeDb} 在模块加载期同步读取。
 * 因此 **gate off 也要探测**（只探测、不 throw）——代价是最长 3s 的连接尝试，
 * 换来 `test:e2e:no-db` 里经 {@link describeDb} 判定的 DB 套件报 skipped 而不是红
 * （假绿不能换个方向重演）。**本门的裁决范围仅此**：自建库/隔离库套件
 * （`docspace-transfer-persistence.e2e-spec.ts`）按自身 env 契约决定是否执行，env 给过
 * 任何键时即便 `REQUIRE_DB=0` 也真跑。B0604 之前这里的话说过了头（见
 * {@link formatGateOffProbeLine}：日志曾承诺「DB 套件将报 skipped」，而真实运行是红的）。
 *
 * 为什么是 globalSetup 而不是 setupFilesAfterEnv：globalSetup 在**主进程**里、
 * 所有 worker 与 suite 之前跑一次，失败即整轮终止；setupFilesAfterEnv 每个 suite
 * 都会跑，失败只让该 suite 红，起不到「整轮前置」的作用。
 *
 * 边界：不 import 任何 src/ 业务代码，不做业务断言；只回答「库在不在、迁到 head 没有」。
 */
import { createHash, randomUUID } from 'crypto';
import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { DataSource } from 'typeorm';

/**
 * 连接参数的正本在 `test/db-config.ts`（B0302 起）：本文件只**重导出**，不重复定义。
 *
 * 为什么是重导出而不是在此保留一份：guard 是 globalSetup（进程级前置门），配置是数据；
 * 让套件为了拿常量去 import globalSetup 会把门的职责扩散成配置出口。正本单独成文件后
 * 检查脚本（`scripts/check-test-db-single-source.mjs`）能指认唯一白名单，见 `db-config.ts` 文件头。
 * 重导出保证既有 `import { DB_CONFIG } from './require-db.guard'` 与 `dbTargetOf` 的
 * 注入口（自检套件用）零改动。
 */
import { DB_CONFIG, dbTargetOf, DB_TARGET, type DbConfig } from './db-config';

export { DB_CONFIG, dbTargetOf, DB_TARGET };
export type { DbConfig };

// ─── 单轮探针结果落盘：让 spec 在**收集期**决定真 skip（M21）────────────────────

/**
 * 本轮运行的**代际号**（env 键）。
 *
 * 为什么需要它：状态文件按「目标库」命名（同机多 worktree / 多端口各一份），于是上一轮
 * 遗留的文件与新一轮同名。若不做代际判断，一份「上一轮不可达」的残留就能让本轮
 * **静默 skip**——那正是本 mission 要消灭的假绿。globalSetup 在**主进程**写这个 env，
 * worker 由主进程 fork 时继承 `process.env`，故 spec 侧应能读到本轮的值。
 * 读不到时按 {@link readDbAvailability} 的注释处置（不拿它当 skip 的依据）。
 */
export const RUN_NONCE_ENV = 'REQUIRE_DB_RUN_NONCE';

/** 落盘内容：只回答「本轮门探测时这个目标可不可用」，不含任何业务断言 */
export interface DbAvailabilityState {
  /** 本轮代际号（见 {@link RUN_NONCE_ENV}）——spec 侧用它判定文件是否属于本轮 */
  nonce: string;
  /** 探测目标文案（`host:port/db (user=…)`）——防止换了目标却读到旧文件 */
  target: string;
  /** 探测时刻（ISO 8601；仅作证据，不参与判定） */
  probedAt: string;
  available: boolean;
  /** available=false 时的原始错误（含 errno code） */
  reason?: string;
  /** available=true 时的 `server_version` */
  serverVersion?: string;
}

/**
 * 状态文件路径：`os.tmpdir()/agent-chamber-require-db-<target 的 sha256 前 12 位>.json`。
 *
 * 为什么不带时间戳/进程号：spec 侧必须能算出同一个路径。按**目标库**分片已足够让
 * 「同机两个 worktree 各连 8744 / 8745」互不覆盖，同目标并发的两份跑结果本来就等价。
 */
export function dbAvailabilityStatePath(config: DbConfig = DB_CONFIG): string {
  const key = createHash('sha256').update(dbTargetOf(config)).digest('hex').slice(0, 12);
  return join(tmpdir(), `agent-chamber-require-db-${key}.json`);
}

/**
 * 写本轮探针结果（globalSetup 侧调用）。
 *
 * 写失败**不抛**：状态文件是一条附加通道，写不进去的后果是 spec 侧「无法确认」→
 * 按可用处理（连不上就红），不会退化成假绿。
 *
 * @returns 写入的路径；失败时 null
 */
export function writeDbAvailabilityState(
  state: DbAvailabilityState,
  config: DbConfig = DB_CONFIG,
): string | null {
  const path = dbAvailabilityStatePath(config);
  try {
    writeFileSync(path, JSON.stringify(state));
    return path;
  } catch (err) {
    console.warn(
      `[require-db] 无法写入可用性状态文件 ${path}: ${(err as Error).message}` +
        '（本机 DB 套件将按「无法确认」处理：连不上就红，不静默 skip）',
    );
    return null;
  }
}

/** spec 侧读到的可用性：三态——可用 / 不可用 / 无法确认（不可用与无法确认**不合并**） */
export type DbAvailability =
  | { available: true; serverVersion?: string }
  | { available: false; reason: string }
  | { available: 'unknown'; reason: string };

/**
 * 读本轮探针结果（spec 侧在**模块加载期**同步调用）。
 *
 * 三态而不是布尔：`available:'unknown'`（文件缺失 / 坏 JSON / 代际号不符 / 目标不符）
 * 与 `available:false`（真的探测失败）处置不同——前者**不允许**变成 skip（那会把
 * 「机制没跑起来」记成「环境没库」），必须按可用处理，让失败暴露出来。
 *
 * 代际号读不到（`RUN_NONCE_ENV` 未继承到 worker）时：只在打一行 warn 后信任「目标匹配」，
 * 不因为拿不到代际号就整轮判红——那是 harness 细节，不是被测环境的事实。
 */
export function readDbAvailability(config: DbConfig = DB_CONFIG): DbAvailability {
  const path = dbAvailabilityStatePath(config);

  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return { available: 'unknown', reason: `状态文件不存在: ${path}` };
  }

  let state: Partial<DbAvailabilityState>;
  try {
    state = JSON.parse(raw) as Partial<DbAvailabilityState>;
  } catch {
    return { available: 'unknown', reason: `状态文件不是合法 JSON: ${path}` };
  }

  const target = dbTargetOf(config);
  if (state.target !== target) {
    return {
      available: 'unknown',
      reason: `状态文件目标不符（文件=${String(state.target)}，本轮=${target}）`,
    };
  }

  const expectedNonce = process.env[RUN_NONCE_ENV];
  if (expectedNonce && state.nonce !== expectedNonce) {
    return {
      available: 'unknown',
      reason: `状态文件不是本轮写入的（代际号 ${String(state.nonce)} ≠ ${expectedNonce}）`,
    };
  }
  if (!expectedNonce) {
    console.warn(
      `[require-db] 未读到本轮代际号（${RUN_NONCE_ENV} 未继承到 worker）—— 仅按目标匹配信任 ${path}`,
    );
  }

  if (state.available === true) return { available: true, serverVersion: state.serverVersion };
  return { available: false, reason: state.reason ?? '探测失败（未记录原因）' };
}

/** 本套件 DB 断言该不该跑（收集期一次性决定） */
export type DbSuiteDecision = { run: true } | { run: false; reason: string };

/**
 * 判断本套件的 DB 断言是否该跑。
 *
 * 判定序（先门、后环境）：
 *   1) `REQUIRE_DB=0` → **不跑**：gate off 就是「本轮不含 DB 证据」的显式声明，
 *      即使库恰好起着也 skip（与 `docspace-tree.e2e-spec.ts` 的既有口径一致，
 *      也让 `test:e2e:no-db` 的结果与库状态无关、可预期）。要 DB 证据就别关这个门。
 *   2) 探针判定不可用 → 不跑（真 skip，理由带原始错误）。
 *   3) 探针结果无法确认 → **跑**：宁可红，也不把「机制没跑起来」记成「环境没库」。
 *
 * 非法 REQUIRE_DB 取值不在这里抛：那是 globalSetup 的职责（且它在收集之前就终止整轮），
 * 走到这里若仍是非法值，说明门没装配，按可用处理（失败即红）。
 */
export function dbSuiteDecision(config: DbConfig = DB_CONFIG): DbSuiteDecision {
  let enabled: boolean;
  try {
    enabled = parseRequireDb(process.env.REQUIRE_DB);
  } catch {
    console.warn('[require-db] REQUIRE_DB 取值非法但整轮仍在跑：按可用处理（DB 断言失败即红）');
    return { run: true };
  }

  if (!enabled) return { run: false, reason: 'REQUIRE_DB=0（gate off ⇒ 本轮不含 DB 证据）' };

  const state = readDbAvailability(config);
  if (state.available === true) return { run: true };
  if (state.available === false) return { run: false, reason: `库不可达：${state.reason}` };

  console.warn(
    `[require-db] 无法确认 ${dbTargetOf(config)} 可用性（${state.reason}）—— ` +
      'DB 断言按可用处理：连不上会红，不静默 skip',
  );
  return { run: true };
}

/**
 * `describe` 的 DB 感知包装：库不可用 / gate off 时把**整支套件**标记为 skipped。
 *
 * 为什么必须是这个形状（而不是在 `beforeAll` 里 catch 后 early return）：
 *   - `it.skip` 只能在**收集期**决定，而 `beforeAll` 的探测发生在收集**之后**；
 *   - `beforeAll` catch 后提前 return 会让每个 it 都「跑完且无事发生」→ 计为 **passed**，
 *     这是 M9 T4 消灭过的假绿，不能重演。
 * 因此判定必须发生在模块加载期（读 globalSetup 落盘的探针结果），并由 `describe.skip`
 * 表达——Jest 会把这些用例计进 `Tests: … skipped`，报告里**看得见**。
 *
 * skip 理由写进 describe 名字（`[skipped: …]`），使 `--verbose` 之外也能一眼看出
 * 「为什么这一支没跑」，不必翻日志。
 *
 * @param name 套件名（原样保留，仅追加 skip 理由）
 * @param spec 套件体（skip 时 Jest 不会执行它，`beforeAll` 不会注册）
 */
export function describeDb(name: string, spec: () => void, config: DbConfig = DB_CONFIG): void {
  const decision = dbSuiteDecision(config);
  if (decision.run) {
    describe(name, spec);
    return;
  }
  describe.skip(`${name} [skipped: ${decision.reason}]`, spec);
}

/**
 * 解析 `REQUIRE_DB` 的三态取值。
 *
 * @param value 原始 env 字符串；`undefined` 表示未设
 * @returns true = gate on，false = gate off
 * @throws 取值不是 `'0'` / `'1'` / 未设 时抛错（文案列出合法取值）
 */
export function parseRequireDb(value: string | undefined): boolean {
  if (value === undefined) return true;
  if (value === '1') return true;
  if (value === '0') return false;
  throw new Error(formatInvalidRequireDbError(value));
}

/** 非法取值的错误文案（纯函数：本地无库时也能被自检套件断言） */
export function formatInvalidRequireDbError(value: string): string {
  return (
    `[require-db] REQUIRE_DB 取值非法: ${JSON.stringify(value)}\n` +
    '  合法取值只有两个（省略即默认）：\n' +
    '    REQUIRE_DB=1  或省略 → gate on：强制连上真实 PG 且迁移到 head\n' +
    '    REQUIRE_DB=0         → gate off：显式降级，跳过全部 DB 断言\n' +
    '  处置: 改成上述之一。不接受 true/false/yes/空串 —— 猜测语义会让「硬门被关掉」成为静默事件。'
  );
}

/**
 * 每轮固定打印的门状态行。开/关都要有，否则事后看日志无法分辨这一轮到底有没有
 * 验证 DB；非法取值单独一行 `gate=invalid`，避免「抛错前什么都没留下」。
 */
export function formatGateLine(enabled: boolean, raw: string | undefined): string {
  return `[require-db] gate=${enabled ? 'on' : 'off'} (REQUIRE_DB=${raw === undefined ? '<unset>' : JSON.stringify(raw)})`;
}

/** 探测结果——成功带版本号，失败带原始错误；作为断言与失败证据的唯一载体 */
export type DbProbe =
  | { ok: true; serverVersion: string }
  | { ok: false; error: string; code?: string };

/**
 * 探测 PostgreSQL 可达性。
 *
 * 为什么不复用业务 DataSource：探针一旦挂上 entities，就会与 schema 状态耦合，
 * 把「连不上」和「表不对」混成同一个错误，掩盖真正要回答的那个问题。
 *
 * @param config 连接参数，默认取 TEST_DB_* 环境（注入点用于自检套件构造失败态）
 * @returns ok=true 附带 server_version；ok=false 附带原始错误与 errno code
 */
export async function probeDatabase(config: DbConfig = DB_CONFIG): Promise<DbProbe> {
  const ds = new DataSource({
    type: 'postgres',
    ...config,
    entities: [],
    synchronize: false,
    logging: false,
    // 无库时最常见的形态是「端口不通/丢包」，没有超时会一路挂到 jest 默认超时，
    // 失败信息退化成 "Exceeded timeout"——丢掉真正原因，故显式限时。
    connectTimeoutMS: 3000,
  });

  try {
    await ds.initialize();
    const rows = await ds.query<Array<{ server_version: string }>>('SHOW server_version');
    return { ok: true, serverVersion: rows[0]?.server_version ?? 'unknown' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return { ok: false, error: e.message, code: e.code };
  } finally {
    if (ds.isInitialized) await ds.destroy();
  }
}

/**
 * 硬门可达性失败文案。抽成纯函数是为了让「证据契约」在任何环境下都能被断言——
 * 否则有库的 CI 永远走不到失败分支，文案会退化成没人验证的死代码。
 */
export function formatDbUnavailableError(target: string, reason: string): string {
  return (
    '[require-db] gate=on 但 PostgreSQL 不可达 —— 整轮 e2e 已在 suites 之前终止。\n' +
    `  目标: ${target}\n` +
    `  原因: ${reason}\n` +
    '  处置: 启动本地 PG（docker compose up -d postgres）并完成迁移后重跑；' +
    '确实要在无库环境跑，请显式 REQUIRE_DB=0（会跳过全部 DB 断言，结果不具备 DB 证据力）。'
  );
}

// ─── gate=off 的日志行：只说门做了什么，不预告套件结论（B0604）───────────────

/**
 * gate=off 探测行的**统一收尾**：只描述本门自己的裁决范围，不替任何套件下执行/跳过的结论。
 *
 * 为什么必须这么写（卡 e89227da）：旧文案在不可达分支断言「DB 套件将报 skipped」，但
 * 「自建库 / 隔离库」套件根本不经过本门——`docspace-transfer-persistence.e2e-spec.ts`
 * 的契约是「env 给过任何键就真跑，连不上由 beforeAll 硬失败」。于是同一轮日志说将 skip、
 * 该套件却真跑并红（实测 `Tests: 21 failed, 7 passed`、`ECONNREFUSED`、exit 1）。
 * 一句话把人引向「应该 skip 了，是不是日志错了」的错误排查方向——信号说假话比不说话更坏。
 *
 * 措辞刻意按契约分述（而不是笼统说「跳过 DB 断言」）：`REQUIRE_DB=0` 降级的只是**经
 * {@link describeDb} 判定的**那一类；别的套件要不要跑，由它们各自的 env 契约决定。
 */
const GATE_OFF_SCOPE_NOTE =
  '—— 本行不预告套件结论：REQUIRE_DB=0 只跳过经 describeDb 判定的 DB 断言；' +
  '自建库/隔离库套件按各自 env 契约决定是否执行（env 给过键时即便 gate=off 也真跑，连不上会红）';

/**
 * 拼 gate=off 的探测行（reachable / unreachable **共用同一收尾**）。
 *
 * 抽成纯函数有两个理由：
 *   - 文案契约要能在**无库环境**被断言（有库的 CI 走不到不可达分支，文案会退化成死代码）；
 *   - 两支共用一份收尾，否则「一支改了、另一支还留着旧承诺」的漂移没人察觉。
 *
 * 前缀 `gate=off probe: reachable|unreachable <target> …` 逐字保留（日志可 grep，既有断言不破）。
 *
 * @param target 探测目标文案（`host:port/db (user=…)`）
 * @param probe  本轮探测结果（成功带版本号；失败带原始错误与 errno code）
 */
export function formatGateOffProbeLine(target: string, probe: DbProbe): string {
  const prefix = probe.ok
    ? `[require-db] gate=off probe: reachable ${target} (PostgreSQL ${probe.serverVersion})`
    : `[require-db] gate=off probe: unreachable ${target} [${probe.code ?? 'no-code'}]`;
  return `${prefix} ${GATE_OFF_SCOPE_NOTE}`;
}

// ─── 迁移水位（T4）：门要验「可测」而不只是「可连」 ─────────────────────────

/** 迁移文件目录（本文件位于 apps/backend/test，上一级即 apps/backend） */
export const MIGRATIONS_DIR = resolve(__dirname, '..', 'src', 'database', 'migrations');

/** 仓库侧迁移：timestamp 来自文件名前缀，name 来自连字符之后的部分 */
export type MigrationFile = { timestamp: number; name: string; file: string };

/** 活库侧迁移：`migrations` 表的一行（timestamp 为列值，name 是 TypeORM 存的类名） */
export type AppliedMigration = { timestamp: number; name: string };

/** 水位差：两个方向分开表达，避免「缺失」与「多余」被混成一个数字 */
export type MigrationDiff = { missing: MigrationFile[]; extra: AppliedMigration[] };

/**
 * 解析迁移文件名 `^(\d+)-(.+)\.ts$`。
 *
 * @returns 不匹配命名约定时返回 null（由 readMigrationFiles 决定是否报错）
 */
export function parseMigrationFileName(file: string): MigrationFile | null {
  const matched = /^(\d+)-(.+)\.ts$/.exec(file);
  if (!matched) return null;
  return { timestamp: Number(matched[1]), name: matched[2], file };
}

/**
 * 读取仓库侧迁移清单（按 timestamp 升序）。
 *
 * @param dir 目录，默认 {@link MIGRATIONS_DIR}（注入点用于纯函数测试）
 * @throws 目录里出现不符合命名约定的 .ts 文件时抛错——命名漂移会让下面的差集失真，
 *         宁可在这里炸，也不要静默少算一个迁移
 */
export function readMigrationFiles(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  const names = readdirSync(dir).filter((name) => name.endsWith('.ts'));

  const parsed: MigrationFile[] = [];
  const malformed: string[] = [];
  for (const name of names) {
    const one = parseMigrationFileName(name);
    if (one) parsed.push(one);
    else malformed.push(name);
  }

  if (malformed.length > 0) {
    throw new Error(
      `[require-db] 迁移文件名不符合 ^(\\d+)-(.+)\\.ts$，无法核对水位: ${malformed.join(', ')}`,
    );
  }

  return parsed.sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * 求迁移水位差——**只按 timestamp 比对，不按 name**。
 *
 * 为什么不能用 name：TypeORM 在 `migrations` 表里存的是「类名 + timestamp」
 * （实测本机 67 行全是 `AddTopicKind1786113644423` 这种形状），而文件名是
 * `1786113644423-AddTopicKind`。按 name 比对会把几乎每一条已应用迁移都判成
 * 「仓库缺失」，并制造一整屏假红；反过来也会让真正的缺失淹在噪音里。
 *
 * @param files 仓库侧清单
 * @param applied 活库 `migrations` 表行
 * @returns missing = 文件有、库没应用；extra = 库有、文件已不存在
 */
export function diffMigrations(files: MigrationFile[], applied: AppliedMigration[]): MigrationDiff {
  const appliedTimestamps = new Set(applied.map((row) => row.timestamp));
  const fileTimestamps = new Set(files.map((one) => one.timestamp));

  return {
    missing: files.filter((one) => !appliedTimestamps.has(one.timestamp)),
    extra: applied.filter((row) => !fileTimestamps.has(row.timestamp)),
  };
}

/** 活库迁移表的读取结果：区分「表不存在」与「查询失败」，两者处置完全不同 */
export type AppliedMigrationsResult =
  | { ok: true; rows: AppliedMigration[] }
  | { ok: false; tableMissing: true }
  | { ok: false; tableMissing: false; reason: string; code?: string };

/**
 * 读取活库 `migrations` 表。
 *
 * @param config 连接参数，默认取 TEST_DB_* 环境
 * @returns 表不存在（42P01）单独标记出来，用于「库未迁移」的专用文案
 */
export async function readAppliedMigrations(
  config: DbConfig = DB_CONFIG,
): Promise<AppliedMigrationsResult> {
  const ds = new DataSource({
    type: 'postgres',
    ...config,
    entities: [],
    synchronize: false,
    logging: false,
    connectTimeoutMS: 3000,
  });

  try {
    await ds.initialize();
    const rows = await ds.query<Array<{ timestamp: string; name: string }>>(
      'SELECT timestamp, name FROM migrations ORDER BY timestamp',
    );
    return {
      ok: true,
      rows: rows.map((row) => ({ timestamp: Number(row.timestamp), name: row.name })),
    };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { code?: string };
    if (e.code === '42P01' || /relation "migrations" does not exist/.test(e.message ?? '')) {
      return { ok: false, tableMissing: true };
    }
    return { ok: false, tableMissing: false, reason: e.message, code: e.code };
  } finally {
    if (ds.isInitialized) await ds.destroy();
  }
}

/**
 * 水位不符的错误文案（纯函数：四个分支都能在有库环境被断言）。
 *
 * 缺失与多余**必须分节、用不同措辞**：前者是「跑一次 migration:run」的机械动作，
 * 后者意味着活库里有仓库已经删掉的迁移——那是 schema 漂移，需要人工核对，
 * 直接把缺失和多余额混成一句会诱导人用 revert 去「对齐」，反而扩大损坏面。
 *
 * @returns 无差异时返回 null
 */
export function formatMigrationGateError(target: string, diff: MigrationDiff): string | null {
  if (diff.missing.length === 0 && diff.extra.length === 0) return null;

  const sections: string[] = [
    '[require-db] 迁移水位不符 —— 整轮 e2e 已在 suites 之前终止。',
    `  目标: ${target}`,
  ];

  if (diff.missing.length > 0) {
    sections.push(
      `  仓库有 ${diff.missing.length} 个迁移**未应用**到该库（timestamp 升序）:`,
      ...diff.missing.map((one) => `    ${one.timestamp}-${one.name}`),
      '  处置: pnpm --filter @agent-chamber/backend migration:run',
      '  注意: migration:run 读 DB_*（DB_HOST/DB_PORT/DB_USERNAME/DB_PASSWORD/DB_NAME），',
      '        本门读 TEST_DB_*；两者指向不同库时，先把它们指到同一个库再跑。',
    );
  }

  if (diff.extra.length > 0) {
    sections.push(
      `  库里有 ${diff.extra.length} 个迁移在仓库中**已不存在**（schema 漂移，需人工核对）:`,
      ...diff.extra.map((row) => `    ${row.timestamp}-${row.name}`),
      '  处置: 不要直接 migration:revert。先确认这些迁移是被有意删除还是有人绕过仓库改过库，',
      '        确认后再决定补回迁移文件或人工对齐 schema。',
    );
  }

  return sections.join('\n');
}

/** `migrations` 表不存在 → 库从未迁移过（全新空库） */
export function formatMigrationsTableMissingError(target: string): string {
  return (
    '[require-db] 库未迁移：`migrations` 表不存在 —— 整轮 e2e 已在 suites 之前终止。\n' +
    `  目标: ${target}\n` +
    '  处置: pnpm --filter @agent-chamber/backend migration:run' +
    '（该命令读 DB_*，注意与本门读的 TEST_DB_* 指向同一个库）。'
  );
}

/** 能连上但读不了迁移表（权限/网络/schema 异常）——与「未迁移」区分开 */
export function formatMigrationQueryFailedError(target: string, reason: string): string {
  return (
    '[require-db] 无法读取 `migrations` 表 —— 整轮 e2e 已在 suites 之前终止。\n' +
    `  目标: ${target}\n` +
    `  原因: ${reason}\n` +
    '  处置: 确认该库存在且当前用户对 migrations 表有 SELECT 权限。'
  );
}

/**
 * 门的主体逻辑（可注入连接配置）。
 *
 * **为什么与 default export 分开**：Jest 调用 `globalSetup` 时实参是
 * `(globalConfig, projectConfig)`。若把 db config 放在第一个位置参数上，
 * jest 的 globalConfig 就会被当成数据库配置——实测 host/port/username 全
 * undefined，pg 回落到默认的 localhost:5432，于是「库明明起着」也判成不可达
 * （假红）。默认导出因此**不吃任何参数**，注入点单独导出给自检套件用。
 *
 * @param config 连接参数，默认取 TEST_DB_* 环境
 * @throws REQUIRE_DB 取值非法 / 库不可达 / 迁移水位不符
 */
export async function runDbGate(config: DbConfig = DB_CONFIG): Promise<void> {
  const raw = process.env.REQUIRE_DB;

  let enabled: boolean;
  try {
    enabled = parseRequireDb(raw);
  } catch (err) {
    // 抛错前先留一行证据：否则日志里只剩「取值非法」，看不出收到的是什么
    console.log(
      `[require-db] gate=invalid (REQUIRE_DB=${raw === undefined ? '<unset>' : JSON.stringify(raw)})`,
    );
    throw err;
  }

  console.log(formatGateLine(enabled, raw));

  const target = dbTargetOf(config);

  // 探针结果落盘（见文件头「探针结果落盘」）：spec 侧要在收集期决定真 skip，只能靠这一步
  // 提前探测，因此 **gate off 也探测**（只探测、不 throw）。代际号复用 env 里已有的值，
  // 这样自检套件在同一 worker 里再次调用 runDbGate 也不会把本轮代际号刷掉。
  const nonce = process.env[RUN_NONCE_ENV] ?? randomUUID();
  process.env[RUN_NONCE_ENV] = nonce;

  const probe = await probeDatabase(config);
  writeDbAvailabilityState(
    {
      nonce,
      target,
      probedAt: new Date().toISOString(),
      available: probe.ok,
      ...(probe.ok
        ? { serverVersion: probe.serverVersion }
        : { reason: `${probe.error}${probe.code ? ` [${probe.code}]` : ''}` }),
    },
    config,
  );

  // gate off：显式降级，不 throw、不做迁移水位断言；但探测行必须留着——
  // 「门关着」与「门关着且确实没库」在日志里要能区分。
  if (!enabled) {
    // 只报本门看到的事实 + 本门的裁决范围（见 formatGateOffProbeLine 的 reason）：
    // 不预告别的套件会不会跑——env 给过键的自建库/隔离库套件在 gate=off 下照样真跑。
    console.log(formatGateOffProbeLine(target, probe));
    return;
  }

  if (!probe.ok) {
    const suffix = probe.code ? ` [${probe.code}]` : '';
    throw new Error(formatDbUnavailableError(target, `${probe.error}${suffix}`));
  }

  // 不静默：把这轮连到的库与版本打进输出，便于与 CI 日志对照
  console.log(`[require-db] reachable: ${target} (PostgreSQL ${probe.serverVersion})`);

  // ── 迁移水位：能连上 ≠ 可测。库落后于仓库时，套件会红在「列不存在」上，
  //    那种红与业务回归无法区分，必须在 suites 之前用一句可操作的话说明白。
  const files = readMigrationFiles();
  const applied = await readAppliedMigrations(config);

  if (!applied.ok) {
    if (applied.tableMissing) throw new Error(formatMigrationsTableMissingError(target));
    const suffix = applied.code ? ` [${applied.code}]` : '';
    throw new Error(formatMigrationQueryFailedError(target, `${applied.reason}${suffix}`));
  }

  const drift = formatMigrationGateError(target, diffMigrations(files, applied.rows));
  if (drift) throw new Error(drift);

  // 不静默：水位对齐也要有一行，否则「门放行」与「门没查」在日志里无法区分
  console.log(`[require-db] migrations at head: ${files.length}/${files.length} applied`);
}

/**
 * Jest `globalSetup`：整轮 e2e 的前置门。
 *
 * 不接受任何参数——见 `runDbGate` 头部的参数错位说明。
 */
export default async function requireDbGlobalSetup(): Promise<void> {
  await runDbGate(DB_CONFIG);
}
