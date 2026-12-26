const path = require('node:path');
const { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } = require('next/constants');

/** Local development has a separate API origin. Production keeps its same-origin
 *  fallback unless an operator explicitly supplies NEXT_PUBLIC_API_URL. */
module.exports = (phase) => ({
  // The repository owns AGENTS.md at the monorepo root. Starting dev must leave it alone.
  agentRules: false,
  experimental: { cpus: 1 },
  // The host swaps .next-new into .next before starting. Never redirect a running server.
  ...(phase === PHASE_PRODUCTION_BUILD && process.env.DIST_DIR === '.next-new' && {
    distDir: '.next-new',
    typescript: { tsconfigPath: 'tsconfig.shadow.json' },
  }),
  // Trace hoisted workspace dependencies into standalone/apps/web-next for the image.
  ...(phase === PHASE_PRODUCTION_BUILD && process.env.NEXT_OUTPUT_STANDALONE === '1' && {
    output: 'standalone',
    outputFileTracingRoot: path.resolve(__dirname, '../..'),
  }),
  ...(phase === PHASE_DEVELOPMENT_SERVER && {
    env: {
      NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:8743/api/v1',
    },
  }),
});
