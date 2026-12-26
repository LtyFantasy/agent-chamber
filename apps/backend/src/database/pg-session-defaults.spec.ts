/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 连接级参数单源（`src/database/pg-session-defaults.ts`）的**取值与装配形状**守卫：
 *     两套超时档位（运行时 / CLI）、`options` 启动串、`extra` 键集合
 *
 * [代码职责]
 *   - 钉住设计值（15s / 60s / 5s / 10s 与 CLI 的 0 / 0 / 10s / 10s），改设计值必须改本文件；
 *   - 钉住 `options` 串的**精确序列化**（`-c key=value` 空格分隔、顺序、0 不下发）；
 *   - 反向守卫：任一档位字段被删/被清零 ⇒ 串里对应片段必须消失（证明串对档位透明）；
 *     档位里塞非法值 ⇒ builder 抛错；`extra` 多出任何键（尤其 `max`）⇒ 红；
 *   - env 覆盖的解析纪律（未设→默认；空串/非整数→抛错，不静默回落）。
 *
 * [权威文档]
 *   - 主文档: src/database/pg-session-defaults.ts — 文件头 [关键不变量] 与两个 PROFILE 的
 *     rationale（含「0 = 不干预 ⇒ 不下发」的完整理由）
 *   - 补充: test/db-timeout-guardrails.e2e-spec.ts — 打真 PG 的**生效**证据（本文件只证
 *     装配形状，证不了 libpq 是否真把 GUC 送到了服务端）
 *
 * [关键不变量]
 *   - **本文件不许用 `toContain` 做唯一断言**：`toContain` 放得过「同一 GUC 被追加第二次、
 *     后者覆盖前者」的漂移。凡涉及串的断言一律「期望串重建 + 全等」。
 *   - 设计值用**字面量数字**断言（`15_000`），不用常量回引常量——否则改档位时测试跟着漂移，
 *     等于没钉。改设计值必须同时改本文件与该文件 rationale。
 *   - 运行时与 CLI 两档的**差异本身**是被断言的：CLI 档位里出现 `statement_timeout` 即红
 *     （会把 15s 上限套到迁移与 e2e 上）。
 *
 * [关联代码]
 *   - src/database/pg-session-defaults.ts — 被断言的单源
 *   - src/database/typeorm-options.spec.ts — 运行时装配点（`extra` 同源）
 *   - src/database/data-source.spec.ts — CLI 装配点（`extra` 用另一档位）
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 改了档位取值 ⇒ 同步本文件字面量、typeorm-options.spec.ts 与 e2e 期望值
 * =============================================================================
 */
import {
  buildPgConnectionExtra,
  PG_CLI_CONNECTION_EXTRA,
  PG_CLI_TIMEOUT_PROFILE,
  PG_CONNECTION_EXTRA,
  PG_MAINTENANCE_CONNECTION_EXTRA,
  PG_RUNTIME_TIMEOUT_DEFAULTS,
  PG_RUNTIME_TIMEOUT_PROFILE,
  PG_TIMEOUT_ENV,
  PG_TRGM_SIMILARITY_THRESHOLD,
  readMillisEnv,
  resolveRuntimeTimeoutProfile,
  type PgTimeoutProfile,
} from './pg-session-defaults';

/** 运行时档位的 env 键清单（测试里统一清理，避免开发者 shell 里的覆盖污染断言） */
const RUNTIME_ENV_KEYS = Object.values(PG_TIMEOUT_ENV);

/**
 * 在**隔离的模块注册表**里重新加载本模块（env 原样传递）。
 *
 * 为什么需要：`PG_RUNTIME_TIMEOUT_PROFILE` / `PG_CONNECTION_EXTRA` 在 **module load 时**
 * 解析一次（生产里 env 在进程启动前就位）。静态 import 拿到的是"加载那一刻"的 env，所以要
 * 断言 env 覆盖（或断言默认值）都必须重载模块。
 *
 * @returns 重新加载后的模块（成员与静态 import 同形）
 */
function reloadModule(): typeof import('./pg-session-defaults') {
  let fresh!: typeof import('./pg-session-defaults');
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    fresh = require('./pg-session-defaults') as typeof import('./pg-session-defaults');
  });
  return fresh;
}

/**
 * 在「清空四个运行时 env 键」的干净环境下重新加载本模块。
 *
 * 用途：断言"默认设计值"时若开发者 shell 恰好 export 了 `PG_STATEMENT_TIMEOUT_MS`，
 * 静态 import 拿到的是被覆盖的值 ⇒ 必须先清键再重载。
 *
 * @returns 重新加载后的模块（四个运行时 env 键已临时删除）
 */
function loadModuleWithCleanEnv(): typeof import('./pg-session-defaults') {
  const saved = new Map<string, string | undefined>();
  for (const key of RUNTIME_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    return reloadModule();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('维护档（与 CLI 同源 / 与运行时分离）', () => {
  it('维护 extra 与 CLI extra 是同一对象（同源；任何人另生成一份即红）', () => {
    expect(PG_MAINTENANCE_CONNECTION_EXTRA).toBe(PG_CLI_CONNECTION_EXTRA);
  });

  it('维护 extra 绝不是运行时 extra（not.toBe）', () => {
    expect(PG_MAINTENANCE_CONNECTION_EXTRA).not.toBe(PG_CONNECTION_EXTRA);
  });

  it('维护 extra 的键集合与运行时 extra 全等（防以后顺手加 max）', () => {
    const expectedKeys = ['connectionTimeoutMillis', 'idleTimeoutMillis', 'options'];
    expect(Object.keys(PG_MAINTENANCE_CONNECTION_EXTRA).sort()).toEqual(expectedKeys);
    expect(Object.keys(PG_MAINTENANCE_CONNECTION_EXTRA).sort()).toEqual(
      Object.keys(PG_CONNECTION_EXTRA).sort(),
    );
    expect(PG_MAINTENANCE_CONNECTION_EXTRA).not.toHaveProperty('max');
  });

  it('维护串不下发 statement_timeout / idle_in_transaction_session_timeout', () => {
    // 维护语句（VACUUM / 大批量 DELETE）的耗时由数据量决定，必须"不干预"：
    // 与 CLI 档同串（只带 trgm 阈值），而不是下发一个"很大但有限"的数字。
    expect(PG_MAINTENANCE_CONNECTION_EXTRA.options).toBe(PG_CLI_CONNECTION_EXTRA.options);
    expect(PG_MAINTENANCE_CONNECTION_EXTRA.options).not.toContain('statement_timeout');
    expect(PG_MAINTENANCE_CONNECTION_EXTRA.options).not.toContain(
      'idle_in_transaction_session_timeout',
    );
  });
});

describe('pg-session-defaults（连接级参数单源）', () => {
  describe('设计值（改这里 = 改设计，必须同步 e2e 与 rationale）', () => {
    it('运行时档位默认值：语句 15s / 事务空闲 60s / 建连 5s / 池空闲 10s', () => {
      expect(PG_RUNTIME_TIMEOUT_DEFAULTS).toEqual({
        statementTimeoutMillis: 15_000,
        idleInTransactionTimeoutMillis: 60_000,
        connectTimeoutMillis: 5_000,
        idleTimeoutMillis: 10_000,
      });
    });

    it('CLI 档位：两个 GUC 关闭（0 = 不干预）、建连 10s、池空闲 10s', () => {
      // 为什么 CLI 必须是 0：迁移链有建索引/回填，`migrationsTransactionMode: 'all'` ⇒
      // 任一语句被掐会回滚**整条**迁移事务；慢 CI 上的 e2e 长查询同理（详见单源文件 rationale）。
      expect(PG_CLI_TIMEOUT_PROFILE).toEqual({
        statementTimeoutMillis: 0,
        idleInTransactionTimeoutMillis: 0,
        connectTimeoutMillis: 10_000,
        idleTimeoutMillis: 10_000,
      });
    });

    it('干净的 env 下运行时 profile 解析结果 = 默认值（env 未设不等于被覆盖）', () => {
      const fresh = loadModuleWithCleanEnv();
      expect(fresh.PG_RUNTIME_TIMEOUT_PROFILE).toEqual(fresh.PG_RUNTIME_TIMEOUT_DEFAULTS);
    });
  });

  describe('options 启动串（libpq 唯一可靠形态）', () => {
    it('运行时串 = trgm + statement_timeout + idle_in_transaction，全等（不用 toContain）', () => {
      const expected = [
        `-c pg_trgm.similarity_threshold=${PG_TRGM_SIMILARITY_THRESHOLD}`,
        `-c statement_timeout=${PG_RUNTIME_TIMEOUT_PROFILE.statementTimeoutMillis}`,
        `-c idle_in_transaction_session_timeout=${PG_RUNTIME_TIMEOUT_PROFILE.idleInTransactionTimeoutMillis}`,
      ].join(' ');

      expect(PG_CONNECTION_EXTRA.options).toBe(expected);
      // 每条参数都必须带 libpq 的 `-c ` 前缀（裸 `key=value` 会被 libpq 当无效参数）。
      // 形态断言用整串正则而不是 split(' ') 逐段查——后者会把 "-c key=value" 拆成两段。
      expect(PG_CONNECTION_EXTRA.options).toMatch(/^(-c \S+)( -c \S+)*$/);
    });

    it('CLI 串 = 只有 trgm（两个超时 GUC 一个都不许出现）', () => {
      expect(PG_CLI_CONNECTION_EXTRA.options).toBe(
        `-c pg_trgm.similarity_threshold=${PG_TRGM_SIMILARITY_THRESHOLD}`,
      );
      expect(PG_CLI_CONNECTION_EXTRA.options).not.toContain('statement_timeout');
      expect(PG_CLI_CONNECTION_EXTRA.options).not.toContain('idle_in_transaction_session_timeout');
    });

    it('0 = 不干预 ⇒ 不下发 GUC（显式下发 0 会解除 DBA 的角色级保护）', () => {
      const zeroed = buildPgConnectionExtra({
        statementTimeoutMillis: 0,
        idleInTransactionTimeoutMillis: 0,
        connectTimeoutMillis: 0,
        idleTimeoutMillis: 0,
      });
      expect(zeroed.options).toBe(
        `-c pg_trgm.similarity_threshold=${PG_TRGM_SIMILARITY_THRESHOLD}`,
      );
      // pg 侧 0 的真语义：不设超时。所以这两个数值键可以显式传 0（不是"省略"）
      expect(zeroed.connectionTimeoutMillis).toBe(0);
      expect(zeroed.idleTimeoutMillis).toBe(0);
    });
  });

  describe('extra 键集合（TypeORM 只经 extra 透传池超时）', () => {
    it('两个档位都恒为 options + connectionTimeoutMillis + idleTimeoutMillis', () => {
      for (const extra of [PG_CONNECTION_EXTRA, PG_CLI_CONNECTION_EXTRA]) {
        expect(Object.keys(extra).sort()).toEqual([
          'connectionTimeoutMillis',
          'idleTimeoutMillis',
          'options',
        ]);
      }
    });

    it('禁止 extra.max（会覆盖顶层 poolSize —— 同一份容量两处取值）', () => {
      // 反向守卫：这条断言的对象是"装配产物"，只要有人往 extra 里塞 max 就红
      expect(PG_CONNECTION_EXTRA).not.toHaveProperty('max');
      expect(PG_CLI_CONNECTION_EXTRA).not.toHaveProperty('max');
      // 且 builder 不会凭空产出 max（键集合全等已覆盖，此处二次点明语义）
      expect(
        Object.prototype.hasOwnProperty.call(PG_CONNECTION_EXTRA, 'max'),
      ).toBe(false);
    });
  });

  describe('反向断言：builder 对档位透明（删掉/清零任一项，串必须跟着变）', () => {
    /** 以运行时档位为基线，逐字段替换后重新编译 extra */
    const withProfile = (patch: Partial<PgTimeoutProfile>) =>
      buildPgConnectionExtra({ ...PG_RUNTIME_TIMEOUT_PROFILE, ...patch });

    it('清零 statement_timeout ⇒ 串里该片段消失（证明不是硬编码字面量）', () => {
      const built = withProfile({ statementTimeoutMillis: 0 });
      expect(built.options).not.toContain('statement_timeout');
      expect(built.options).toContain('idle_in_transaction_session_timeout=');
    });

    it('清零 idle_in_transaction_session_timeout ⇒ 串里该片段消失', () => {
      const built = withProfile({ idleInTransactionTimeoutMillis: 0 });
      expect(built.options).not.toContain('idle_in_transaction_session_timeout');
      expect(built.options).toContain('statement_timeout=');
    });

    it('改写 connect/idle 数值 ⇒ extra 跟着变（证明池超时不是写死的）', () => {
      const built = withProfile({ connectTimeoutMillis: 1_234, idleTimeoutMillis: 4_321 });
      expect(built.connectionTimeoutMillis).toBe(1_234);
      expect(built.idleTimeoutMillis).toBe(4_321);
    });

    it('档位里塞非法值 ⇒ 抛错（防 "15s" 这类字符串被静默送进 PG）', () => {
      const bad: Array<Partial<PgTimeoutProfile>> = [
        { statementTimeoutMillis: -1 },
        { statementTimeoutMillis: 1.5 },
        { connectTimeoutMillis: Number.NaN },
        { idleTimeoutMillis: Number.POSITIVE_INFINITY },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { statementTimeoutMillis: '15000' as any },
      ];
      for (const patch of bad) {
        expect(() =>
          buildPgConnectionExtra({ ...PG_RUNTIME_TIMEOUT_PROFILE, ...patch }),
        ).toThrow(/pg-session-defaults/);
      }
    });
  });

  describe('env 覆盖（运行时档位独有；CLI 档位故意不可覆盖）', () => {
    it('未设 ⇒ 默认值', () => {
      expect(readMillisEnv('PG_UNSET_KEY_FOR_TEST', 12_345, {})).toBe(12_345);
    });

    it('合法十进制整数 ⇒ 覆盖生效', () => {
      expect(readMillisEnv(PG_TIMEOUT_ENV.statementTimeoutMillis, 15_000, { PG_STATEMENT_TIMEOUT_MS: '2500' })).toBe(
        2_500,
      );
      // 0 是合法取值（= 关闭该项）
      expect(readMillisEnv(PG_TIMEOUT_ENV.statementTimeoutMillis, 15_000, { PG_STATEMENT_TIMEOUT_MS: '0' })).toBe(0);
    });

    it('空串/非整数 ⇒ 抛错（空串不是"未设"，静默回落会吞掉一次配置错误）', () => {
      for (const raw of ['', '   ', '15s', '1.5', '-1', 'abc', '15 000']) {
        expect(() =>
          readMillisEnv(PG_TIMEOUT_ENV.statementTimeoutMillis, 15_000, {
            PG_STATEMENT_TIMEOUT_MS: raw,
          }),
        ).toThrow(/PG_STATEMENT_TIMEOUT_MS/);
      }
    });

    it('resolveRuntimeTimeoutProfile 只认这四个键，且逐项独立覆盖', () => {
      const resolved = resolveRuntimeTimeoutProfile({
        [PG_TIMEOUT_ENV.statementTimeoutMillis]: '3000',
        [PG_TIMEOUT_ENV.connectTimeoutMillis]: '900',
      } as NodeJS.ProcessEnv);

      expect(resolved).toEqual({
        statementTimeoutMillis: 3_000,
        idleInTransactionTimeoutMillis: PG_RUNTIME_TIMEOUT_DEFAULTS.idleInTransactionTimeoutMillis,
        connectTimeoutMillis: 900,
        idleTimeoutMillis: PG_RUNTIME_TIMEOUT_DEFAULTS.idleTimeoutMillis,
      });
    });

    it('env 覆盖确实贯穿到 PG_CONNECTION_EXTRA（module load 时解析）', () => {
      const savedMap = new Map<string, string | undefined>();
      const overrides: Record<string, string> = {
        [PG_TIMEOUT_ENV.statementTimeoutMillis]: '2500',
        [PG_TIMEOUT_ENV.idleInTransactionTimeoutMillis]: '4000',
        [PG_TIMEOUT_ENV.connectTimeoutMillis]: '700',
        [PG_TIMEOUT_ENV.idleTimeoutMillis]: '800',
      };
      for (const [key, value] of Object.entries(overrides)) {
        savedMap.set(key, process.env[key]);
        process.env[key] = value;
      }
      try {
        const fresh = reloadModule();
        expect(fresh.PG_CONNECTION_EXTRA).toEqual({
          options: [
            `-c pg_trgm.similarity_threshold=${PG_TRGM_SIMILARITY_THRESHOLD}`,
            '-c statement_timeout=2500',
            '-c idle_in_transaction_session_timeout=4000',
          ].join(' '),
          connectionTimeoutMillis: 700,
          idleTimeoutMillis: 800,
        });
        // 反向：CLI 档位不受这些 env 影响（迁移通道不许被一键收紧）
        expect(fresh.PG_CLI_CONNECTION_EXTRA.options).not.toContain('statement_timeout');
        expect(fresh.PG_CLI_CONNECTION_EXTRA.connectionTimeoutMillis).toBe(10_000);
      } finally {
        for (const [key, value] of savedMap) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it('CLI 档位对 env 完全免疫（迁移通道不许被一键收紧）', () => {
      // 结构性保护：CLI 档位是常量，没有任何 env 路径能改它。做法 = 把四个运行时 env
      // 全设成极端值后重载模块，CLI 档位必须**一个字节都不变**（用值比较，不用 toBe：
      // isolateModules 会生成新的冻结对象实例）。
      const savedMap = new Map<string, string | undefined>();
      for (const key of RUNTIME_ENV_KEYS) {
        savedMap.set(key, process.env[key]);
        process.env[key] = '1';
      }
      try {
        const fresh = reloadModule();
        expect(fresh.PG_CLI_TIMEOUT_PROFILE).toEqual(PG_CLI_TIMEOUT_PROFILE);
        expect(fresh.PG_CLI_CONNECTION_EXTRA).toEqual(PG_CLI_CONNECTION_EXTRA);
        // 同时确认那条 env 真的生效了（否则本用例会因"什么都没发生"而假绿）
        expect(fresh.PG_RUNTIME_TIMEOUT_PROFILE.statementTimeoutMillis).toBe(1);
      } finally {
        for (const [key, value] of savedMap) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  });
});
