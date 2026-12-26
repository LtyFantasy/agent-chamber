/** Next/SWC transforms source with the same React and TypeScript toolchain as the app. */
const createJestConfig = require('next/jest')({ dir: './' });
const withNextConfig = createJestConfig({
  testEnvironment: 'jsdom',
  testMatch: ['<rootDir>/tests/**/*.test.{ts,tsx}'],
  setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
  moduleNameMapper: {
    '^@agent-chamber/shared$': '<rootDir>/../../packages/shared/src/index.ts',
    // vendor 包只带 "import" 条件导出，Jest 的 CJS 解析拿不到；直接映射到单文件 ESM 产物。
    '^@hument/memory-browser$': '<rootDir>/vendor/hument-memory-browser/memory-browser.js',
  },
  clearMocks: true,
});

module.exports = async () => {
  const config = await withNextConfig();
  // Next always appends this ignore rule. Remove it only in Jest so real ESM Markdown/GFM
  // dependencies execute through the same SWC transformer instead of a renderer mock.
  config.transformIgnorePatterns = config.transformIgnorePatterns.filter(
    (pattern) => !pattern.includes('node_modules'),
  );
  return config;
};
