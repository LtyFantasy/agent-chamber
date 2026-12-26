/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 生产运行时 TypeORM 装配断言：连接选项（尤其连接级会话默认值 `extra`）**确实**
 *     被装配进 `app.module.ts` 的 `TypeOrmModule.forRoot`
 *
 * [代码职责]
 *   - 断言 `buildTypeOrmOptions()` 的返回形状：`extra` 与 `PG_CONNECTION_EXTRA` **同源**、
 *     其余键保持既有语义、`migrations` glob 指向真实存在的目录
 *
 * [权威文档]
 *   - 主文档: src/database/typeorm-options.ts — [关键不变量] 与工厂 rationale
 *   - 补充: src/database/pg-session-defaults.ts — 阈值取值与连接级下发论证
 *
 * [关键不变量]
 *   - **删掉 `extra: PG_CONNECTION_EXTRA` 那一行，本套件必须响亮地红**：这是本文件存在的
 *     唯一理由（`extra` 缺失的症状是「检索静默少召回」，无任何报错可依赖）。
 *   - 断言对象必须是**工厂返回值**（= 真正交给 forRoot 的那份），不是常量本身——
 *     「常量断言常量」守不住装配旁路（见 typeorm-options.ts 的 PGCONN-FACTORY-BYPASS）。
 *   - `extra` 的期望值用**全等**（`toEqual` + 精确键集合），不用 `toContain`：后者放得过
 *     「同一 GUC 被追加第二次、后者覆盖前者」这类漂移。`extra.max` 另有一条反向守卫
 *     （`max` 会覆盖顶层 `poolSize`）。
 *
 * [关联代码]
 *   - src/database/typeorm-options.ts — 被断言的工厂
 *   - src/database/pg-session-defaults.ts — `extra` 的期望值来源
 *   - src/app.module.ts — 真实装配点（`TypeOrmModule.forRoot(buildTypeOrmOptions())`）
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  PG_CLI_CONNECTION_EXTRA,
  PG_CONNECTION_EXTRA,
  PG_POOL_SIZE,
  PG_RUNTIME_TIMEOUT_PROFILE,
  PG_TRGM_SIMILARITY_THRESHOLD,
} from './pg-session-defaults';
import { buildTypeOrmOptions } from './typeorm-options';

describe('buildTypeOrmOptions（生产运行时 TypeORM 装配）', () => {
  it('extra 与 PG_CONNECTION_EXTRA 同源装配（删掉那一行即红）', () => {
    const options = buildTypeOrmOptions();

    // 真断言「装配」：断言工厂产出的选项对象，而不是常量自身
    expect(options.extra).toBe(PG_CONNECTION_EXTRA);
    // 全等而不用 toContain：`toContain` 放得过「同一 GUC 被追加第二次、后者覆盖前者」这类
    // 漂移（`...threshold=0.3 ...threshold=0.05` 照样通过）。期望串由**同一批常量**重建，
    // 顺序 = builder 的真实装配顺序（trgm → statement_timeout → idle_in_transaction）。
    // 「取值是否等于设计值」由 pg-session-defaults.spec.ts 的显式数字断言负责，本文件钉的是
    // 「串与常量同源、键集合完整」。
    expect(options.extra).toEqual({
      options: [
        `-c pg_trgm.similarity_threshold=${PG_TRGM_SIMILARITY_THRESHOLD}`,
        `-c statement_timeout=${PG_RUNTIME_TIMEOUT_PROFILE.statementTimeoutMillis}`,
        `-c idle_in_transaction_session_timeout=${PG_RUNTIME_TIMEOUT_PROFILE.idleInTransactionTimeoutMillis}`,
      ].join(' '),
      connectionTimeoutMillis: PG_RUNTIME_TIMEOUT_PROFILE.connectTimeoutMillis,
      idleTimeoutMillis: PG_RUNTIME_TIMEOUT_PROFILE.idleTimeoutMillis,
    });
  });

  it('运行时档位不许退化为 CLI 档位（换错常量 = 挂死保护静默消失）', () => {
    const options = buildTypeOrmOptions();

    // 两个档位的运行时差别只在两个 GUC 与 connect 超时上，所以"换错了"不会有任何报错，
    // 只能靠断言钉住：生产这条必须有语句/事务空闲上限。
    expect(options.extra).not.toBe(PG_CLI_CONNECTION_EXTRA);
    expect(options.extra?.options).toContain('statement_timeout=');
    expect(options.extra?.options).toContain('idle_in_transaction_session_timeout=');
    expect(PG_CLI_CONNECTION_EXTRA.options).not.toContain('statement_timeout=');
  });

  it('连接与迁移关键选项保持既有语义（工厂搬运不改行为）', () => {
    const options = buildTypeOrmOptions();

    expect(options.type).toBe('postgres');
    expect(options.synchronize).toBe(false); // 生产禁 synchronize（Schema 只走 migration）
    expect(options.migrationsRun).toBe(true); // 部署即跑迁移链
    expect(typeof options.namingStrategy).toBe('object'); // SnakeNamingStrategy（snake_case 列名）
    expect(Array.isArray(options.entities)).toBe(true);
    expect((options.entities as unknown[]).length).toBeGreaterThan(0);
  });

  it('poolSize 与 PG_POOL_SIZE 同源装配（删掉那一行即回落到 pg 隐式 10 → 锁路径挂死阈值腰斩）', () => {
    const options = buildTypeOrmOptions();

    expect(options.poolSize).toBe(PG_POOL_SIZE);
    // 反向守卫：extra.max 会**覆盖**顶层 poolSize（TypeORM: max: options.poolSize 再 merge extra），
    // 故 extra 里不许出现 max —— 否则同一份容量出现两处取值。
    // 口径：两个档位都查，且用**全等键集合**（比 not.toHaveProperty 更强：多塞任何键都红）。
    for (const extra of [PG_CONNECTION_EXTRA, PG_CLI_CONNECTION_EXTRA]) {
      expect(extra).not.toHaveProperty('max');
      expect(Object.keys(extra).sort()).toEqual([
        'connectionTimeoutMillis',
        'idleTimeoutMillis',
        'options',
      ]);
    }
    expect(options.extra).not.toHaveProperty('max');
  });

  it('migrations glob 的基准目录真实存在且含迁移（防 __dirname 搬运出错）', () => {
    const options = buildTypeOrmOptions();
    const glob = (options.migrations as string[])[0];

    // glob 基准必须是本文件同级目录（ts-jest 下 = src/database，编译后 = dist/.../src/database），
    // 而不是 app.module.ts 时代的 '<root>/database'——搬错即部署时找不到迁移链
    const dir = path.dirname(glob);
    expect(fs.existsSync(dir)).toBe(true);
    const files = fs.readdirSync(dir);
    expect(files.some((f) => f.includes('AddDocSpaceModule'))).toBe(true);
    expect(files.some((f) => f.includes('AddDocSectionHeadingPathTrgmIndex'))).toBe(true);
  });
});
