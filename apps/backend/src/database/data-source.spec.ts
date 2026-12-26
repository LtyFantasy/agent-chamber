/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - **CLI / 真库 e2e** 那条 DataSource 的装配断言：连接级参数确实取的是
 *     **CLI 档位**（`PG_CLI_CONNECTION_EXTRA`），而不是运行时那套带 15s 语句上限的档位
 *
 * [代码职责]
 *   - 断言 `AppDataSource.options.extra` 与 `PG_CLI_CONNECTION_EXTRA` **同源**、
 *     且**不是**运行时档位；`poolSize` 与 `PG_POOL_SIZE` 同源
 *
 * [权威文档]
 *   - 主文档: src/database/pg-session-defaults.ts — 两套档位的 rationale（为什么 CLI 不设
 *     语句上限：迁移链建索引/回填 + `migrationsTransactionMode: 'all'` ⇒ 误杀会回滚整条
 *     迁移事务）
 *   - 补充: src/database/typeorm-options.ts — 运行时那条的对应装配（另一个互不继承的事实源）
 *
 * [关键不变量]
 *   - **`AppDataSource` 换回运行时档位，本套件必须红**：症状是「迁移/慢 CI e2e 随机被
 *     statement_timeout 掐死」——它不是稳定复现的失败，靠 code review 守不住。
 *   - 反向断言同样重要：CLI 档位的 `options` 串里**不许出现** `statement_timeout` /
 *     `idle_in_transaction_session_timeout`（0 = 不下发，不是下发 0）。
 *
 * [关联代码]
 *   - src/database/data-source.ts — 被断言的装配点
 *   - src/database/pg-session-defaults.ts — 期望值来源
 *   - src/database/typeorm-options.spec.ts — 运行时装配点的对应断言
 *   - src/database/pg-session-defaults.spec.ts — 取值与串形状的细粒度断言
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import { AppDataSource } from './data-source';
import {
  PG_CLI_CONNECTION_EXTRA,
  PG_CLI_TIMEOUT_PROFILE,
  PG_CONNECTION_EXTRA,
  PG_POOL_SIZE,
  PG_TRGM_SIMILARITY_THRESHOLD,
} from './pg-session-defaults';

/** `extra` 在 TypeORM 选项里是 `any`；这里投影成已知形状以便断言（不改运行期行为） */
const cliExtra = AppDataSource.options.extra as {
  options: string;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
};

describe('AppDataSource（TypeORM CLI / 真库 e2e 装配）', () => {
  it('extra 与 PG_CLI_CONNECTION_EXTRA 同源装配（换回运行时档位即红）', () => {
    expect(AppDataSource.options.extra).toBe(PG_CLI_CONNECTION_EXTRA);
    // 反方向：绝不许是运行时档位（那会把 15s 语句上限套到迁移与 e2e 上）
    expect(AppDataSource.options.extra).not.toBe(PG_CONNECTION_EXTRA);
  });

  it('CLI 档位不下发语句/事务空闲上限（0 = 不干预，不是下发 0）', () => {
    expect(cliExtra.options).toBe(
      `-c pg_trgm.similarity_threshold=${PG_TRGM_SIMILARITY_THRESHOLD}`,
    );
    expect(cliExtra.options).not.toContain('statement_timeout');
    expect(cliExtra.options).not.toContain('idle_in_transaction_session_timeout');
    // 池超时两项仍然显式下发（CLI 的典型故障是连错 host，需要有界失败）
    expect(cliExtra.connectionTimeoutMillis).toBe(
      PG_CLI_TIMEOUT_PROFILE.connectTimeoutMillis,
    );
    expect(cliExtra.idleTimeoutMillis).toBe(PG_CLI_TIMEOUT_PROFILE.idleTimeoutMillis);
  });

  it('poolSize 与 PG_POOL_SIZE 同源（两个装配点共用同一容量）', () => {
    expect(AppDataSource.options.poolSize).toBe(PG_POOL_SIZE);
    // extra.max 会覆盖顶层 poolSize ⇒ CLI 这条同样不许出现
    expect(cliExtra).not.toHaveProperty('max');
  });

  it('CLI 这条不是运行时事实源（synchronize 关闭、迁移 glob 指向本目录）', () => {
    expect(AppDataSource.options.type).toBe('postgres');
    expect(AppDataSource.options.synchronize).toBe(false);
    expect(Array.isArray(AppDataSource.options.migrations)).toBe(true);
    expect((AppDataSource.options.migrations as string[]).length).toBeGreaterThan(0);
  });
});
