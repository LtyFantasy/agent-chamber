/**
 * 钉子用例共享装配（批次 0 第 6 项）：迁移链临时库生命周期。
 *
 * 装配范式取自 test/doc-search-prefilter.e2e-spec.ts（同一 TEST_DB_* 约定 +
 * 克隆 `AppDataSource.options` 唯一 schema/连接事实源 + runMigrations 全链 +
 * afterAll 先断临时库再 DROP FORCE）；与 prefilter 内联实现的差异：抽成共享
 * helper 供 pending 各文件复用，且临时库名带 `pid + Date.now()` 双重防撞
 * （同进程同 tag 重复建库/并发套件不撞名）。
 *
 * 降级纪律（B0903 起，取代旧的「PG 不可达 ⇒ `available=false` 逐用例 return」）：
 *   - **能不能跑**由 {@link describeTempDb} 在**收集期**决定（复用 globalSetup 落盘的
 *     探针结果，与 `describeDb` 同源同语义）——不可用时整支套件计进 `Tests: … skipped`；
 *   - **建库/迁移/连接失败一律抛错**，不降级：建库失败 = 角色缺 CREATEDB，静默跳过
 *     等于门禁消失；而「不可达」本应已在收集期被 skip 掉，走到这里仍不可达只可能是
 *     收集后环境掉了——那必须红，不能把「机制没跑起来」记成「环境没库」；
 *   - **失败路径自清理**：`CREATE DATABASE` 成功之后的任何失败（initialize / 迁移）先
 *     DROP 临时库并断开连接、再抛错。工厂抛错时调用方的 `handle = await create…` 不会
 *     赋值，它的 `afterAll` 只能拿到 `undefined` —— 回收只能由本函数自己完成（P2-1）。
 *
 * 本文件自身不是用例（无 describe/it），`*.pending.ts` 命名使其不被任何 jest 套件
 * 发现；批次 1 激活时随用例文件一并保留。
 */
import { DataSource, type DataSourceOptions } from 'typeorm';
import { AppDataSource } from '../../src/database/data-source';
import { DB_CONFIG, MAINTENANCE_DB_NAME } from '../db-config';
import { describeDb } from '../require-db.guard';

/**
 * 临时库句柄：只有「建库 + 迁移全链都成功」才存在。
 *
 * 为什么不再有 `available` 字段：它曾是「PG 不可达 ⇒ false ⇒ 每个 it 首行早退」的载体，
 * 而早退的 it 会被 Jest 计为 **passed**（零断言却报绿，B0903 卡 182f7fc7）。现在
 * 「不可用」只有两个出口：收集期 skip（{@link describeTempDb}）或建库期 throw，两者都
 * 在报告里看得见，句柄因此不需要承载「可用性」这个状态。
 */
export interface TempDbHandle {
  db: DataSource;
}

/** 内部状态（destroy 需要维护连接与临时库名） */
interface TempDbState {
  adminDs: DataSource;
  tempDbName: string;
}

const states = new WeakMap<TempDbHandle, TempDbState>();

/**
 * 本套件该不该跑（收集期一次性决定）。
 *
 * 为什么是**委托**给 `describeDb` 而不是自己再判一遍三态：判定序（gate off → skip；
 * 探针明确不可用 → skip；探针无法确认 → **跑**，红了比假绿好）只在 guard 里维护一份，
 * 两处各写一份必然漂移。这里包一层只为把「自建迁移链临时库」这层语义与上面的降级纪律
 * 挂在同一个 Import 出处上（这些套件本来就从本文件取装配）。
 *
 * @param name 套件名（原样保留，skip 时由 `describeDb` 追加理由）
 * @param spec 套件体（skip 时 Jest 不执行它，`beforeAll` 不会注册，也就不会建库）
 */
export function describeTempDb(name: string, spec: () => void): void {
  describeDb(name, spec);
}

/**
 * 建迁移链临时库并跑全链迁移。
 *
 * @param tag 临时库名后缀（建议用文件名语义，防并发冲突自带 pid）
 * @returns 句柄（`db` 恒为非空连接）
 * @throws PG 不可达 / 建库失败 / 迁移失败 —— **一律抛错不降级**（见文件头降级纪律）
 */
export async function createMigrationChainTempDb(tag: string): Promise<TempDbHandle> {
  // pid + Date.now(base36) 双重防撞：同进程同 tag 重复建库（beforeAll 重入/套件并发）不撞名
  const tempDbName = `test_search_pending_${tag}_${process.pid}_${Date.now().toString(36)}`;

  const adminDs = new DataSource({
    ...(AppDataSource.options as DataSourceOptions),
    name: `search-pending-admin-${tag}`,
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    username: DB_CONFIG.username,
    password: DB_CONFIG.password,
    database: MAINTENANCE_DB_NAME,
    entities: [],
    migrations: [],
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    logging: false,
  } as DataSourceOptions);

  try {
    await adminDs.initialize();
  } catch (err) {
    // 收集期本该已 skip（describeTempDb）⇒ 走到这里 = 探针之后环境掉了，必须红
    const e = err as NodeJS.ErrnoException;
    throw new Error(
      `[search-pending] PG 不可达，套件无法执行：${e.message}\n` +
        `  目标: ${DB_CONFIG.host}:${DB_CONFIG.port}/${MAINTENANCE_DB_NAME} (user=${DB_CONFIG.username})\n` +
        '  本套件在收集期已按 globalSetup 探针结果判定过可用性（describeTempDb）；' +
        '此处仍连不上说明探针之后环境发生变化——请检查 PG 后重跑，本套件不会静默跳过。',
    );
  }

  // 建库失败**不降级跳过**：PG 可达却建不出库 = 角色缺 CREATEDB，静默跳过等于门禁消失
  try {
    await adminDs.query(`CREATE DATABASE "${tempDbName}"`);
  } catch (err) {
    await adminDs.destroy();
    throw new Error(
      `[search-pending] 无法创建临时库 "${tempDbName}"：${(err as Error).message}\n` +
        '本套件要求连接角色具备 CREATEDB 权限（本地 docker-compose 的 chamber 角色满足）。',
    );
  }

  const db = new DataSource({
    ...(AppDataSource.options as DataSourceOptions),
    name: `search-pending-temp-${tag}`,
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    username: DB_CONFIG.username,
    password: DB_CONFIG.password,
    database: tempDbName,
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    logging: false,
  } as DataSourceOptions);

  // 注册必须落在 **CREATE DATABASE 成功之后、initialize() 之前**（P2-1）：
  //   - 建库之前注册没有意义（此时还没有库可回收）；
  //   - 放到 initialize()/runMigrations() 之后注册，则失败路径上 `states` 查不到
  //     adminDs 与库名 ⇒ 临时库永久残留、两个连接池都不销毁（相对 2743217e 是回收回退）。
  // DataSource 构造本身不连库，故此处 `db` 尚未 initialize 也可安全注册。
  const handle: TempDbHandle = { db };
  states.set(handle, { adminDs, tempDbName });

  try {
    await db.initialize();
    // 迁移失败不吞掉：临时库没有全链 schema，后续每条断言都会以「表不存在」红掉——
    // 不如在源头给出一次明确的失败。
    await db.runMigrations();
  } catch (err) {
    // 自清理后再抛（P2-1）：临时库是**本次调用**的产物，不能指望调用方 afterAll 兜底——
    // 本函数抛错时调用方的 `handle = await createMigrationChainTempDb(…)` 不会完成赋值，
    // 它的 afterAll 只能拿到 undefined（实测：残留 test_search_pending_* + 两个连接池）。
    // 这里就地 DROP DATABASE … WITH (FORCE) 并断开 db / adminDs；`db.isInitialized === false`
    // 时跳过 db.destroy()，DROP 的 FORCE 会连带清掉半开连接。
    try {
      await destroyMigrationChainTempDb(handle);
    } catch (cleanupErr) {
      // 不吞清理失败，也不让它盖掉根因：两条信息一起抛
      throw new Error(
        `${(err as Error).message}\n` +
          `[search-pending] 且临时库 "${tempDbName}" 回收失败（可能需手工 DROP）：${(cleanupErr as Error).message}`,
      );
    }
    throw err instanceof Error ? err : new Error(String(err));
  }

  return handle;
}

/**
 * 销毁句柄：先断临时库连接（否则 DROP 被活动连接挡住）→ DROP DATABASE (FORCE) →
 * 断维护连接；try/finally 串起来保证「测试红了也要 drop」。
 *
 * @param handle `beforeAll` 建库失败时为 `undefined`（该处已抛错，afterAll 仍会执行）——
 *   此时无事可做，安静返回，避免用一个 `TypeError` 把真正的建库失败盖在报告里
 */
export async function destroyMigrationChainTempDb(handle: TempDbHandle | undefined): Promise<void> {
  if (!handle) return;
  const state = states.get(handle);
  try {
    if (handle.db.isInitialized) await handle.db.destroy();
  } finally {
    try {
      if (state?.adminDs.isInitialized) {
        await state.adminDs.query(`DROP DATABASE IF EXISTS "${state.tempDbName}" WITH (FORCE)`);
      }
    } finally {
      if (state?.adminDs.isInitialized) await state.adminDs.destroy();
    }
  }
}
