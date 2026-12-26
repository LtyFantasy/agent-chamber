module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  // 工作区包（shared / roundtable-protocol）直读源码：
  // ts-jest 只按 tsconfig `paths` 做编译期解析，运行期模块解析不看 `paths`，
  // 会经 node_modules 符号链接落到包内 `dist/`。而 worktree / 全新 clone 里
  // `dist/` 并不存在（构建产物不入库），于是 `import { X } from '@agent-chamber/shared'`
  // 直接 `Cannot find module` → 整个 suite 变 `Tests: 0 total`（P0-2 实测）。
  // 显式映射到 src 后：① 测试不再依赖先 build；② 运行期与编译期读同一份源码，
  // 不会出现「类型来自 src、值来自陈旧 dist」的静默错配。
  // 代价：e2e 不再覆盖 shared/protocol 的构建产物本身——该缺口由 `pnpm build`
  // （tsc 全量）负责，不在测试层重复承担。
  moduleNameMapper: {
    '^@agent-chamber/(shared|roundtable-protocol|remote-protocol)$':
      '<rootDir>/../../../packages/$1/src/index.ts',
  },
  collectCoverageFrom: ['**/*.(t|j)s'],
  coverageDirectory: '../coverage',
  testEnvironment: 'node',
  // 内存安全硬约束（2026-10-13 两次 OOM 崩机教训：jest 默认 min(cpus-1) workers，
  // 每个 worker 独立拉起 NestJS 全挂载数百 MB，多核机直接打爆内存）。
  // 默认 2 workers + worker 闲置内存超阈自动回收；要更快用 JEST_MAX_WORKERS=8
  // 或 CLI --maxWorkers=N 显式覆盖（CLI 优先于本配置）。
  maxWorkers: process.env.JEST_MAX_WORKERS ? Number(process.env.JEST_MAX_WORKERS) : 2,
  workerIdleMemoryLimit: '1.5GB',
};
