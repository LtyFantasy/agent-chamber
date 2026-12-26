const path = require('path');

/**
 * roundtable-runner 单元测试的 jest 配置
 *
 * [为什么要把 @agent-chamber/roundtable-protocol 指到 src]（2026-11-12，B0701）
 *   protocol 包的 `main`/`types` 都指向 `dist/`，而 `dist/` 是 `.gitignore` 里的构建产物。
 *   未 build 的树 / 新 clone / CI 上它不存在，于是 8 支 spec 在**加载期**整体炸掉：
 *   实测 `Test Suites: 8 failed, 1 passed, 9 total` / `Tests: 6 passed, 6 total` /
 *   exit 1，失败原因清一色 `TS2307 Cannot find module '@agent-chamber/roundtable-protocol'`
 *   （冷缓存）/ `Cannot find module … from 'runner-core.spec.ts'`（热缓存，
 *   类型诊断被缓存掩盖后只剩 jest 运行期解析失败）——不是任何一条断言不成立，是
 *   「没构建」。在 pnpm 递归串行的根 `pnpm test` 里这会让测试链隐式依赖构建顺序。
 *
 * [为什么两处都要指过去，缺一不可]（与 packages/platform-mcp/jest.config.js 同因同解）
 *   - `moduleNameMapper`：jest **运行期**解析（谁被 require、是否同一模块实例）。
 *   - `transform` 里的 `tsconfig.paths`：本包用 **ts-jest**，类型检查走 TypeScript 自己的
 *     module resolution，**不认** jest 的 mapper。只配 mapper 时冷缓存下依旧报 TS2307；
 *     只配 paths 时 jest 运行期仍会去 require dist。两处共用同一张表，避免漂移。
 *   （`apps/web` 只需一处，是因为它的 transform 是 SWC——只剥类型、不做模块解析。
 *     别照抄那边的"单处"套路，也别把 paths 写进 tsconfig.json 污染 `tsc` 构建。）
 *
 * [不变量]
 *   - 只映射**裸包名**（`^…$` 锚定）：深层子路径（如 `…/package.json`）仍走真实解析。
 *   - 生产解析路径零变化：`main`/`types` 仍是 dist，`tsc` 构建与 Node 运行时行为不变；
 *     这张表只存在于测试期的 jest 配置与测试期 compilerOptions 覆盖里。
 *   - 类型检查照旧全开：**不**用 `isolatedModules` / `transpileOnly` / `diagnostics: false`
 *     绕过——那会让"类型错误"在本包测试里静默通过，等于拆掉门禁。
 *
 * [复核纪律] 改这里必须 `npx jest --clearCache` 后再跑：无论 dist 在不在，
 *   解析/诊断失败都会被热缓存掩盖（实测同一棵树热缓存下 7 failed、冷缓存 8 failed），
 *   看着绿其实没验证。
 */

/** 裸包名 → 源码入口（相对本包目录）；映射两处共用，改一处即全改 */
const WORKSPACE_SOURCE_ENTRIES = {
  '@agent-chamber/roundtable-protocol': '../roundtable-protocol/src/index.ts',
};

/** jest 运行期映射：锚定裸包名，深层子路径留给真实解析 */
const moduleNameMapper = Object.fromEntries(
  Object.entries(WORKSPACE_SOURCE_ENTRIES).map(([pkgName, sourceEntry]) => [
    `^${pkgName}$`,
    path.join(__dirname, sourceEntry),
  ]),
);

/** ts-jest 类型检查期映射：paths 的值相对本包 tsconfig 所在目录 */
const tsPaths = Object.fromEntries(
  Object.entries(WORKSPACE_SOURCE_ENTRIES).map(([pkgName, sourceEntry]) => [
    pkgName,
    [sourceEntry],
  ]),
);

module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': ['ts-jest', { tsconfig: { paths: tsPaths } }],
  },
  testEnvironment: 'node',
  moduleNameMapper,
};
