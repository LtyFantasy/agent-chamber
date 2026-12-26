const path = require('path');
const nextJest = require('next/jest');

const createJestConfig = nextJest({
  dir: './',
});

/**
 * web 单测的 jest 配置
 *
 * [为什么要把 `@agent-chamber/shared` 指到 src]（2026-11-12，B0603）
 *   `@agent-chamber/shared` 的 `main`/`types` 都指向 `dist/`，而 `dist/` 是构建产物
 *   （`.gitignore` 里）。未 build 的树 / 新 clone / CI 上它不存在，于是所有引用它的
 *   spec 在**加载期**整体炸掉：实测 `Test Suites: 52 failed, 30 passed, 82 total`
 *   + `Tests: 329 passed, 329 total`，失败原因清一色
 *   `Cannot find module '@agent-chamber/shared'`——不是任何一句断言不成立，是「没构建」。
 *   在 pnpm 递归串行的根 `pnpm test` 里，这个 FIRST_FAIL 会打断整条链：排在 web 后面
 *   的包根本拿不到结论，测试链于是隐式依赖构建顺序。
 *
 * [为什么本包只需一处覆盖，而 platform-mcp 要两处 —— 别照抄那个"双处"套路]
 *   platform-mcp 用 ts-jest：类型检查走 TypeScript 自己的 module resolution，**不认**
 *   jest 的 `moduleNameMapper`，所以那边必须再往 ts-jest 塞一份 inline `paths`
 *   （只配 mapper 时冷缓存下会退回 `TS2307`）。本包没有 ts-jest：`next/jest` 的
 *   transform 是 SWC `transformSync`——只剥类型、不做模块解析，解析全部发生在 jest
 *   运行期，因此 `moduleNameMapper` 就是唯一入口（配一份即可，多配一份没有消费者）。
 *   同理**不要**为此去改 `apps/web/tsconfig.json` 的 `paths`：那会改变 `tsc` /
 *   `next build` 的解析，把测试期的便利泄漏进构建期。
 *
 * [不变量]
 *   - 只映射**裸包名**（`^…$` 锚定）：深层子路径（如 `@agent-chamber/shared/package.json`）
 *     仍走真实解析。
 *   - 生产解析路径零变化：`main`/`types` 仍是 dist，`next build` / `tsc` 行为不变；
 *     这张表只存在于测试期的 jest 配置里。
 *   - `@agent-chamber/roundtable-protocol` 的 `main` 同样指 dist，但 web 目前只以
 *     `import type` 引用它（SWC 编译期擦除，运行期不解析），故不入表；哪天出现**值**
 *     导入，按同一张表加一行即可（表是共用的，加一处即全生效）。
 *
 * [复核纪律] 改这里必须 `npx jest --clearCache` 后再跑：解析失败会被热缓存掩盖，
 *   看着绿其实没验证（M41 踩过）。
 */

/** 裸包名 → 源码入口（相对本目录 `apps/web`）；表内一行 = 一处补丁，注释见上方「不变量」 */
const WORKSPACE_SOURCE_ENTRIES = {
  '@agent-chamber/shared': '../../packages/shared/src/index.ts',
};

/** jest 运行期映射：锚定裸包名，深层子路径留给真实解析 */
const workspaceSourceMapper = Object.fromEntries(
  Object.entries(WORKSPACE_SOURCE_ENTRIES).map(([pkgName, sourceEntry]) => [
    `^${pkgName}$`,
    path.join(__dirname, sourceEntry),
  ]),
);

const customJestConfig = {
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  testEnvironment: 'jest-environment-jsdom',
  testPathIgnorePatterns: ['<rootDir>/node_modules/', '<rootDir>/.next/'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    ...workspaceSourceMapper,
  },
};

module.exports = createJestConfig(customJestConfig);
