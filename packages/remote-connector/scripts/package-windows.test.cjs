/** Standalone operator tests, using throwaway keys outside the repository. */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, createPublicKey, generateKeyPairSync, verify } = require('node:crypto');
const {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const release = require('./windows-release.cjs');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'connector release '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { dir, file: join(dir, 'operator.pem'), out: join(dir, 'release') };
}

test('developer build is explicit by omission, release needs one stable version and target', () => {
  const args = ['--release', '1.2.3', '--out', 'windows x64'];
  assert.deepEqual(release.options([]), {});
  assert.deepEqual(release.options(args), { version: '1.2.3', out: resolve('windows x64') });
  assert.deepEqual(release.options(['--generate-key', __filename]), { generateKey: __filename });
  for (const version of [
    'v1.2.3',
    '1.2',
    '1.02.3',
    '1.0.0-rc1',
    '0.1.2/..',
    '9007199254740992.0.0',
  ]) {
    assert.throws(() => release.options(['--release', version, '--out', 'out']));
  }
  assert.throws(() => release.options(['--out', 'out']));
  assert.throws(() => release.options([...args, '--release', '1.2.4']));
  assert.throws(() => release.options([...args, '--generate-key', 'operator.pem']));
});

test('only an external, unlinked Ed25519 PEM is accepted and key generation never overwrites', (t) => {
  const { dir, file } = fixture(t);
  release.generateKey(file);
  const original = readFileSync(file);
  assert.throws(() => release.generateKey(file), /unused absolute path/);
  assert.deepEqual(readFileSync(file), original);
  assert.throws(() => release.signingKey('relative.pem'), /CHAMBER_CONNECTOR_SIGNING_KEY/);
  const wrong = join(dir, 'other.pem');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  writeFileSync(wrong, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assert.throws(() => release.signingKey(wrong), {
    message: 'Set CHAMBER_CONNECTOR_SIGNING_KEY to an absolute Ed25519 PEM path outside Git.',
  });
  linkSync(file, join(dir, 'alias.pem'));
  assert.throws(() => release.signingKey(file), /CHAMBER_CONNECTOR_SIGNING_KEY/);
});

test('rejects a Git tree and a junction into it without creating a file', (t) => {
  const { dir } = fixture(t);
  const repo = join(dir, 'repo');
  const alias = join(dir, 'alias');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'nested'));
  symlinkSync(join(repo, 'nested'), alias, 'junction');
  const direct = join(repo, 'nested', 'operator.pem');
  const indirect = join(alias, 'operator.pem');
  assert.throws(() => release.generateKey(direct), /outside Git/);
  assert.throws(() => release.generateKey(indirect), /outside Git/);
  assert.deepEqual(readdirSync(alias), []);
});

test('flat package signs exact schema, platform, version, size and lowercase digest', (t) => {
  const { file, out } = fixture(t);
  release.generateKey(file);
  const { privateKey, publicKey } = release.signingKey(file);
  const verifyKey = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    type: 'spki',
    format: 'der',
  });
  assert.equal(verifyKey.asymmetricKeyType, 'ed25519');
  const body = Buffer.from('simulated binary');
  const sha256 = createHash('sha256').update(body).digest('hex');
  release.prepareOutput(out);
  assert.throws(() => release.writeRelease(out, '1.2.3', Buffer.alloc(0), privateKey), /size/);
  assert.deepEqual(readdirSync(out), []);
  release.writeRelease(out, '1.2.3', body, privateKey);
  assert.deepEqual(readdirSync(out).sort(), ['chamber-connector-1.2.3.exe', 'rust-release.json']);
  assert.deepEqual(readFileSync(join(out, 'chamber-connector-1.2.3.exe')), body);
  const manifest = JSON.parse(readFileSync(join(out, 'rust-release.json'), 'utf8'));
  const signature = Buffer.from(manifest.signature, 'base64');
  assert.equal(signature.length, 64);
  assert.deepEqual(manifest, {
    schema: 1,
    platform: 'win32-x64',
    version: '1.2.3',
    bytes: body.length,
    sha256,
    signature: signature.toString('base64'),
  });
  const message = Buffer.from(JSON.stringify([1, 'win32-x64', '1.2.3', body.length, sha256]));
  assert.equal(verify(null, message, verifyKey, signature), true);
  assert.throws(() => release.writeRelease(out, '1.2.4', body, privateKey), /empty directory/);
  assert.deepEqual(readdirSync(out).sort(), ['chamber-connector-1.2.3.exe', 'rust-release.json']);
});

test('macOS distribution channel is distinct from its signed Mach-O platform', (t) => {
  const { file, out } = fixture(t);
  release.generateKey(file);
  const { privateKey, publicKey } = release.signingKey(file);
  release.prepareOutput(out);
  const body = Buffer.from('fixture');
  for (const target of ['macos-arm64', 'darwin-x64']) {
    assert.throws(() => release.writeRelease(out, '1.2.3', body, privateKey, target), /platform/);
  }
  release.writeRelease(out, '1.2.3', body, privateKey, 'darwin-arm64');
  assert.deepEqual(readdirSync(out).sort(), ['chamber-connector-1.2.3', 'rust-release.json']);
  const { platform, sha256, signature } = JSON.parse(
    readFileSync(join(out, 'rust-release.json'), 'utf8'),
  );
  assert.equal(platform, 'darwin-arm64');
  const key = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    type: 'spki',
    format: 'der',
  });
  const valid = (os) =>
    verify(
      null,
      Buffer.from(JSON.stringify([1, os, '1.2.3', body.length, sha256])),
      key,
      Buffer.from(signature, 'base64'),
    );
  assert(valid(platform));
  assert(!valid('linux-x64'));
});

test('Claude helper is addressed by its actual contents and published before the manifest', (t) => {
  const { out } = fixture(t);
  const { privateKey } = generateKeyPairSync('ed25519');
  const body = Buffer.from('signed Rust executable');
  const data = Buffer.from('optional SDK fixture');
  const file = 'claude-sdk-' + createHash('sha256').update(data).digest('hex') + '.zst';
  assert.throws(
    () =>
      release.writeRelease(out, '1.2.3', body, privateKey, 'linux-x64', {
        file,
        data: Buffer.from('other bytes'),
      }),
    /Invalid SDK bundle/,
  );
  assert.deepEqual(readdirSync(out), []);
  release.writeRelease(out, '1.2.3', body, privateKey, 'linux-x64', { file, data });
  assert.deepEqual(readFileSync(join(out, file)), data);
  assert.deepEqual(readdirSync(out).sort(), ['chamber-connector-1.2.3', file, 'rust-release.json']);
  assert.equal(JSON.parse(readFileSync(join(out, 'rust-release.json'), 'utf8')).bytes, body.length);
});
