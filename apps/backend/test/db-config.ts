/**
 * e2e 连接参数的**唯一事实源**（B0302）
 *
 * 为什么单独成文件，而不是继续挂在 `require-db.guard.ts` 上：
 *   - guard 的身份是 Jest `globalSetup`（进程级前置门，见该文件头），它的职责是「机制」；
 *     连接参数是「数据」。让 50+ 支套件为了拿一段常量去 import 一个 globalSetup 模块，
 *     会把「门的实现」扩散成「配置出口」——以后动门的人得先确认没有套件依赖它的副作用。
 *   - 检查脚本 `scripts/check-test-db-single-source.mjs` 需要一个**可指认的正本文件**：
 *     单文件白名单比「guard 里那段算正本」更容易机器判定，review 时也能一句话说清边界。
 *   - guard 仍 `export { DB_CONFIG }`（重导出），既有 import 路径不破，迁移面为零。
 *
 * 纪律（由上面的检查脚本强制执行）：
 *   1. 本文件是 `apps/backend/test/**` 下**唯一**允许读 `process.env.TEST_DB_*` 的地方；
 *   2. 其它测试文件一律 `import { DB_CONFIG } from './db-config'`，禁止各自抄默认值——
 *      默认值/回退写法各写一遍的代价是真实的：三支套件曾写 `Number(process.env.TEST_DB_PORT)`
 *      漏掉 `?? 8744`，`Number(undefined) === NaN` 让 pg 回落 5432，日志与门自相矛盾（M21）。
 *   3. 新增旋钮只在这里加：默认值与回退规则只有这一份，加一处即全员生效。
 */

/**
 * e2e 连接参数（pg 原生客户端与 TypeORM `DataSource` 共用的 5 键）。
 *
 * 刻意不带 `ssl` / `timezone` / `extra` 等额外选项：本仓 59 处本地定义在 B0302 迁移时
 * 逐个核对过，键集全部等于这 5 个（核对基线见 mission M29 报告）。给某个套件加额外选项
 * 就地覆写它自己的 `DataSource` 构造，不要改这里——否则会静默改变所有套件的连接行为。
 */
export interface DbConfig {
  /** 主机名（`TEST_DB_HOST`，默认 `127.0.0.1`） */
  host: string;
  /** 端口（`TEST_DB_PORT`，默认 `8744`）；`Number(...)` 让空串暴露成 0 而不是 `NaN` 静默回落 5432 */
  port: number;
  /** 用户名（`TEST_DB_USERNAME`，默认 `chamber`） */
  username: string;
  /** 密码（`TEST_DB_PASSWORD`，默认 `chamber_password`） */
  password: string;
  /** 库名（`TEST_DB_DATABASE`，默认 `agent_chamber`） */
  database: string;
}

/**
 * `TEST_DB_*` 的**原始**环境值（不填默认值），给「必须确认操作员显式设置过」的套件用。
 *
 * 为什么要有这个视图：`docspace-transfer-persistence` 是一条 fail-closed 的隔离库守卫——
 * 它必须先证明环境变量**是操作员显式给的**（缺一个就抛错），再拿值去连。只看
 * {@link DB_CONFIG} 分不出「显式设置」与「吃了默认值」，所以它需要原始值。
 * 把原始值也放在正本里，测试文件就不必自己去摸 `process.env`（那正是本 mission 消灭的东西）。
 */
export const DB_ENV = {
  host: process.env.TEST_DB_HOST,
  port: process.env.TEST_DB_PORT,
  username: process.env.TEST_DB_USERNAME,
  password: process.env.TEST_DB_PASSWORD,
  database: process.env.TEST_DB_DATABASE,
  /** 维护库名旋钮（`CREATE/DROP DATABASE` 的落点）；未设时由 {@link MAINTENANCE_DB_NAME} 兜 `postgres` */
  maintenanceDatabase: process.env.TEST_DB_MAINTENANCE_DATABASE,
} as const;

/** `TEST_DB_*` 原始值的形状 */
export type DbEnv = typeof DB_ENV;

/** 原始值的键名（`maintenanceDatabase` 之外的四键用于「显式性」检查） */
export type DbEnvKey = keyof DbEnv;

/**
 * e2e 连接参数（解析后）。**唯一**的默认值定义处。
 *
 * 类型是 `Readonly<DbConfig>` 且对象被 `Object.freeze`：B0302 之后 59 支套件共享**同一个
 * 引用**（改造前各持一份，改了也互不影响）。不冻住的话，任何一处 `DB_CONFIG.port = …`
 * 都会静默改写全仓其它套件的连接目标——这是重构新引入的耦合面，就地锁掉。
 *
 * ⚠️ 空串不是「未设」：`TEST_DB_PORT=` 时 `?? 8744` 不生效，`Number('') === 0` → 连 0 端口。
 * 要么不写这个键，要么写真实端口（`.env.example` 同样登记了这条陷阱）。
 */
export const DB_CONFIG: Readonly<DbConfig> = Object.freeze({
  host: DB_ENV.host ?? '127.0.0.1',
  port: Number(DB_ENV.port ?? 8744),
  username: DB_ENV.username ?? 'chamber',
  password: DB_ENV.password ?? 'chamber_password',
  database: DB_ENV.database ?? 'agent_chamber',
});

/**
 * 维护库名（`CREATE/DROP DATABASE` 的落点）。
 *
 * 为什么默认 `postgres` 而不是 {@link DB_CONFIG.database}：建库/删库必须连一个**不随后续
 * DROP 消失**的库；连目标库自己去删自己会撞「活动连接」错误。
 */
export const MAINTENANCE_DB_NAME = DB_ENV.maintenanceDatabase ?? 'postgres';

/**
 * 连接目标的人类可读形式（`host:port/db (user=…)`）。
 *
 * 抽成函数是为了让「注入配置的测试」也能得到与 globalSetup 同源的同一种文案，
 * 避免门与套件两处各拼一份、日志对不上。
 */
export function dbTargetOf(config: DbConfig): string {
  return `${config.host}:${config.port}/${config.database} (user=${config.username})`;
}

/** 默认连接目标（与 {@link DB_CONFIG} 同源） */
export const DB_TARGET = dbTargetOf(DB_CONFIG);
