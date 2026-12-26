/** Build only the selected platform with Cargo. Empty arguments make a
 * development build. Signing keys never enter Cargo or an installed process. */
const { execFileSync } = require('node:child_process');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  copyFileSync,
  writeFileSync,
  rmSync,
  statSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const assert = require('node:assert/strict');
const release = require('./native-release.cjs');
const platform = process.platform + '-' + process.arch;
if (!['linux-x64', 'win32-x64', 'darwin-arm64'].includes(platform))
  throw Error('Unsupported native target');
const windows = process.platform === 'win32',
  mac = process.platform === 'darwin';
const label = windows ? 'windows' : mac ? 'macos' : 'linux';
const { generateKey, version, out } = release.options(process.argv.slice(2));
if (generateKey) {
  release.generateKey(generateKey);
  console.log('Created Ed25519 private key. Keep it private and reuse it for subsequent releases.');
  process.exit(0);
}
const keyFile = process.env.CHAMBER_CONNECTOR_SIGNING_KEY;
delete process.env.CHAMBER_CONNECTOR_SIGNING_KEY;
const key = version ? release.signingKey(keyFile) : null;
const env = { ...process.env };
for (const k of ['RH_CONNECTOR_SDK', 'RH_CONNECTOR_VERSION', 'RH_CONNECTOR_PUBLIC_KEY'])
  delete env[k];
if (key) {
  release.prepareOutput(out);
  env.RH_CONNECTOR_VERSION = version;
  env.RH_CONNECTOR_PUBLIC_KEY = key.publicKey;
}
const root = process.env.RH_CONNECTOR_SDK_DIR;
if (key && !root)
  throw Error('Set RH_CONNECTOR_SDK_DIR to the isolated prepared Claude SDK directory.');
const bundle = root ? require('../rust/scripts/sdk-pack.cjs').pack(root) : null;
if (bundle) env.RH_CONNECTOR_SDK = bundle.digest;
const dir = key
  ? mkdtempSync(join(tmpdir(), 'chamber-native-'))
  : resolve(__dirname, '../dist', label);
const cwd = resolve(__dirname, '../rust');
const isolated = { cwd: dir, encoding: 'utf8', env: { SystemRoot: env.SystemRoot, PATH: '' } };
try {
  const log = execFileSync(
    'cargo',
    [
      'build',
      '--release',
      '--locked',
      '--bin',
      'chamber-connector',
      '--message-format=json-render-diagnostics',
    ],
    {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const target = log
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(
      (x) =>
        x.reason === 'compiler-artifact' && x.target.name === 'chamber-connector' && x.executable,
    );
  assert(target, 'Missing Cargo executable');
  mkdirSync(dir, { recursive: true });
  const output = join(dir, windows ? 'chamber-connector.exe' : 'chamber-connector');
  copyFileSync(target.executable, output);
  if (mac) {
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', output], { stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', output], { stdio: 'inherit' });
  }
  const help = execFileSync(output, ['--help'], isolated);
  for (const cmd of [
    'pair',
    'desktop',
    'run',
    'install',
    'status',
    'start',
    'stop',
    'uninstall',
    'update',
  ])
    assert.ok(help.includes('chamber-connector ' + cmd));
  assert.equal(execFileSync(output, ['--version'], isolated).trim(), version || 'dev');
  const bytes = statSync(output).size;
  assert.ok(bytes > 0 && bytes <= release.maxBytes, 'Invalid binary size');
  const file = key
    ? release.writeRelease(out, version, readFileSync(output), key.privateKey, platform, bundle)
    : output;
  if (!key && bundle) writeFileSync(join(dir, bundle.file), bundle.data);
  console.log(
    label,
    'Rust',
    version || 'dev',
    bytes,
    'bytes',
    file,
    'optional Claude SDK',
    bundle?.data.length || 0,
  );
} finally {
  if (key) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
