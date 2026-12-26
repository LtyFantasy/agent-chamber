/**
 * 根级 ESLint 配置：只覆盖**根级脚本**（`scripts/**`、`eslint-rules/**`）。
 *
 * 为什么需要它（M63）：此前根级 `scripts/*.mjs` 与 `eslint-rules/*.js` 完全在 lint 覆盖面之外，
 * `pnpm run lint` 只跑 `pnpm -r lint`（各 workspace 包），根级脚本没有任何守卫；单独跑
 * `npx eslint scripts/ci-check.test.mjs` 会报「找不到配置」。
 *
 * 边界（2026-11-13 M73 校正：此前这里写反了两件事）：
 * - 写了 `root: true` 的包（`apps/*`、`packages/{automcp,platform-mcp,shared}`）会截断级联，本配置进不去。
 *   但 `packages/{diagram,roundtable-protocol,roundtable-runner}` **没有**自己的 eslint 配置，本配置
 *   **会**级联进它们——实测 `eslint packages/roundtable-protocol packages/roundtable-runner --ext .ts`
 *   就是按本文件解析的（851 条 core `no-undef` 误报即证据）。所以那三个包将来加 `lint` 脚本时，
 *   要处理的是 TS 上的规则误报，不是「没有配置可用」；反过来给它们补 `root: true` 而不带 parser，
 *   反而会把 `@typescript-eslint/parser` 挡在门外。
 * - 「只对 `lint:root` 指向的两个目录生效」同样不成立：配置作用范围由 eslint 的向上查找决定，
 *   `lint:root` 只是当前**唯一**会走到本配置的调用点。谁显式跑 `eslint packages/x --ext .ts`，
 *   一样按本文件解析。
 * - **不引入 prettier**：根级脚本格式一致由既有 prettier 流程管；`plugin:prettier/recommended`
 *   会把 26/41 个文件、3,126 行重排，属于另一个议题（M64 裁决 P1-b）。
 * - **只解析、不做类型感知**（M69）：`@typescript-eslint/parser` 只用来把 scripts 下的 `.ts`
 *   解析成 AST（装饰器 / 类型语法 espree 直接 fatal），**不加 `parserOptions.project`**。
 *   类型感知需要把被 lint 的文件放进某个 tsconfig 的 include，而根级两个 `.ts` 各属不同世界：
 *   `scripts/search-eval/lib/compile-query.ts` import 的是 backend 源码（自带 tsconfig），
 *   `scripts/fixtures/skill-tool-counts.controller.ts` import 的是 `@nestjs/*`——根 workspace
 *   **没有** @nestjs 依赖，类型感知解析会当场报 TS2307。所以本门只回答「这些 TS 语法/未用变量
 *   是否成立」，类型层面的真值仍由 backend 自己的 `typecheck` 负责（M69 实测见 DocSpace docs/development/quality-gates.md）。
 */
module.exports = {
  root: true,
  // 只用推荐集：抓「真错」（未用变量、无效转义、块内函数声明等），不做风格裁决
  extends: ['eslint:recommended'],
  env: { node: true, es2022: true },
  // 根级脚本默认是 ESM（.mjs 绝大多数），ecmaVersion 取 latest 以免新语法误报
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  overrides: [
    {
      // CJS 面：`scripts/*.cjs`（如 test-judgment-proxy.cjs）与 `eslint-rules/*.js` 规则本体
      // 都用 require/module.exports，按 script 解析，否则 module/require 会被当成未定义变量。
      // `eslint-rules/__tests__/**` 是 .mjs（ESM），继续走上方的默认 sourceType。
      files: ['**/*.cjs', 'eslint-rules/*.js'],
      parserOptions: { ecmaVersion: 'latest', sourceType: 'script' },
    },
    {
      // TS 面（M69）：根级 `.ts` 只有两个，都带 import，一律按 ESM 解析；装饰器语法由
      // TS parser 自己处理，不需要 `experimentalDecorators` 之类的开关。
      // 只换 parser，不加 plugin：`eslint:recommended` 的规则对这两个文件足够（且
      // `no-unused-vars` 在无类型信息下不会误判类型别名——这两文件没有任何 type 注解）。
      files: ['**/*.ts'],
      parser: '@typescript-eslint/parser',
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
      rules: {
        // 关掉 core `no-undef`（M73，卡 324d9303）。理由：core 规则不知道 TypeScript 的类型层与测试全局，
        // 在 TS 文件上几乎是纯噪音，而噪音会把真问题埋掉。
        // 实测（2026-11-13，本仓）：`packages/roundtable-protocol` + `packages/roundtable-runner`
        // 两包 `--ext .ts` 共 **851 条** `no-undef`，其中 `acp-driver.ts:140` 报
        // `'NodeJS' is not defined`（`NodeJS.ProcessEnv` 是类型命名空间），`*.spec.ts` 报
        // `'describe'/'it'/'expect' is not defined`（Jest 全局）。关掉之后这两类归零。
        // ⚠️ 复现口径：851（以及下面残留的 68 条 `no-unused-vars`）只在**未构建树**上成立。
        // `pnpm build` 之后 `packages/*/dist/*.d.ts` 也会进 `.ts` 扫描面（eslint 8 不读 `.gitignore`），
        // 同一条命令会变成 852 / 168。复现前先确认这棵树没跑过 build，否则会以为数字错了。
        //
        // 关掉它**不保证**「标识符拼写错误仍有人管」——这一点只对一部分文件成立（M73 返工 R1 实测）：
        // - `packages/{roundtable-protocol,roundtable-runner}`：有 `typecheck: tsc --noEmit`，
        //   类型层面的标识符解析归它们；`packages/diagram` 没有 `.ts`，不涉及。
        // - `scripts/**` 下那两个 `.ts`（`scripts/search-eval/lib/compile-query.ts`、
        //   `scripts/fixtures/skill-tool-counts.controller.ts`）**不在任何 tsc 项目里**：
        //   backend 两个 tsconfig 的 `include` 都不含 `scripts/`，根目录也没有 tsconfig
        //   （`tsc --noEmit --listFilesOnly` 对两个 backend project 都不列 `scripts/` 条目）。
        //   所以这两个文件里的拼写错误（如 `consle.log`）在 M73 之后**没有静态门兜底**了；
        //   M73 之前 core `no-undef` 会把它报红。这是已知边界；现行覆盖与类型检查分工见
        //   DocSpace docs/development/quality-gates.md §3.2。
        //   要补上这段守卫，得给 `scripts/` 建一个 tsconfig 并接进 `typecheck`，属独立议题。
        // 结论：在 TS 上关掉 core `no-undef` 是正确取舍（它本来就只认 JS 的运行时全局），
        // 但「不丢守卫」只适用于有 `typecheck` 的包，不适用于根级那两个 `scripts/*.ts`。
        //
        // 未处理：core `no-unused-vars` 在 TS 类型位参数名上也会误报（未构建树实测 68 条，如
        // `getSessionId?: (seatId: string, sessionId: string) => …` 里的参数名），要不要上
        // `@typescript-eslint/eslint-plugin` 属独立议题，不在本批。
        'no-undef': 'off',
      },
    },
  ],
};
