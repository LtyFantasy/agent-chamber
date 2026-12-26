const path = require('path');

/**
 * platform-mcp 单元测试的 jest 配置
 *
 * [为什么要把 automcp / shared 指到 src]（2026-11-12，B0506）
 *   `@agent-chamber/automcp` / `@agent-chamber/shared` 的 `main`/`types` 都指向各自的
 *   `dist/index.js` / `dist/index.d.ts`，而 `dist/` 是 `.gitignore` 里的构建产物。
 *   不指过去时，新 clone / CI 上**一个都没建过**，54 个 spec 全部在**加载期**以
 *   `TS2307 Cannot find module` 炸掉（实测 `Test Suites: 54 failed` / `Tests: 0 total`
 *   / exit 1）——失败原因是"没构建"，不是任何一条断言不成立，测试链于是隐式依赖构建顺序。
 *
 *   两处**都要**指过去，缺一不可（下面共用同一张表，避免两处漂移）：
 *   - `moduleNameMapper`：jest **运行期**解析（谁被 require、是否同一模块实例）；
 *   - `transform` 里的 `tsconfig.paths`：ts-jest 的**类型检查**走 TypeScript 自己的
 *     module resolution，不认 jest 的 mapper。只配 mapper 时冷缓存下依旧报 TS2307
 *     （热缓存会掩盖这一点——改这里务必 `jest --clearCache` 复核）。
 *
 * [不变量]
 *   - 只映射**裸包名**（`^…$` 锚定）：深层子路径（如 `@agent-chamber/automcp/package.json`）
 *     仍走真实解析，V8 组靠它取证"同一份 automcp"。
 *   - 生产解析路径不受影响：这张表仅存在于本包 jest 配置与测试期 compilerOptions，
 *     Node 运行时与 `tsc` 构建仍按各包 `package.json#main` 加载 dist。
 *   - 与 monorepo 既有约定一致：automcp 自己的 jest 也测 src、不测 dist（dist 的正确性
 *     由 `pnpm build` 与冒烟/e2e 负责）。
 */

/** 裸包名 → 源码入口（相对本包目录）；映射两处共用，改一处即全改 */
const WORKSPACE_SOURCE_ENTRIES = {
  '@agent-chamber/automcp': '../automcp/src/index.ts',
  '@agent-chamber/shared': '../shared/src/index.ts',
};

/** jest 运行期映射：必须锚定裸包名，深层子路径留给真实解析 */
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
