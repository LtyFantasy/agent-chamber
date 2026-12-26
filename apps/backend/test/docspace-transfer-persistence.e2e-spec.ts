/**
 * Real PG evidence for B1 —— 默认跑批里**可见地 skip**，默认使用专用容器，Windows 另有显式原生隔离入口。
 *
 * 为什么改（原状 = 「缺 env 就整支红」）：默认只信任 loopback:44664 上的**专用**容器
 * （它会 CREATE/DROP 临时库、跑迁移、断言 pool=1 的同一连接身份）。绝大多数机器上没有
 * 这个容器，于是 `pnpm test:e2e` 的全量跑批永远带一支红，「e2e 全绿」在物理上不可达，
 * 门禁的红绿也就不再代表事实。现在只有「专用容器确实不存在」这一种情况变成**收集期可见
 * skip**（Jest 计进 `Tests: … skipped`，理由写进 describe 名），其余一律继续硬失败：
 *   - `REQUIRE_ISOLATED_DB=1` → 显式「要跑」：缺容器直接报缺（**优先于** `REQUIRE_DB=0`）
 *   - `REQUIRE_DB=0`（gate off）且 env 一个键都没给 → skip，且**不做端口探测**：
 *     no-db 轮已声明「本轮不含 DB 证据」，再要求 DB 配置语义自相矛盾（塔台裁决，理由见判定函数注释）
 *   - env 两族**一个键都没给** 且 `127.0.0.1:44664` 无服务在听 → skip（默认跑批的常态；
 *     理由写明缺什么、怎么补）
 *   - env 两族一个键都没给，**但 44664 有服务在听** → 模块加载期硬失败：容器在、env 漏配
 *     是误配，不许被当成「本机没有隔离库」（这是 fail-closed 的关键一格，见 M40 round 2）
 *   - env 给了但缺键 / 非 loopback / 端口 ≠ 44664 / anchor 库名不对 → 模块加载期抛错
 *     （`REQUIRE_DB=0` **不豁免**这一格：env 既然给了就是「想跑」，配错必须红）
 *   - env 齐全且指向 loopback:44664 → 真跑；容器连不上由 beforeAll 硬失败，绝不 skip
 * 要隔离库证据请走独立入口 `pnpm --filter @agent-chamber/backend test:e2e:isolated`
 * （REQUIRE_ISOLATED_DB=1：强制真跑，缺容器直接报缺而不是静默跳过）。
 *
 * Windows 原生替代入口只在显式设置 CHAMBER_WINDOWS_TRANSFER_DATA、强制隔离且
 * 两族均为 127.0.0.1:23863 时开放，DDL 前用同一连接核验独立实例。详见质量门 §4.3。
 */
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { DataSource, DataSourceOptions, Logger, QueryRunner } from 'typeorm';
import { ActorType, DocSpaceTransferPhase, UserRole, Visibility } from '@agent-chamber/shared';
import { AppDataSource } from '../src/database/data-source';
import {
  Actor,
  Attachment,
  Board,
  Doc,
  DocCategory,
  DocSection,
  DocSpace,
  DocSpaceMember,
  DocVersion,
  IdempotencyRecord,
  User,
  DocSpaceTransfer,
  DocSpaceTransferItem,
} from '../src/database/entities';
import {
  DocService,
  TransferDocContext,
  transferDocCurationFingerprint,
} from '../src/modules/docspace/doc.service';
import { DocSpaceService } from '../src/modules/docspace/docspace.service';
import {
  DocTransferPersistenceService,
  DocTransferLease,
  assertTransferAccess,
  transferIdempotencyKey,
} from '../src/modules/docspace/transfer/transfer-persistence.service';
import { AttachmentService } from '../src/modules/attachments/attachment.service';
import { HintDedupService } from '../src/modules/hints/hint-dedup.service';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join, win32 } from 'path';
import { Readable } from 'stream';
import { DocTransferFileStore } from '../src/modules/docspace/transfer/transfer-file-store';
import { DocSpaceArchiveCodec } from '../src/modules/docspace/transfer/archive-codec';
import { DocTransferRuntime } from '../src/modules/docspace/transfer/transfer-runtime.service';
import { DocTransferPipeline } from '../src/modules/docspace/transfer/transfer-pipeline.service';
import { DocTransferService } from '../src/modules/docspace/transfer/doc-transfer.service';
import { DocRouteService } from '../src/modules/docspace/doc-route.service';
import { DB_CONFIG, DB_ENV } from './db-config';
// `REQUIRE_DB` 的三态解析只认正本（与 `docspace-tree.e2e-spec.ts` 同一做法）：本文件不自己
// 写一遍 `=== '0'`，否则「非法取值一律拒绝」这条纪律会有第二个口径。
import { parseRequireDb } from './require-db.guard';

/** The only database this suite can create/drop; it never migrates the connection anchor. */
const database = `doc_transfer_b1_${process.pid}_${Date.now().toString(36)}`;
/** DB statements include runner/PID identity, allowing actual same-connection proof. */
const sql: Array<{ query: string; pid: number | null; active: boolean; depth: number }> = [];
const logger: Logger = {
  logQuery(query, _parameters, runner) {
    sql.push({
      query,
      pid: (runner as any)?.databaseConnection?.processID ?? null,
      active: runner?.isTransactionActive ?? false,
      depth: (runner as any)?.transactionDepth ?? 0,
    });
  },
  logQueryError() {},
  logQuerySlow() {},
  logSchemaBuild() {},
  logMigration() {},
  log() {},
};
/** 专用隔离容器的端口（留字符串：要与**原始** env 值逐字符比对，避免 `'44664'` vs `44664` 的隐式转换把误配洗成匹配） */
const ISOLATED_PORT = '44664';
/** 仅限本轮新建且身份可复核的 Windows 原生临时库，不从 DB_PORT 推导许可端口。 */
const WINDOWS_TRANSFER_PORT = '23863';
/** 允许的主机名——只此三种回环写法，`0.0.0.0` / 主机名 / 远端一律算误配 */
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '::1'];
/** anchor 库（套件连接与建库的落点，见 `chamber_transfer_dev`） */
const ISOLATED_ANCHOR_DATABASE = 'chamber_transfer_dev';
/** 维护库（CREATE/DROP DATABASE 的落点）——必须是 `postgres`，随目标库一起被 DROP 的库不行 */
const ISOLATED_MAINTENANCE_DATABASE = 'postgres';
/** 独立入口的开关键：`test:e2e:isolated` 置 1 强制真跑，缺容器时报缺而不是 skip */
const REQUIRE_ISOLATED_DB_ENV = 'REQUIRE_ISOLATED_DB';
/** 套件名（真跑与 skip 共用同一前缀，skip 时追加理由） */
const ISOLATED_SUITE_NAME = 'DocSpace durable transfer B1 (isolated PostgreSQL)';

/**
 * 一族 env 的**原始**四键（不含 default）。
 *
 * 为什么必须取原始值：`DB_CONFIG` 已经吃过默认值（8744 / chamber / …），只看它分不出
 * 「操作员显式指到 44664」与「什么都没给、恰好回落到 8744」。这里要回答的正是后者。
 */
interface IsolatedEnvFamily {
  /** 族名，只用于 skip 理由与错误文案 */
  name: string;
  host?: string;
  port?: string;
  username?: string;
  password?: string;
}

/**
 * 两族 env 的原始值。
 *
 * DB_* 是 migration:run 那一族，TEST_DB_* 是 e2e 这一族——后者取自正本 `DB_ENV`
 * （见 test/db-config.ts），本文件因此不自己读 `process.env.TEST_DB_*`（B0302 单源纪律）。
 */
function isolatedEnvFamilies(): IsolatedEnvFamily[] {
  return [
    {
      name: 'DB_*',
      host: process.env.DB_HOST,
      port: process.env.DB_PORT,
      username: process.env.DB_USERNAME,
      password: process.env.DB_PASSWORD,
    },
    {
      name: 'TEST_DB_*',
      host: DB_ENV.host,
      port: DB_ENV.port,
      username: DB_ENV.username,
      password: DB_ENV.password,
    },
  ];
}

/**
 * 是否「真的给了值」：`undefined` 与空串/纯空白都算没给。
 *
 * 空串必须与未设同待遇——`TEST_DB_PORT=` 会让 `?? 8744` 失效（`Number('') === 0`），
 * 把它当成「给了」只会让 skip 判定与真实意图错位。
 */
function supplied(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** anchor 库名的两个原始值（与 env 族同源：`TEST_DB_DATABASE` / `TEST_DB_MAINTENANCE_DATABASE`） */
interface IsolatedAnchors {
  /** 目标库名（原始值；未设 ≠ 默认值 `chamber_transfer_dev`） */
  database?: string;
  /** 维护库名（原始值；未设 ≠ 默认值 `postgres`） */
  maintenance?: string;
}

/** 从正本 `DB_ENV` 取两个 anchor 的原始值（本文件不直读 `process.env.TEST_DB_*`，B0302 单源纪律） */
function currentAnchors(): IsolatedAnchors {
  return { database: DB_ENV.database, maintenance: DB_ENV.maintenanceDatabase };
}

/**
 * Windows 上不用容器时，端口本身不足以标识测试实例。显式指定本轮 initdb
 * 的临时目录，目录名同时作为 cluster_name。拒绝默认开发实例和 UNC 路径。
 */
function windowsTransferData(
  data: string | undefined,
  platform: NodeJS.Platform,
  forced: boolean,
  database: string | undefined,
): string | undefined {
  if (data === undefined) return undefined;
  if (
    platform !== 'win32' ||
    !forced ||
    database !== ISOLATED_ANCHOR_DATABASE ||
    !/^[a-z]:[\\/]/i.test(data) ||
    !/^chamber-transfer-[0-9a-f]{32}$/.test(win32.basename(data))
  ) {
    throw new Error(
      'Invalid Windows transfer cluster. Require a dedicated temporary PGDATA, anchor and REQUIRE_ISOLATED_DB=1',
    );
  }
  return win32.normalize(data);
}

function verifyWindowsTransferIdentity(
  data: string,
  localPidFile: string,
  server: {
    dir: string;
    cluster: string;
    pidFile: string;
    db: string;
    address: string;
    port: number;
    anchor: boolean;
  },
): void {
  const [pid, dir, , port] = localPidFile.split(/\r?\n/);
  if (
    !/^[1-9]\d*$/.test(pid) ||
    !dir ||
    win32.relative(dir, data) !== '' ||
    port !== WINDOWS_TRANSFER_PORT ||
    server.pidFile !== localPidFile ||
    win32.relative(server.dir, data) !== '' ||
    server.cluster !== win32.basename(data) ||
    server.db !== ISOLATED_MAINTENANCE_DATABASE ||
    server.address !== '127.0.0.1' ||
    server.port !== Number(WINDOWS_TRANSFER_PORT) ||
    server.anchor !== true
  ) {
    throw new Error('Refusing CREATE/DROP DATABASE on a different Windows PostgreSQL instance');
  }
}

/** 比对本机与服务端同一个 postmaster（含 PID、启动时间及目录），验证后才允许 DDL。 */
async function assertWindowsTransferIdentity(admin: QueryRunner, data: string): Promise<void> {
  const localPidFile = await readFile(join(data, 'postmaster.pid'), 'utf8');
  const [server] = await admin.query(
    `SELECT current_setting('data_directory') AS dir, current_setting('cluster_name') AS cluster,
            pg_read_file('postmaster.pid') AS "pidFile", current_database() AS db,
            host(inet_server_addr()) AS address, inet_server_port() AS port,
            EXISTS (SELECT FROM pg_database WHERE datname = $1) AS anchor`,
    [ISOLATED_ANCHOR_DATABASE],
  );
  verifyWindowsTransferIdentity(data, localPidFile, server);
}

/** 创建与回收均固定同一条连接做校验并执行语句，中间不归还给连接池。 */
async function temporaryDatabaseDDL(admin: DataSource, action: 'CREATE' | 'DROP'): Promise<void> {
  if (!/^doc_transfer_b1_\d+_[a-z0-9]+$/.test(database))
    throw new Error('Unsafe temporary DB name');
  const connection = admin.createQueryRunner();
  try {
    if (windowsData) await assertWindowsTransferIdentity(connection, windowsData);
    await connection.query(`${action} DATABASE "${database}"`);
  } finally {
    await connection.release();
  }
}

/**
 * 目标契约校验（纯函数）：返回第一处不符的人话说明，`null` = 符合所选隔离入口契约。
 *
 * 为什么入参显式给出（而不是直接读 env）：同一份规则要服务三处——收集期判定、
 * 连接前的 {@link isolatedOptions}、以及「四格组合」的纯函数用例（不依赖真实网络）。
 * 规则只有一份，消费者再多也不会漂移；连接处那次是纵深防御（判定若被绕过，这里仍硬失败）。
 * 两条错误文案保持原有措辞不变，避免把「换了个地方报错」误读成「规则变了」。
 */
function isolatedTargetProblem(
  families: IsolatedEnvFamily[],
  anchors: IsolatedAnchors,
  nativeData?: string,
): string | null {
  for (const family of families) {
    if (
      nativeData &&
      (family.host !== '127.0.0.1' ||
        family.port !== WINDOWS_TRANSFER_PORT ||
        family.username !== families[0].username ||
        family.password !== families[0].password ||
        !supplied(family.username) ||
        !supplied(family.password))
    )
      return 'Windows transfer requires matching DB_* and TEST_DB_* at 127.0.0.1:23863';
    if (
      !LOOPBACK_HOSTS.includes(family.host ?? '') ||
      family.port !== (nativeData ? WINDOWS_TRANSFER_PORT : ISOLATED_PORT) ||
      !family.username ||
      !family.password
    )
      return 'B1 PG tests require explicit DB_* AND TEST_DB_* at loopback:44664';
  }
  if (
    anchors.maintenance !== ISOLATED_MAINTENANCE_DATABASE ||
    anchors.database !== ISOLATED_ANCHOR_DATABASE
  )
    return 'B1 PG maintenance/anchor env missing';
  return null;
}

/**
 * 解析 `REQUIRE_ISOLATED_DB` 的三态（与 `REQUIRE_DB` 同纪律：不猜 truthy）。
 *
 * @param raw 原始 env 值
 * @returns true = 强制真跑（缺容器即报错），false = 缺容器时可见 skip
 * @throws 取值不是 `'1'` / `'0'` / 未设——静默 no-op 会让「强制入口没打开」成为无声事件
 */
function parseRequireIsolatedDb(raw: string | undefined): boolean {
  if (raw === undefined || raw === '0') return false;
  if (raw === '1') return true;
  throw new Error(
    `[isolated-pg] REQUIRE_ISOLATED_DB 取值非法: ${JSON.stringify(raw)}\n` +
      '  合法取值: 省略 / 0 → 缺专用容器时可见 skip；1 → 强制真跑（缺容器直接报错）',
  );
}

/** 收集期判定结果：`run=false` 必须带一句「缺什么」的理由（会进 describe 名，不翻日志也看得见） */
type IsolatedSuiteDecision = { run: true } | { run: false; reason: string };

/** 端口探测超时（毫秒）：短到不拖慢收集期，长到 loopback 上真在听的服务必能握手/回 RST */
const ISOLATED_PROBE_TIMEOUT_MS = 500;

/** 本进程的探测记忆值（`undefined` = 还没探过）——保证每进程最多探一次 */
let isolatedProbeMemo: boolean | undefined;

/**
 * `127.0.0.1:44664` 上是否有服务在 listen（本进程只探一次）。
 *
 * 为什么需要这条探测：只看 env 会把「容器在跑、但操作员忘了配 env」与「本机根本没有容器」
 * 判成同一件事，于是真误配被降级成可见 skip + exit 0 —— 那是 fail-closed 的真实后退。
 * 端口有人在听 = 容器存在，此时缺 env 是配置错误，必须红。
 *
 * 探测本身失败（fork 不起来 / 超时 / 任何异常）一律按**不可达**处理：机制故障不能被
 * 伪装成「配置错了」，否则运维会去查 env 而不是查探测机制。
 *
 * @returns true = 有服务在听
 */
function probeIsolatedPort(): boolean {
  // 同步探测：Jest 的 describe 是同步 API，收集期没有 await 可用，而原生 socket 只有异步
  // 接口 —— 因此把连接交给一个短命子进程，自己同步取退出码（0 = 连上了）。
  const script =
    "const net=require('net');" +
    `const s=net.connect({host:'127.0.0.1',port:${Number(ISOLATED_PORT)}});` +
    'const done=(c)=>{try{s.destroy()}catch{}process.exit(c)};' +
    "s.once('connect',()=>done(0));" +
    "s.once('error',()=>done(1));" +
    `setTimeout(()=>done(1),${ISOLATED_PROBE_TIMEOUT_MS - 100});`;
  try {
    const result = spawnSync(process.execPath, ['-e', script], {
      stdio: 'ignore',
      timeout: ISOLATED_PROBE_TIMEOUT_MS,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** 每进程只探一次：判定只发生一次，但同进程内的自检用例不应再起子进程 */
function probeIsolatedPortOnce(): boolean {
  if (isolatedProbeMemo === undefined) isolatedProbeMemo = probeIsolatedPort();
  return isolatedProbeMemo;
}

/**
 * 「端口有人在听、env 却一个键都没给」的文案。
 *
 * 必须能指导下一步：告诉操作员这不是环境缺失而是误配，并给出两条互斥出路
 * （补 env 真跑 / 停掉容器表明本轮不含隔离库证据）。
 */
function formatIsolatedListenerWithoutEnvError(): string {
  return (
    `[isolated-pg] loopback:${ISOLATED_PORT} 有服务在监听，但 DB_* 与 TEST_DB_* 一个键都没给 —— ` +
    '这是「容器在跑、env 忘了配」的误配，不是「本机没有隔离库」。\n' +
    '  处置（二选一）:\n' +
    `    ① 要这套隔离库证据：把 DB_* 与 TEST_DB_* 两族都指到 loopback:${ISOLATED_PORT}` +
    `（TEST_DB_DATABASE=${ISOLATED_ANCHOR_DATABASE}、` +
    `TEST_DB_MAINTENANCE_DATABASE=${ISOLATED_MAINTENANCE_DATABASE}），` +
    '再跑 pnpm --filter @agent-chamber/backend test:e2e:isolated；\n' +
    `    ② 本轮本就不含隔离库证据：停掉 ${ISOLATED_PORT} 上的容器/监听后重跑` +
    '（它一停，判定就与「本机没有隔离库」一致，改为可见 skip）。'
  );
}

/**
 * 判定输入：全部显式给出，使四格组合（env 给没给 × 端口通不通）以及 `REQUIRE_DB=0`
 * 的两格在**无网络**下可断言。
 *
 * `probeIsolatedPort` 由调用方注入：生产侧传 {@link probeIsolatedPortOnce}，
 * 自检用例传 `jest.fn()`（并据此断言「该分支不探测」）。
 */
interface IsolatedDecisionInput {
  /** 已验证的 Windows 临时目录。缺省只接受专用容器。 */
  windowsData?: string;
  /** 两族 env 的原始值 */
  families: IsolatedEnvFamily[];
  /** 两个 anchor 的原始值 */
  anchors: IsolatedAnchors;
  /** `REQUIRE_ISOLATED_DB=1`：缺容器时报错而不是 skip（显式「要跑」，优先级最高） */
  forced: boolean;
  /**
   * `REQUIRE_DB=0`（gate off）：本轮**已声明**不含 DB 证据。
   * 只在「env 一键未给」这条分支上生效，且**优先于端口探测**（见 {@link isolatedSuiteDecision} 判定序）。
   */
  noDbEvidence: boolean;
  /** 只在「env 一键未给 && 未强制 && 非 gate off」这条分支上被调用一次；其它分支不得调用 */
  probeIsolatedPort: () => boolean;
}

/**
 * 本套件这一轮该不该跑（纯函数，模块加载期调用一次）。
 *
 * 判定序（顺序本身就是语义，勿重排）：
 *   1) `forced`（`REQUIRE_ISOLATED_DB=1`）且 env 一键未给 → 抛错「报缺」；**不探测**。
 *      这一格**优先于** `REQUIRE_DB=0`：「显式要跑」不能被「no-db 轮」静默吃掉。
 *   2) env 一键未给 且 `REQUIRE_DB=0` → 可见 skip；**不探测**。
 *      为什么豁免（这是塔台裁决，不是随手放宽）：
 *        · `REQUIRE_DB=0` 是**已声明的降级**（`test:e2e:no-db` 的语义就是「本轮不含 DB 证据」，
 *          日志里还留着 `gate=off` 行）。对一条明示不含 DB 证据的轮次要求 DB 配置，语义自相矛盾。
 *        · 它**不构成后门**：gate off 会让所有 DB 断言跳过并在日志写明「本轮不含 DB 证据」，
 *          用它绕过新护栏的人同时放弃了全部 DB 证据——这与「悄悄骗过护栏」不是一回事。
 *        · 反过来不豁免会制造**新的假红**：真起了 44664 容器的机器上跑 `test:e2e:no-db`
 *          （该命令的正常用途恰恰是「不想连库」）会红，假红同样是「红绿不代表事实」。
 *   3) env 一键未给 → 探一次 loopback:44664：
 *        · 有服务在听 → 抛错（容器在、env 漏配 = 误配，不许被当成「本机没有隔离库」）；
 *        · 不可达 → 可见 skip（默认跑批的常态，理由写明缺什么、怎么补）。
 *   4) env 给过任何键 → 按 {@link isolatedTargetProblem} 全量硬校验；**不探测**。
 *      缺键、指错主机/端口、anchor 库名不对一律抛错：配错与没配必须区分开。
 *      注意 `REQUIRE_DB=0` **不豁免**这一格：env 既然给了，就是「想跑」，配错必须红。
 *   5) 契约全对 → 真跑；容器连不上由 beforeAll 硬失败（Unavailable PG is a failure, never a skip）。
 */
function isolatedSuiteDecision(input: IsolatedDecisionInput): IsolatedSuiteDecision {
  const { families, anchors, forced, noDbEvidence, probeIsolatedPort } = input;
  const anySupplied =
    families.some((family) =>
      [family.host, family.port, family.username, family.password].some(supplied),
    ) ||
    supplied(anchors.database) ||
    supplied(anchors.maintenance);

  if (!anySupplied) {
    const missing =
      `未提供专用隔离 PG 容器（${families.map((family) => family.name).join(' + ')} 均未设置，` +
      `期望 loopback:${ISOLATED_PORT}/${ISOLATED_ANCHOR_DATABASE}，` +
      `维护库 ${ISOLATED_MAINTENANCE_DATABASE}）`;
    if (forced)
      throw new Error(
        `[isolated-pg] REQUIRE_ISOLATED_DB=1 要求真跑，但${missing} ⇒ 本套件不在本轮执行`,
      );
    if (noDbEvidence)
      return {
        run: false,
        reason:
          `${missing} ⇒ REQUIRE_DB=0（gate=off）本轮不含 DB 证据，不检查隔离库误配；` +
          '要隔离库证据请去掉 REQUIRE_DB=0 并跑 test:e2e:isolated',
      };
    if (probeIsolatedPort()) throw new Error(formatIsolatedListenerWithoutEnvError());
    return {
      run: false,
      reason: `${missing} ⇒ 本套件不在本轮执行；要隔离库证据请跑 test:e2e:isolated`,
    };
  }

  const problem = isolatedTargetProblem(families, anchors, input.windowsData);
  if (problem) throw new Error(problem);
  return { run: true };
}

/** 生产侧输入：env 原始值 + 两个开关（显式强制 / 本轮无 DB 证据）+ 每进程一次的端口探测 */
const forceIsolated = parseRequireIsolatedDb(process.env[REQUIRE_ISOLATED_DB_ENV]);
const windowsData = windowsTransferData(
  process.env.CHAMBER_WINDOWS_TRANSFER_DATA,
  process.platform,
  forceIsolated,
  process.env.DB_NAME || process.env.DB_DATABASE,
);

function currentIsolatedDecision(): IsolatedSuiteDecision {
  return isolatedSuiteDecision({
    families: isolatedEnvFamilies(),
    anchors: currentAnchors(),
    forced: forceIsolated,
    windowsData,
    // 非法取值不在这里兜：globalSetup 已在 suites 之前抛错；这里沿用正本解析，语义唯一。
    noDbEvidence: !parseRequireDb(process.env.REQUIRE_DB),
    probeIsolatedPort: probeIsolatedPortOnce,
  });
}

/**
 * 注册本套件：真跑用 `describe`，缺容器用 `describe.skip`。
 *
 * 为什么必须是 `describe.skip`（而不是在 `beforeAll` 里 catch 后 early return）：
 * `it.skip` 只能在**收集期**决定，`beforeAll` 的判定发生在收集之后；early return 会让
 * 每个用例「跑完且无事发生」→ 计为 passed，正是 M9 T4 / M21 消灭过的假绿。skip 走
 * `describe.skip`，Jest 会把它计进 `Tests: … skipped`，报告里**看得见**。
 *
 * ⚠️ 别把「skip 时套件体不执行」当前提：`describe.skip(name, fn)` **仍会执行 `fn`**
 * （否则无法登记 pending 用例——实测 `--json` 里 `numPendingTests=21`，21 条
 * `assertionResults` 的 title 都来自套件体），不执行的只有 `beforeAll`/`beforeEach`/`it`。
 * 因此探针、连接、任何副作用只能写在**模块级**（本文件的 {@link currentIsolatedDecision}），
 * 写进套件体就会在 skip 路径上也跑一遍。
 *
 * @param spec 套件体（skip 时仍会执行以登记 pending 用例，但 `beforeAll`/`it` 都不执行）
 */
function registerIsolatedSuite(spec: () => void): void {
  const decision = currentIsolatedDecision();
  if (decision.run) {
    describe(ISOLATED_SUITE_NAME, spec);
    return;
  }
  console.info(`[isolated-pg] skipped ${ISOLATED_SUITE_NAME}: ${decision.reason}`);
  describe.skip(`${ISOLATED_SUITE_NAME} [skipped: ${decision.reason}]`, spec);
}

/** Fail before opening any connection if the operator omitted or misrouted either env family. */
function isolatedOptions(name: string, maintenance = false, pool = 8): DataSourceOptions {
  // 两族都必须是操作员**显式**给出的（缺一个就抛，不吃默认值）：规则与收集期判定同源，
  // 见 isolatedTargetProblem（这里再验一次 = 纵深防御，绕过判定也逃不过连接前这一关）。
  const problem = isolatedTargetProblem(isolatedEnvFamilies(), currentAnchors(), windowsData);
  if (problem) throw new Error(problem);
  return {
    ...AppDataSource.options,
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    username: DB_CONFIG.username,
    password: DB_CONFIG.password,
    database: name,
    entities: maintenance ? [] : AppDataSource.options.entities,
    migrations: maintenance ? [] : AppDataSource.options.migrations,
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    poolSize: pool,
    extra: { ...AppDataSource.options.extra, max: pool, connectionTimeoutMillis: 1000 },
    logging: !maintenance,
    logger,
  } as DataSourceOptions;
}

/**
 * 判定真值表的自检（纯函数 + 注入探测：**不依赖真实网络、不依赖真实 env、不碰数据库**）。
 *
 * 为什么必须放在被 skip 的套件体**之外**：`describe.skip` 仍会执行套件体，但 `it` 不执行
 * ——判例写进套件体就会在默认跑批里跟着被跳过，等于没测。放在模块级后，默认跑批
 * （本机无 44664 容器）也能把这 7 条跑成 passed。
 */
describe('isolated PG gate decision (pure, no network)', () => {
  /** 两族 env 一键未给 + 两个 anchor 未给 = 「本机什么都没配」，且不是 no-db 轮 */
  const absentInput = () => ({
    families: [{ name: 'DB_*' }, { name: 'TEST_DB_*' }] as IsolatedEnvFamily[],
    anchors: {} as IsolatedAnchors,
    forced: false,
    noDbEvidence: false,
  });
  /** 一份契约合规的 env（只是字符串，不会去连库） */
  const compliantInput = () => ({
    families: [
      { name: 'DB_*', host: '127.0.0.1', port: ISOLATED_PORT, username: 'u', password: 'p' },
      { name: 'TEST_DB_*', host: 'localhost', port: ISOLATED_PORT, username: 'u', password: 'p' },
    ] as IsolatedEnvFamily[],
    anchors: {
      database: ISOLATED_ANCHOR_DATABASE,
      maintenance: ISOLATED_MAINTENANCE_DATABASE,
    } as IsolatedAnchors,
    forced: false,
    noDbEvidence: false,
  });

  it('备用端口仅限 Windows 强制隔离验证，默认入口与错配目标仍硬失败', () => {
    const data = 'D:\\test\\chamber-transfer-' + 'a'.repeat(32);
    const anchor = ISOLATED_ANCHOR_DATABASE;
    const input = compliantInput();
    input.families = input.families.map((f) => ({
      ...f,
      host: '127.0.0.1',
      port: WINDOWS_TRANSFER_PORT,
    }));
    const probeIsolatedPort = jest.fn(() => false);
    expect(() => isolatedSuiteDecision({ ...input, probeIsolatedPort })).toThrow(/44664/);
    expect(() => windowsTransferData(data, 'linux', true, anchor)).toThrow(/Invalid Windows/);
    expect(() => windowsTransferData(data, 'win32', false, anchor)).toThrow(/Invalid Windows/);
    expect(() => windowsTransferData('D:\\dev', 'win32', true, anchor)).toThrow(/Invalid Windows/);
    expect(() => windowsTransferData(data, 'win32', true, 'agent_chamber')).toThrow(
      /Invalid Windows/,
    );
    const windowsData = windowsTransferData(data, 'win32', true, anchor);
    const options = { ...input, windowsData, forced: true, probeIsolatedPort };
    expect(isolatedSuiteDecision(options)).toEqual({ run: true });
    for (const mismatch of [
      { port: ISOLATED_PORT },
      { host: 'localhost' },
      { username: 'different' },
      { password: 'different' },
    ]) {
      expect(() =>
        isolatedSuiteDecision({
          ...options,
          families: [input.families[0], { ...input.families[1], ...mismatch }],
        }),
      ).toThrow(/Windows/);
    }
    expect(probeIsolatedPort).not.toHaveBeenCalled();
  });

  it('执行临时库 DDL 前必须同时匹配 PGDATA、postmaster、实例名、回环端点及两个库', () => {
    const cluster = 'chamber-transfer-' + 'a'.repeat(32);
    const dir = 'D:/test/' + cluster;
    const pidFile = ['123', dir, '1740000000', WINDOWS_TRANSFER_PORT].join('\n');
    const server = {
      dir,
      cluster,
      pidFile,
      db: 'postgres',
      address: '127.0.0.1',
      port: Number(WINDOWS_TRANSFER_PORT),
      anchor: true,
    };
    expect(() =>
      verifyWindowsTransferIdentity(win32.normalize(dir), pidFile, server),
    ).not.toThrow();
    for (const mismatch of [
      { dir: 'D:/different' },
      { cluster: '' },
      { pidFile: 'stale' },
      { db: 'app' },
      { address: '::1' },
      { port: 5432 },
      { anchor: false },
    ]) {
      expect(() => verifyWindowsTransferIdentity(dir, pidFile, { ...server, ...mismatch })).toThrow(
        /Refusing CREATE/,
      );
    }
  });

  it('env 未给 + 44664 有人在听 ⇒ 硬失败（误配不许降级成 skip）', () => {
    const probeIsolatedPort = jest.fn(() => true);
    expect(() => isolatedSuiteDecision({ ...absentInput(), probeIsolatedPort })).toThrow(
      /44664 有服务在监听/,
    );
    expect(probeIsolatedPort).toHaveBeenCalledTimes(1);
  });

  it('env 未给 + 44664 不可达 ⇒ 可见 skip，理由写明缺什么与怎么补', () => {
    const probeIsolatedPort = jest.fn(() => false);
    const decision = isolatedSuiteDecision({ ...absentInput(), probeIsolatedPort });
    if (decision.run) throw new Error('期望 skip，实际判定为真跑');
    expect(decision.reason).toContain('DB_* + TEST_DB_* 均未设置');
    expect(decision.reason).toContain('test:e2e:isolated');
    expect(probeIsolatedPort).toHaveBeenCalledTimes(1);
  });

  it('env 给过键但指错端口 ⇒ 硬失败且不探测（错误文案保持原文）', () => {
    const input = compliantInput();
    const probeIsolatedPort = jest.fn(() => false);
    expect(() =>
      isolatedSuiteDecision({
        ...input,
        families: input.families.map((family) => ({ ...family, port: '8744' })),
        probeIsolatedPort,
      }),
    ).toThrow('B1 PG tests require explicit DB_* AND TEST_DB_* at loopback:44664');
    expect(probeIsolatedPort).not.toHaveBeenCalled();
  });

  it('env 齐全且合规 ⇒ 真跑且不探测', () => {
    const probeIsolatedPort = jest.fn(() => false);
    expect(isolatedSuiteDecision({ ...compliantInput(), probeIsolatedPort })).toEqual({
      run: true,
    });
    expect(probeIsolatedPort).not.toHaveBeenCalled();
  });

  it('REQUIRE_ISOLATED_DB=1 + env 未给 ⇒ 报缺且不探测', () => {
    const probeIsolatedPort = jest.fn(() => true);
    expect(() =>
      isolatedSuiteDecision({ ...absentInput(), forced: true, probeIsolatedPort }),
    ).toThrow(/REQUIRE_ISOLATED_DB=1 要求真跑/);
    expect(probeIsolatedPort).not.toHaveBeenCalled();
  });

  it('REQUIRE_DB=0 + env 未给 + 44664 有人在听 ⇒ 可见 skip 且不探测（gate off 不要求 DB 配置）', () => {
    const probeIsolatedPort = jest.fn(() => true);
    const decision = isolatedSuiteDecision({
      ...absentInput(),
      noDbEvidence: true,
      probeIsolatedPort,
    });
    if (decision.run) throw new Error('期望 skip，实际判定为真跑');
    expect(decision.reason).toContain('REQUIRE_DB=0');
    expect(decision.reason).toContain('本轮不含 DB 证据');
    expect(probeIsolatedPort).not.toHaveBeenCalled();
  });

  it('REQUIRE_ISOLATED_DB=1 优先于 REQUIRE_DB=0：显式要跑不能被 no-db 轮静默吃掉', () => {
    const probeIsolatedPort = jest.fn(() => true);
    expect(() =>
      isolatedSuiteDecision({
        ...absentInput(),
        forced: true,
        noDbEvidence: true,
        probeIsolatedPort,
      }),
    ).toThrow(/REQUIRE_ISOLATED_DB=1 要求真跑/);
    expect(probeIsolatedPort).not.toHaveBeenCalled();
  });
});

registerIsolatedSuite(() => {
  let admin: DataSource | undefined;
  let db: DataSource;
  let single: DataSource;
  let created = false;
  let persistence: DocTransferPersistenceService;
  let pool1: DocTransferPersistenceService;
  let docs: DocService;
  let spaceId: string;
  const actor = { id: randomUUID(), type: ActorType.HUMAN, role: UserRole.EDITOR };
  const outsider = { id: randomUUID(), type: ActorType.HUMAN, role: UserRole.EDITOR };
  const runners = new Set<QueryRunner>();
  const renderer = {
    validateAndRender: jest.fn(async () => ({
      html: '<svg></svg>',
      meta: {
        engine: 'archify',
        rendererVersion: 'test',
        qualityProfile: 'standard',
        checks: [],
        composition: {},
        renderedAt: new Date().toISOString(),
        htmlBytes: 11,
        htmlSha256: 'a'.repeat(64),
      },
    })),
  };
  jest.setTimeout(300_000);

  /** Only external observation is stubbed; the real DocService/ORM/sections/versions are used. */
  function docService(source: DataSource): DocService {
    return new DocService(
      source.getRepository(Doc),
      source.getRepository(DocSection),
      source.getRepository(DocCategory),
      { create: (x: unknown) => x, save: jest.fn(async (x: unknown) => x) } as any,
      source.getRepository(DocSpace),
      source.getRepository(Board),
      source.getRepository(DocVersion),
      {
        create: jest.fn(async () => ({})),
        persist: jest.fn(async () => ({})),
        publish: jest.fn(),
      } as any,
      { recheckSpace: jest.fn(async () => ({})) } as any,
      source.getRepository(IdempotencyRecord),
      renderer as any,
      new HintDedupService(),
    );
  }
  /** Active identity/profile fixture, no production/auth credential input. */
  async function identity(id: string): Promise<void> {
    await db.getRepository(Actor).save({ id, type: ActorType.HUMAN, status: 'active' });
    await db
      .getRepository(User)
      .save({ id, username: `b1-${id}`, email: `${id}@test.invalid`, role: UserRole.EDITOR });
  }
  beforeAll(async () => {
    admin = new DataSource(isolatedOptions('postgres', true));
    await admin.initialize(); // Unavailable PG is a failure, never a skip.
    await temporaryDatabaseDDL(admin, 'CREATE');
    created = true;
    db = new DataSource(isolatedOptions(database));
    await db.initialize();
    expect((await db.runMigrations()).length).toBe(db.migrations.length);
    expect(await db.showMigrations()).toBe(false);
    await identity(actor.id);
    await identity(outsider.id);
    spaceId = (
      await db.getRepository(DocSpace).save({
        name: 'B1',
        slug: randomUUID(),
        creatorId: actor.id,
        settings: { visibility: Visibility.PRIVATE },
      })
    ).id;
    single = new DataSource(isolatedOptions(database, false, 1));
    await single.initialize();
    expect((single.driver as any).master.options.max).toBe(1);
    persistence = new DocTransferPersistenceService(db);
    pool1 = new DocTransferPersistenceService(single);
    docs = docService(single);
    console.info(
      `[B1 dedicated temporary database] ${database}; migrations=${db.migrations.length}; pool1=true`,
    );
  });
  afterAll(async () => {
    try {
      for (const runner of runners)
        if (!runner.isReleased) {
          if (runner.isTransactionActive) await runner.rollbackTransaction();
          await runner.release();
        }
      if (single?.isInitialized) await single.destroy();
      if (db?.isInitialized) await db.destroy();
      if (created && admin?.isInitialized) {
        await temporaryDatabaseDDL(admin, 'DROP');
        created = false;
        expect(
          await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [database]),
        ).toHaveLength(0);
      }
    } finally {
      if (admin?.isInitialized) await admin.destroy();
    }
  });

  it('revalidates current read/write permission before same-key submission replay', async () => {
    const target = await db.getRepository(DocSpace).save({
      name: 'Replay access',
      slug: randomUUID(),
      creatorId: actor.id,
      settings: { visibility: Visibility.PRIVATE },
    });
    await db
      .getRepository(DocSpaceMember)
      .save({ spaceId: target.id, actorId: outsider.id, role: 'editor' as any });
    const make = (kind: 'export' | 'import') => ({
      spaceId: target.id,
      actorId: outsider.id,
      kind,
      clientRequestId: randomUUID(),
      requestFingerprint: 'b'.repeat(64),
      storageOwner: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const exporting = make('export');
    const importing = make('import');
    const exported = await persistence.create(exporting);
    const imported = await persistence.create(importing);
    expect((await persistence.create(exporting)).id).toBe(exported.id);
    expect((await persistence.create(importing)).id).toBe(imported.id);
    await db.getRepository(DocSpaceMember).delete({ spaceId: target.id, actorId: outsider.id });
    await expect(persistence.create(exporting)).rejects.toMatchObject({ status: 403 });
    await expect(persistence.create(importing)).rejects.toMatchObject({ status: 403 });
    await db
      .getRepository(DocSpaceMember)
      .save({ spaceId: target.id, actorId: outsider.id, role: 'member' as any });
    expect((await persistence.create(exporting)).id).toBe(exported.id);
    await expect(persistence.create(importing)).rejects.toMatchObject({ status: 403 });
  });

  it.each([1, 2])(
    'imports legacy v%s implicit categories through upload/preview/confirm without altering existing curation',
    async (formatVersion) => {
      const directory = await mkdtemp(join(tmpdir(), 'transfer-b2-pg-'));
      try {
        const store = new DocTransferFileStore(directory, randomUUID());
        await store.initialize();
        const runtime = {
          store,
          limits: store.limits,
          codec: new DocSpaceArchiveCodec(store.limits),
          legacyPhysicalBytes: 32 * 1024 * 1024,
          legacyCompactBytes: 10 * 1024 * 1024,
          retentionMilliseconds: 60_000,
          origin: 'http://web.test',
          apiBaseUrl: 'http://api.test/api/v1',
        } as unknown as DocTransferRuntime;
        const target = await db.getRepository(DocSpace).save({
          name: 'Legacy category target',
          slug: randomUUID(),
          creatorId: actor.id,
          settings: { visibility: Visibility.PRIVATE },
        });
        const existing = await db.getRepository(DocCategory).save({
          spaceId: target.id,
          name: 'Existing',
          slug: 'curated-slug',
          description: 'curated description',
          sortOrder: 71,
        });
        const bySlug = await db.getRepository(DocCategory).save({
          spaceId: target.id,
          name: 'Architecture',
          slug: 'architecture',
          description: 'Preserve slug-matched curation',
          sortOrder: 82,
        });
        const spaces = Object.create(DocSpaceService.prototype) as DocSpaceService;
        const pipeline = new DocTransferPipeline(
          db,
          persistence,
          runtime,
          docs,
          spaces,
          {} as DocRouteService,
          {} as AttachmentService,
        );
        const service = new DocTransferService(db, persistence, runtime);
        const originalBody = '# Before\n\nOriginal paragraph';
        const bare = await docs.upsert(
          target.id,
          {
            path: 'bare.md',
            content: originalBody,
            title: 'Curated title',
            summary: 'Curated summary',
            docType: 'guide',
            tags: ['keep'],
          },
          actor,
        );
        await db.manager.update(Doc, bare.id, { categoryId: existing.id });
        const diagramBody = JSON.stringify(
          {
            schema_version: 1,
            diagram_type: 'architecture',
            meta: { title: 'Tiny' },
            components: [],
            connections: [],
          },
          null,
          2,
        );
        const diagram = await docs.upsert(
          target.id,
          {
            path: 'diagram.json',
            content: diagramBody,
            docType: 'diagram',
            title: 'Curated diagram',
          },
          actor,
        );
        const payload = Buffer.from(
          JSON.stringify({
            formatVersion,
            space: { name: 'Source' },
            docs: [
              {
                path: 'existing.md',
                title: 'Existing doc',
                content: '# Existing',
                category: 'Existing',
              },
              { path: 'new.md', title: 'New doc', content: '# New', category: 'New category' },
              { path: 'by-slug.md', content: '# Architecture', category: 'architecture' },
              { path: 'bare.md', content: originalBody },
              { path: 'diagram.json', content: diagramBody },
            ],
          }),
        );
        const uploading = await service.createImport(target.id, actor, {
          clientRequestId: randomUUID(),
          fileName: 'old.json',
          sizeBytes: payload.length,
        });
        await expect(
          service.uploadPart(target.id, uploading.id, 1, actor, Readable.from([payload])),
        ).rejects.toMatchObject({ status: 409 });
        await service.uploadPart(target.id, uploading.id, 0, actor, Readable.from([payload]));
        expect(
          (await service.uploadPart(target.id, uploading.id, 0, actor, Readable.from([payload])))
            .nextPart,
        ).toBe(1);
        await expect(
          service.uploadPart(target.id, uploading.id, 0, actor, Readable.from(['different'])),
        ).rejects.toMatchObject({ status: 409 });
        await service.completeUpload(target.id, uploading.id, actor);
        const validating = (await persistence.claim(store.storageIdentity))!;
        await pipeline.validate(
          validating,
          {
            jobId: validating.id,
            storageOwner: store.storageIdentity,
            token: validating.ownerToken!,
          },
          () => undefined,
        );
        const preview = await service.status(target.id, uploading.id, actor);
        expect(preview.preview?.sourceSpaceId).toBeNull();
        expect(preview.preview?.newDocuments).toBe(3);
        expect(await db.getRepository(Doc).countBy({ spaceId: target.id })).toBe(2);
        expect(await db.getRepository(DocCategory).countBy({ spaceId: target.id })).toBe(2);
        await service.confirm(target.id, uploading.id, actor);
        const importing = (await persistence.claim(store.storageIdentity))!;
        await pipeline.import(
          importing,
          {
            jobId: importing.id,
            storageOwner: store.storageIdentity,
            token: importing.ownerToken!,
          },
          () => undefined,
        );
        expect((await service.status(target.id, uploading.id, actor)).status).toBe('completed');
        expect(
          await db.getRepository(DocCategory).findOneByOrFail({ id: existing.id }),
        ).toMatchObject({
          slug: 'curated-slug',
          description: 'curated description',
          sortOrder: 71,
        });
        const added = await db
          .getRepository(DocCategory)
          .findOneByOrFail({ spaceId: target.id, name: 'New category' });
        expect(added.slug).toBe('new-category');
        expect(await db.getRepository(DocCategory).countBy({ spaceId: target.id })).toBe(3);
        expect(
          await db.getRepository(DocCategory).countBy({ spaceId: target.id, name: 'architecture' }),
        ).toBe(0);
        expect(
          await db.getRepository(DocCategory).findOneByOrFail({ id: bySlug.id }),
        ).toMatchObject({
          name: 'Architecture',
          slug: 'architecture',
          description: 'Preserve slug-matched curation',
          sortOrder: 82,
        });
        expect(
          (await db.getRepository(Doc).findOneByOrFail({ spaceId: target.id, path: 'by-slug.md' }))
            .categoryId,
        ).toBe(bySlug.id);
        expect(
          (await db.getRepository(Doc).findOneByOrFail({ spaceId: target.id, path: 'existing.md' }))
            .categoryId,
        ).toBe(existing.id);
        expect(
          (await db.getRepository(Doc).findOneByOrFail({ spaceId: target.id, path: 'new.md' }))
            .categoryId,
        ).toBe(added.id);
        const readBare = () => db.getRepository(Doc).findOneByOrFail({ id: bare.id });
        expect(await readBare()).toMatchObject({
          title: 'Curated title',
          summary: 'Curated summary',
          docType: 'guide',
          tags: ['keep'],
          categoryId: existing.id,
        });
        expect(await db.getRepository(DocVersion).countBy({ docId: bare.id })).toBe(1);
        expect(await db.getRepository(Doc).findOneByOrFail({ id: diagram.id })).toMatchObject({
          title: 'Curated diagram',
          docType: 'diagram',
          diagramType: 'architecture',
        });
        expect(await db.getRepository(DocVersion).countBy({ docId: diagram.id })).toBe(1);
        // A second legacy file changes only the body: title/summary derive anew, type/tags/category inherit.
        const changed = Buffer.from(
          JSON.stringify({
            formatVersion,
            space: { name: 'Source' },
            docs: [{ path: 'bare.md', content: '# After\n\nReplacement paragraph' }],
          }),
        );
        const next = await service.createImport(target.id, actor, {
          clientRequestId: randomUUID(),
          fileName: 'changed.json',
          sizeBytes: changed.length,
        });
        await service.uploadPart(target.id, next.id, 0, actor, Readable.from([changed]));
        await service.completeUpload(target.id, next.id, actor);
        const validatingNext = (await persistence.claim(store.storageIdentity))!;
        await pipeline.validate(
          validatingNext,
          {
            jobId: next.id,
            storageOwner: store.storageIdentity,
            token: validatingNext.ownerToken!,
          },
          () => undefined,
        );
        await service.confirm(target.id, next.id, actor);
        const importingNext = (await persistence.claim(store.storageIdentity))!;
        await pipeline.import(
          importingNext,
          { jobId: next.id, storageOwner: store.storageIdentity, token: importingNext.ownerToken! },
          () => undefined,
        );
        expect((await service.status(target.id, next.id, actor)).status).toBe('completed');
        expect(await readBare()).toMatchObject({
          title: 'After',
          summary: 'Replacement paragraph',
          docType: 'guide',
          tags: ['keep'],
          categoryId: existing.id,
        });
        expect(await db.getRepository(DocVersion).countBy({ docId: bare.id })).toBe(2);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  /** Create a test-confirmed import/existing phase item; pipeline validation itself belongs to B2. */
  async function job(
    owner = randomUUID(),
    kind: 'import' | 'export' = 'import',
    targetSpace = spaceId,
  ) {
    const row = await persistence.create({
      spaceId: targetSpace,
      actorId: actor.id,
      kind,
      clientRequestId: randomUUID(),
      requestFingerprint: 'a'.repeat(64),
      storageOwner: owner,
      expiresAt: new Date(Date.now() + 60_000),
      parameters: { confirmed: true },
    });
    if (kind === 'import')
      await db.manager.update(DocSpaceTransfer, row.id, { status: 'queued', phase: 'documents' });
    return row;
  }
  /** Own a fresh import job and stable document item, without storing body bytes in PG. */
  async function fixture(phase: DocSpaceTransferPhase = 'documents') {
    const queued = await job();
    const running = await persistence.claim(queued.storageOwner);
    expect(running?.id).toBe(queued.id);
    const itemKey = randomUUID();
    const item = await db
      .getRepository(DocSpaceTransferItem)
      .save({ jobId: queued.id, phase, itemKey });
    const lease: DocTransferLease = {
      jobId: queued.id,
      storageOwner: queued.storageOwner,
      token: running!.ownerToken!,
    };
    return { lease, item, itemKey };
  }
  /** Retire a fixture so the target-space exclusion remains explicit between independent cases. */
  async function retire(jobId: string) {
    await db.manager.update(DocSpaceTransfer, jobId, { status: 'completed' });
  }
  /** Complete nullable curation/frozen target map. */
  function context(
    manager: any,
    pathId: string = randomUUID(),
    existing: Doc | null = null,
  ): TransferDocContext {
    return {
      manager,
      expectedId: existing?.id ?? null,
      expectedContentHash: existing?.contentHash ?? null,
      expectedCurationFingerprint: existing ? transferDocCurationFingerprint(existing) : null,
      preferredNewId: pathId,
      curation: {
        title: 'Restored',
        summary: null,
        docType: null,
        tags: ['exact'],
        categoryId: null,
      },
    };
  }

  it('stable actor/client intent replays and changed intent conflicts', async () => {
    const key = randomUUID();
    const input = {
      spaceId,
      actorId: actor.id,
      kind: 'export' as const,
      clientRequestId: key,
      requestFingerprint: 'a'.repeat(64),
      storageOwner: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    };
    const [one, two] = await Promise.all([persistence.create(input), persistence.create(input)]);
    expect(two.id).toBe(one.id);
    await expect(
      persistence.create({ ...input, requestFingerprint: 'b'.repeat(64) }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('simultaneous claims cannot own two jobs on one storage owner', async () => {
    const owner = randomUUID();
    await job(owner, 'export');
    await job(owner, 'export');
    const claimed = await Promise.all([persistence.claim(owner), persistence.claim(owner)]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    expect(
      await db.manager.countBy(DocSpaceTransfer, { storageOwner: owner, status: 'running' }),
    ).toBe(1);
  });

  it('expired running row locked by another transaction blocks queued claim, then recovers that row first', async () => {
    const owner = randomUUID();
    const first = await job(owner, 'export');
    const second = await job(owner, 'export');
    const original = await persistence.claim(owner);
    expect(original!.id).toBe(first.id);
    await db.query(
      "UPDATE doc_space_transfers SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [first.id],
    );
    const runner = db.createQueryRunner();
    runners.add(runner);
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query('SELECT id FROM doc_space_transfers WHERE id=$1 FOR UPDATE', [first.id]);
      expect(await persistence.claim(owner)).toBeNull();
      expect((await db.manager.findOneByOrFail(DocSpaceTransfer, { id: second.id })).status).toBe(
        'queued',
      );
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    const recovered = await persistence.claim(owner);
    expect(recovered!.id).toBe(first.id);
    expect(recovered!.ownerToken).not.toBe(original!.ownerToken);
    expect(recovered!.attempt).toBe(2);
    expect(
      await persistence.heartbeat({
        jobId: first.id,
        storageOwner: owner,
        token: original!.ownerToken!,
      }),
    ).toBe(false);
    expect(
      await persistence.heartbeat({
        jobId: first.id,
        storageOwner: owner,
        token: recovered!.ownerToken!,
      }),
    ).toBe(true);
  });

  it('heartbeat committing between expired probe and row lock cannot be stolen', async () => {
    const owner = randomUUID();
    const first = await job(owner, 'export');
    await job(owner, 'export');
    const original = await persistence.claim(owner);
    await db.query(
      "UPDATE doc_space_transfers SET lease_expires_at=clock_timestamp()+interval '100 milliseconds' WHERE id=$1",
      [first.id],
    );
    const heartbeat = db.createQueryRunner();
    runners.add(heartbeat);
    await heartbeat.connect();
    await heartbeat.startTransaction();
    await heartbeat.query(
      "UPDATE doc_space_transfers SET lease_expires_at=clock_timestamp()+interval '1 minute' WHERE id=$1 AND lease_expires_at > clock_timestamp()",
      [first.id],
    );
    await db.query('SELECT pg_sleep(0.15)');
    let notifyProbe!: () => void;
    let releaseProbe!: () => void;
    const probed = new Promise<void>((resolve) => {
      notifyProbe = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const originalRunner = db.createQueryRunner.bind(db);
    const spy = jest.spyOn(db, 'createQueryRunner').mockImplementation((mode) => {
      const runner = originalRunner(mode);
      const query = runner.query.bind(runner);
      runner.query = (async (...args: any[]) => {
        const result = await (query as any)(...args);
        if (
          typeof args[0] === 'string' &&
          args[0].includes('SELECT id,lease_expires_at > clock_timestamp() AS live')
        ) {
          notifyProbe();
          await released;
        }
        return result;
      }) as any;
      return runner;
    });
    try {
      const pending = persistence.claim(owner);
      await probed;
      await heartbeat.commitTransaction();
      releaseProbe();
      expect(await pending).toBeNull();
      expect(
        (await db.manager.findOneByOrFail(DocSpaceTransfer, { id: first.id })).ownerToken,
      ).toBe(original!.ownerToken);
    } finally {
      releaseProbe();
      spy.mockRestore();
      if (heartbeat.isTransactionActive) await heartbeat.rollbackTransaction();
      await heartbeat.release();
    }
  });

  it('partial unique target-space exclusion holds across independent storage owners', async () => {
    const first = await job();
    const second = await job();
    const claimed = await Promise.all([
      persistence.claim(first.storageOwner),
      persistence.claim(second.storageOwner),
    ]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    for (const row of claimed) if (row) await retire(row.id);
  });

  it('pool1 actual DocService write, idempotency and receipt commit on one connection; crash replay does not rewrite', async () => {
    const { lease, itemKey, item } = await fixture();
    const path = `${randomUUID()}.md`;
    const id = randomUUID();
    const start = sql.length;
    const write = jest.fn(async (manager, parent) => {
      const result = await docs.upsertForTransfer(
        spaceId,
        { path, content: '# Final body\n\nready' },
        actor,
        {
          ...context(manager, id),
          idempotencyKey: transferIdempotencyKey(spaceId, parent.id, 'documents', itemKey),
        },
      );
      return { ...result };
    });
    const first = await pool1.applyItem(lease, 'documents', itemKey, write);
    expect(first.result.id).toBe(id);
    expect(first.replayed).toBe(false);
    expect((await db.manager.findOneByOrFail(DocSpaceTransferItem, { id: item.id })).status).toBe(
      'succeeded',
    );
    const replay = await pool1.applyItem(lease, 'documents', itemKey, write);
    expect(replay.replayed).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await db.manager.countBy(DocVersion, { docId: id })).toBe(1);
    const evidence = sql
      .slice(start)
      .filter((row) =>
        /INSERT INTO "docs"|INSERT INTO "doc_sections"|INSERT INTO "doc_versions"|INSERT INTO "idempotency_records"|UPDATE "doc_space_transfer_items"/.test(
          row.query,
        ),
      );
    expect(evidence.length).toBeGreaterThanOrEqual(5);
    expect(new Set(evidence.map((row) => row.pid)).size).toBe(1);
    expect(evidence.every((row) => row.active && row.depth === 1)).toBe(true);
    await retire(lease.jobId);
  });

  it('rollback after actual doc mutation rolls back sections/versions/receipt; retry creates one version', async () => {
    const { lease, itemKey, item } = await fixture();
    const path = `${randomUUID()}.md`;
    const id = randomUUID();
    const mutate = async (manager: any) =>
      docs.upsertForTransfer(spaceId, { path, content: '# Atomic' }, actor, context(manager, id));
    await expect(
      pool1.applyItem(lease, 'documents', itemKey, async (manager) => {
        await mutate(manager);
        throw new Error('injected crash before receipt');
      }),
    ).rejects.toThrow('injected crash');
    expect(await db.manager.countBy(Doc, { id })).toBe(0);
    expect(await db.manager.countBy(DocVersion, { docId: id })).toBe(0);
    expect((await db.manager.findOneByOrFail(DocSpaceTransferItem, { id: item.id })).status).toBe(
      'pending',
    );
    await pool1.applyItem(lease, 'documents', itemKey, async (manager) => ({
      ...(await mutate(manager)),
    }));
    expect(await db.manager.countBy(DocVersion, { docId: id })).toBe(1);
    await retire(lease.jobId);
  });

  it('lost token is rejected before entering the real writer', async () => {
    const { lease, itemKey } = await fixture();
    await db.manager.update(DocSpaceTransfer, lease.jobId, { ownerToken: randomUUID() });
    const write = jest.fn();
    await expect(pool1.applyItem(lease, 'documents', itemKey, write)).rejects.toMatchObject({
      status: 409,
    });
    expect(write).not.toHaveBeenCalled();
    await retire(lease.jobId);
  });

  it('expired lease is rejected before any business mutation', async () => {
    const { lease, itemKey } = await fixture();
    await db.query(
      "UPDATE doc_space_transfers SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [lease.jobId],
    );
    const write = jest.fn();
    await expect(pool1.applyItem(lease, 'documents', itemKey, write)).rejects.toMatchObject({
      status: 409,
    });
    expect(write).not.toHaveBeenCalled();
    await retire(lease.jobId);
  });

  it('metadata-only equal body restores explicit null/title/tags/category without version/rechunk', async () => {
    const body = '# Curation';
    const path = `${randomUUID()}.md`;
    const initial = await docs.upsert(
      spaceId,
      {
        path,
        content: body,
        title: 'Old',
        summary: 'Old',
        docType: 'guide',
        tags: ['old'],
        category: 'Old category',
      },
      actor,
    );
    const before = await db.manager.findOneByOrFail(Doc, { id: initial.id });
    const sections = await db.manager.findBy(DocSection, { docId: initial.id });
    const { lease, itemKey } = await fixture();
    await pool1.applyItem(lease, 'documents', itemKey, async (manager) => ({
      ...(await docs.upsertForTransfer(
        spaceId,
        { path, content: body },
        actor,
        context(manager, initial.id, before),
      )),
    }));
    const after = await db.manager.findOneByOrFail(Doc, { id: initial.id });
    expect(after).toMatchObject({
      title: 'Restored',
      summary: null,
      docType: null,
      categoryId: null,
      tags: ['exact'],
    });
    expect(after.diagramType).toBeNull();
    expect(await db.manager.countBy(DocVersion, { docId: initial.id })).toBe(1);
    expect((await db.manager.findBy(DocSection, { docId: initial.id })).map((x) => x.id)).toEqual(
      sections.map((x) => x.id),
    );
    await retire(lease.jobId);
  });

  it.each(['path', 'curation'] as const)(
    'frozen %s race is explicit 409 with no success receipt',
    async (race) => {
      const path = `${randomUUID()}.md`;
      let before: Doc | null = null;
      if (race === 'curation') {
        const result = await docs.upsert(spaceId, { path, content: '# Before' }, actor);
        before = await db.manager.findOneByOrFail(Doc, { id: result.id });
      }
      const { lease, itemKey, item } = await fixture();
      if (before) await db.manager.update(Doc, before.id, { title: 'Concurrent title' });
      else await docs.upsert(spaceId, { path, content: '# Concurrent path' }, actor);
      await expect(
        pool1.applyItem(lease, 'documents', itemKey, async (manager) => ({
          ...(await docs.upsertForTransfer(
            spaceId,
            { path, content: '# Restore' },
            actor,
            context(manager, randomUUID(), before),
          )),
        })),
      ).rejects.toMatchObject({ status: 409 });
      expect((await db.manager.findOneByOrFail(DocSpaceTransferItem, { id: item.id })).status).toBe(
        'pending',
      );
      await retire(lease.jobId);
    },
  );

  it('diagram conversion uses render/rebuild and explicit null conversion clears all rendered columns', async () => {
    const path = `${randomUUID()}.json`;
    const content = JSON.stringify(
      {
        schema_version: 1,
        diagram_type: 'architecture',
        meta: { title: 'Tiny' },
        components: [],
        connections: [],
      },
      null,
      2,
    );
    const { lease, itemKey } = await fixture();
    const id = randomUUID();
    await pool1.applyItem(lease, 'documents', itemKey, async (manager) => ({
      ...(await docs.upsertForTransfer(spaceId, { path, content }, actor, {
        ...context(manager, id),
        curation: { ...context(manager).curation, docType: 'diagram' },
      })),
    }));
    await retire(lease.jobId);
    // renderedHtml is select:false: inspect the real stored snapshot explicitly.
    const loadStoredDiagram = () =>
      db
        .getRepository(Doc)
        .createQueryBuilder('d')
        .addSelect('d.renderedHtml')
        .where('d.id=:id', { id })
        .getOneOrFail();
    const before = await loadStoredDiagram();
    expect(before.diagramType).toBe('architecture');
    expect(before.renderedHtml).toBe('<svg></svg>');
    const count = await db.manager.countBy(DocVersion, { docId: id });
    const next = await fixture();
    await pool1.applyItem(next.lease, 'documents', next.itemKey, async (manager) => ({
      ...(await docs.upsertForTransfer(
        spaceId,
        { path, content },
        actor,
        context(manager, id, before),
      )),
    }));
    expect(await loadStoredDiagram()).toMatchObject({
      docType: null,
      diagramType: null,
      renderedHtml: null,
      renderMeta: null,
    });
    expect(await db.manager.countBy(DocVersion, { docId: id })).toBe(count);
    await retire(next.lease.jobId);
  });

  it('current member revocation prevents future item writes, preserving previous successes', async () => {
    const { lease, itemKey } = await fixture();
    await db.manager.update(DocSpace, spaceId, { creatorId: outsider.id });
    await expect(pool1.applyItem(lease, 'documents', itemKey, jest.fn())).rejects.toMatchObject({
      status: 403,
    });
    await db.manager.update(DocSpace, spaceId, { creatorId: actor.id });
    await retire(lease.jobId);
  });

  it('editor may write but overwrite requires creator-equivalent; revoked creator cannot apply meta', async () => {
    await db.getRepository(DocSpaceMember).save({ spaceId, actorId: outsider.id, role: 'editor' });
    await single.transaction(async (manager) => {
      expect((await assertTransferAccess(manager, spaceId, outsider.id, 'write')).actor.id).toBe(
        outsider.id,
      );
      await expect(
        assertTransferAccess(manager, spaceId, outsider.id, 'overwrite'),
      ).rejects.toMatchObject({ status: 403 });
    });
    const { lease, itemKey } = await fixture('space_meta');
    await db.manager.update(DocSpaceTransfer, lease.jobId, {
      parameters: { confirmed: true, overwriteSpaceMeta: true },
    });
    await db.manager.update(DocSpace, spaceId, { creatorId: outsider.id });
    await db.getRepository(DocSpaceMember).save({ spaceId, actorId: actor.id, role: 'editor' });
    const work = jest.fn();
    await expect(pool1.applyItem(lease, 'space_meta', itemKey, work)).rejects.toMatchObject({
      status: 403,
    });
    expect(work).not.toHaveBeenCalled();
    await db.manager.update(DocSpace, spaceId, { creatorId: actor.id });
    await retire(lease.jobId);
  });

  it('attachment metadata, binding and item receipts use the same pool1 transaction', async () => {
    const service = Object.create(AttachmentService.prototype) as AttachmentService;
    (service as any).storage = { getBucket: () => 'b1-test-staged-objects' };
    const doc = await docs.upsert(
      spaceId,
      { path: `${randomUUID()}.md`, content: '# Attachment owner' },
      actor,
    );
    const first = await fixture('attachments');
    const begin = sql.length;
    // File byte identity is exercised by attachment-transfer.spec.ts; this case isolates actual PG metadata atomicity.
    const committed = await pool1.applyItem(first.lease, 'attachments', first.itemKey, (manager) =>
      service.commitTransferFile(manager, {
        spaceId,
        actorId: actor.id,
        resolvedDocId: doc.id,
        excludedRowIds: new Set(),
        prepared: {
          objectKey: `${randomUUID()}.bin`,
          originalName: 'tiny.bin',
          mimeType: 'application/octet-stream',
          clientMimeType: null,
          sizeBytes: 3,
          sha256: 'b'.repeat(64),
        },
      }),
    );
    expect(
      (await db.manager.findOneByOrFail(Attachment, { id: committed.result.id })).docId,
    ).toBeNull();
    const statements = sql
      .slice(begin)
      .filter((row) =>
        /INSERT INTO "attachments"|UPDATE "doc_space_transfer_items"/.test(row.query),
      );
    expect(statements).toHaveLength(2);
    expect(new Set(statements.map((row) => row.pid)).size).toBe(1);
    expect(statements.every((row) => row.active && row.depth === 1)).toBe(true);
    await retire(first.lease.jobId);
    const next = await fixture('bind_attachments');
    await pool1.applyItem(next.lease, 'bind_attachments', next.itemKey, (manager) =>
      service.bindTransferFile(manager, {
        spaceId,
        actorId: actor.id,
        attachmentId: committed.result.id,
        docId: doc.id,
      }),
    );
    expect(await db.manager.findOneByOrFail(Attachment, { id: committed.result.id })).toMatchObject(
      {
        docId: doc.id,
        expiresAt: null,
      },
    );
    await retire(next.lease.jobId);
  });

  it('space meta restore keeps target identity/bindings and normalizes imported settings', async () => {
    const service = Object.create(DocSpaceService.prototype) as DocSpaceService;
    (service as any).logger = { warn: jest.fn() };
    const before = await db.manager.findOneByOrFail(DocSpace, { id: spaceId });
    const { lease, itemKey } = await fixture('space_meta');
    await pool1.applyItem(lease, 'space_meta', itemKey, (manager) =>
      service.restoreTransferMeta(manager, spaceId, actor.id, {
        name: 'Restored B1',
        description: null,
        visibility: Visibility.PRIVATE,
        settings: { docTypes: ['note', 42], hintToggles: { tags: true, unknown: true } },
      }),
    );
    const after = await db.manager.findOneByOrFail(DocSpace, { id: spaceId });
    expect(after).toMatchObject({
      id: before.id,
      slug: before.slug,
      creatorId: before.creatorId,
      topicId: before.topicId,
      boardId: before.boardId,
      description: null,
    });
    expect(after.settings.docTypes).toEqual(['note']);
    expect(after.settings.hintToggles).toEqual({ tags: true });
    await retire(lease.jobId);
  });

  it('category helper preserves the stored legacy empty slug in the same receipt transaction', async () => {
    const service = Object.create(DocSpaceService.prototype) as DocSpaceService;
    const { lease, itemKey } = await fixture('categories');
    const name = `历史分类-${randomUUID()}`;
    const result = await pool1.applyItem(lease, 'categories', itemKey, (manager) =>
      service.restoreTransferCategory(manager, spaceId, actor.id, {
        name,
        slug: '',
        description: null,
        sortOrder: 3,
      }),
    );
    expect(await db.manager.findOneByOrFail(DocCategory, { id: result.result.id })).toMatchObject({
      name,
      slug: '',
      description: null,
      sortOrder: 3,
    });
    await retire(lease.jobId);
  });
});
