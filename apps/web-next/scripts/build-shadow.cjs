/** Build beside the live .next tree on Linux and Windows. Next rewrites its
 * generated type import to the temporary distDir even on a failed build. */
const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const declaration = path.join(root, 'next-env.d.ts');
const previous = existsSync(declaration) ? readFileSync(declaration) : null;
try {
  const build = spawnSync(process.execPath, [require.resolve('next/dist/bin/next'), 'build'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, DIST_DIR: '.next-new', NEXT_OUTPUT_STANDALONE: '0' },
  });
  if (build.error) throw build.error;
  process.exitCode = build.status ?? 1;
} finally {
  if (previous) writeFileSync(declaration, previous);
  else rmSync(declaration, { force: true });
}
