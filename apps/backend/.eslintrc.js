const path = require('path');
const rulesDirPlugin = require('eslint-plugin-rulesdir');
// 规则单源化（review-0831 任务 8b57f5a5）：规则文件位于 monorepo 根 eslint-rules/，backend/web 共用
rulesDirPlugin.RULES_DIR = path.resolve(__dirname, '../../eslint-rules');

module.exports = {
  parser: '@typescript-eslint/parser',
  parserOptions: {
    // 双 project（B1001）：src 归 tsconfig.json，test 归 tsconfig.test.json。类型感知 lint 要求
    // 被 lint 的文件真的落在某个 project 的 include 里，所以「test 过 eslint」与「test 过 tsc」
    // 是同一件事的两个面，不能只做一半。
    //
    // 两个 project 的 include 互不重叠（test 项目额外只带 src/types/*.d.ts 这一个全局声明文件，
    // 它不含任何 src 实现），因此每个被 lint 的 .ts 恰好命中一个 project——既不会出现
    // 「The file was not found in any of the provided project(s)」，也不会出现
    // 「included in multiple projects」。
    project: ['./tsconfig.json', './tsconfig.test.json'],
    tsconfigRootDir: __dirname,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint', 'rulesdir', 'unused-imports'],
  extends: [
    'plugin:@typescript-eslint/recommended',
    'plugin:prettier/recommended',
  ],
  root: true,
  env: {
    node: true,
    jest: true,
  },
  // 测试文件与本配置自身不参与 lint：*.spec.ts / *.test.ts 是 src 侧单元测试而非生产代码，
  // 业务侧常需要直接造 `{ hasNext: ... }` 之类的字面量夹具（B0904 P3-2：缺 *.test.ts 时
  // src/modules/**/foo.test.ts 会被误红）。
  //
  // `test/` 于 B1001 移出本清单：e2e 套件是「真打库」的集成证据，长期既不过 tsc 也不过 eslint
  // （看板 88220936），是质量面最大的黑洞。移出后它们由 tsconfig.test.json 提供类型，规则面见
  // 下方 test/** 的 overrides。
  //
  // src 侧 261 个 *.spec.ts **仍在** 清单内，这是 B1001 的**有意偏离**（原计划一并移出）：
  // 实测它们带 2,848 error / 80 warning（prettier 2,338、no-explicit-any 355、
  // no-handwritten-pagination-envelope 94、no-require-imports 54、no-unused-vars 50、
  // unused-imports 30 …），修它们要动 src/** 下 261 个文件，与「只覆盖 apps/backend/test/**」
  // 是两件事，须另立卡。注意 `*.spec.ts` **匹配不到** `*.e2e-spec.ts`（后缀是 `-spec.ts`），
  // 所以这条 ignore 不会挡住 test/ 里的 e2e 套件——移出 `test/` 恰好打开那 92 个文件。
  ignorePatterns: [
    '.eslintrc.js',
    'dist/',
    'coverage/',
    '*.spec.ts',
    '*.test.ts',
  ],
  rules: {
    '@typescript-eslint/interface-name-prefix': 'off',
    '@typescript-eslint/explicit-function-return-type': 'off',
    '@typescript-eslint/explicit-module-boundary-types': 'off',
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/no-unused-vars': [
      'warn',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
    ],
    'unused-imports/no-unused-imports': 'warn',
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/return-await': 'error',
    'no-console': 'error',
    'rulesdir/no-magic-string-compare': 'error',
    // B0802 回潮拦截：业务模块禁止手写 7 键分页信封（items/total/page/pageSize/
    // totalPages/hasNext/hasPrev），形状单源是 src/common/utils/pagination.ts 的
    // buildPaginatedResponse / emptyPaginatedResponse。规则本体自带路径限定——只审
    // src/modules/** 的对象字面量，不覆盖 helper 自身与 DTO/接口签名（见
    // eslint-rules/no-handwritten-pagination-envelope.js 头部「已知边界」）。
    'rulesdir/no-handwritten-pagination-envelope': 'error',
  },
  overrides: [
    {
      // 测试文件允许直接比较字符串字面量：夹具常写 `expect(...)` 之外的分支判断
      // （`if (status === 'active')`），把它改成枚举引用只会让夹具与被测实现同源，反而失去
      // 「用字面量钉住线上值」的意义。
      //
      // B1001 修的是这条 override 的**匹配面**：原先只写 `**/*.spec.ts`，而 88 个 e2e 套件叫
      // `*.e2e-spec.ts`（后缀 `-spec.ts`）**一个都匹配不上**——加上 `test/` 又在 ignorePatterns
      // 里，于是这条「豁免」自建立起从未生效过。移出 test/ 后同一批文件立刻冒出 20 处
      // magic-string 报错，正是它从未生效的实证（改前报、改后不报，见 B1001 因果对照）。
      files: ['**/*.spec.ts', '**/*.e2e-spec.ts', '**/*.test.ts'],
      rules: {
        'rulesdir/no-magic-string-compare': 'off',
      },
    },
    {
      // e2e 夹具目录的**定向**放宽（B1001）：只放下面三条，其余规则照旧生效——
      // no-unused-vars / unused-imports/no-unused-imports / no-floating-promises /
      // return-await / rulesdir/* 全部保留，它们抓的是「测试里真的写错了」而不是风格噪音。
      files: ['test/**/*.ts'],
      rules: {
        // 夹具要构造非法/残缺输入（mock 未实现的依赖面、故意越权的请求体），用精确类型逐一
        // 建模会把测试写成类型体操，而它抓不到任何真实缺陷——tsc 侧的 typecheck:test 仍然
        // 保证测试自己的契约（helper 签名、断言入参）是类型安全的。
        '@typescript-eslint/no-explicit-any': 'off',
        // e2e 的诊断输出就是它自身的可观测手段：库不可达/skip 理由、临时库建删、SQL EXPLAIN
        // 计划都要落到 stdio 才能在大批跑批时看清。改走 Nest logger 会让「整轮在 suites 之前
        // 终止」这类失败更难读，且给测试引入生产依赖。
        'no-console': 'off',
        // 既有形态：37 处 require——`import request = require('supertest')`（TS import-equals
        // 的标准写法）以及几处**条件加载**（按 env 决定是否拉隔离库配置、按文件名动态扫实体
        // 目录）。改成 import 会变成静态依赖，直接破坏「缺容器/缺 env 时不加载」的语义。
        '@typescript-eslint/no-require-imports': 'off',
      },
    },
  ],
};
