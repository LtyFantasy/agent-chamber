'use strict';

// RH-21. Run after building the connector, or pack only these isolated fixtures
// and their runtime for another host. No user state, keys, models or CLI needed.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const suites = [
  'session-directory',
  'session',
  'codex-offline',
  'kimi',
  'kimi-offline',
  'dsh',
  'dsh-offline',
  'claude',
  'claude-wire',
].map((name) => 'test/' + name + '.test.cjs');

if (process.argv[2] === '--pack') {
  const out = path.resolve(process.argv[3]);
  const build = require('esbuild').buildSync;
  // Require a new directory. Never merge with an existing profile or a workspace install.
  fs.mkdirSync(out, { mode: 0o700 });
  for (const relative of [
    ...suites,
    'scripts/dsh-host.cjs',
    'scripts/directory-smoke.cjs',
    ...fs
      .readdirSync(path.join(root, 'dist'), { recursive: true })
      .filter((file) => /^(?:(?:platform|desktop|claude)[\\/])?[\w-]+\.js$/.test(file))
      .map((file) => path.join('dist', file)),
  ]) {
    const target = path.join(out, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, relative), target);
  }
  for (const name of [
    'ws',
    'js-yaml',
    'jsonc-parser',
    'qrcode',
    '@agent-chamber/remote-protocol',
    '@agent-chamber/harness-core',
  ]) {
    // The UMD entry passes require through an alias. Bundle its ESM counterpart
    // so that the runtime needs neither an installation nor package lookups.
    const entry = require.resolve(name);
    const target = path.join(out, 'vendor', name, 'index.js');
    build({
      entryPoints: [
        name === 'jsonc-parser' ? path.resolve(path.dirname(entry), '../esm/main.js') : entry,
      ],
      platform: 'node',
      target: 'node22',
      bundle: true,
      outfile: target,
      external: ['bufferutil', 'utf-8-validate'],
    });
    require(target);
  }
  console.log(
    'RH-21 fixtures prepared. Run node scripts/directory-smoke.cjs inside the new folder.',
  );
} else {
  const env = { ...process.env };
  const vendor = path.join(root, 'vendor');
  if (fs.existsSync(vendor)) env.NODE_PATH = vendor;
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-concurrency=1', '--test-name-pattern=RH-21', ...suites],
    { cwd: root, windowsHide: true, env, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
