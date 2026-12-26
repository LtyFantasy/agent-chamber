import { DataSource } from 'typeorm';
import { SnakeNamingStrategy } from './snake-naming.strategy';
import { PG_CLI_CONNECTION_EXTRA, PG_POOL_SIZE } from './pg-session-defaults';

/**
 * TypeORM CLI / 真库 e2e 的事实源。
 *
 * ⚠️ 本文件**不是**运行时 DataSource——生产运行时是 `typeorm-options.ts` 的
 * `buildTypeOrmOptions()`（`app.module.ts` 的唯一选项源，两者互不继承）。连接级参数
 * 一律落 pg-session-defaults.ts，并按**档位**各自引用（只改一处 = 测试与生产行为分叉，
 * 见该文件 [持久踩坑] PGCONN-DUAL-ASSEMBLY）。
 *
 * 本文件引用的是 **CLI 档位**（`PG_CLI_CONNECTION_EXTRA`）而不是运行时档位：
 * 迁移链里的建索引/回填与慢 CI 上的 e2e 长查询都跑在这条连接上，运行时那套
 * `statement_timeout=15s` 会把它们误杀（`migrationsTransactionMode: 'all'` ⇒ 回滚整条
 * 迁移事务）。两档位的取值与最坏情况推演见 pg-session-defaults.ts 的 PROFILE 常量注释。
 */
export const AppDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  username: process.env.DB_USERNAME || 'agent_chamber',
  password: process.env.DB_PASSWORD || '***',
  database: process.env.DB_NAME || process.env.DB_DATABASE || 'agent_chamber',
  // 连接级会话默认值（pg_trgm 相似度阈值；DocSpace 检索预过滤 `%` 的召回前提）。
  // 必须在建连时下发：事后 SET/set_limit 会随连接归还污染连接池，SET LOCAL 无事务
  // 时不生效（静默收窄召回）。详见 pg-session-defaults.ts 文件头。
  // CLI 档位下超时 GUC 不出现（0 = 不干预），只有池超时两项数值。
  extra: PG_CLI_CONNECTION_EXTRA,
  // 连接池容量：与生产运行时（typeorm-options.ts）**同源同值**——两个装配点是互不继承的
  // 事实源，只改一处 = 测试与生产行为分叉（见 pg-session-defaults.ts 的 PGCONN-DUAL-ASSEMBLY）。
  poolSize: PG_POOL_SIZE,
  namingStrategy: new SnakeNamingStrategy(),
  entities: [__dirname + '/entities/*.entity{.ts,.js}'],
  migrations: [__dirname + '/migrations/*{.ts,.js}'],
  synchronize: false,
  logging: process.env.NODE_ENV === 'development',
});
