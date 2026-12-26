/** RH-05a. The signing key stays on the release machine. Only SPKI and signatures travel. */
const {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} = require('node:crypto');
const {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} = require('node:fs');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { parseArgs } = require('node:util');

const maxBytes = 150 * 1024 * 1024;
const workspace = realpathSync(resolve(__dirname, '../../..'));

function options(args) {
  if (!args.length) return {};
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      'generate-key': { type: 'string' },
      release: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (tokens.length === 1 && values['generate-key']) return { generateKey: values['generate-key'] };
  const { release, out } = values;
  if (tokens.length !== 2 || !release || !out?.trim())
    throw Error(
      'Use --release <version> --out <empty directory> or --generate-key <absolute path>.',
    );
  const parts = release.split('.');
  if (
    parts.length !== 3 ||
    parts.some((v) => !/^(0|[1-9][0-9]*)$/.test(v) || !Number.isSafeInteger(Number(v)))
  )
    throw Error('Use a stable release version such as 1.2.3.');
  return { version: release, out: resolve(out) };
}

// Support both the private outer Git root and an exported standalone workspace.
// Check both lexical and resolved parents so a junction cannot point back into source.
function checkKeyPath(file) {
  if (!file || !isAbsolute(file)) throw Error('An absolute key path is required.');
  if (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(file))
    throw Error('Use a local file on a drive.');
  for (let dir of [dirname(file), realpathSync(dirname(file))]) {
    const rel = relative(workspace, dir);
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
      throw Error('Do not store a signing key inside the workspace.');
    for (;;) {
      if (existsSync(join(dir, '.git'))) throw Error('Do not store a signing key in Git.');
      const parent = dirname(dir);
      if (dir === parent) break;
      dir = parent;
    }
  }
}

/** Create once in an existing private directory. On Windows its ACL is inherited. */
function generateKey(file) {
  try {
    checkKeyPath(file);
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch {
    throw Error('Use an unused absolute path in an existing private directory outside Git.');
  }
}

function signingKey(file) {
  try {
    checkKeyPath(file);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw Error('Invalid key file.');
    if (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))
      throw Error('Private file required');
    const privateKey = createPrivateKey({ key: readFileSync(file), format: 'pem' });
    if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('Invalid key type.');
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    return { privateKey, publicKey: publicKey.toString('base64') };
  } catch {
    // Never include filesystem/OpenSSL diagnostics, a key path or key material in build logs.
    throw Error('Set CHAMBER_CONNECTOR_SIGNING_KEY to an absolute Ed25519 PEM path outside Git.');
  }
}

function prepareOutput(out) {
  mkdirSync(out, { recursive: true });
  if (!lstatSync(out).isDirectory() || readdirSync(out).length)
    throw Error('Release output must be an empty directory.');
}

/** Sign the exact native bytes. Publish the manifest last, with no replacement of existing files. */
function writeRelease(out, version, binary, privateKey, platform = 'win32-x64', bundle = null) {
  if (!['win32-x64', 'linux-x64', 'darwin-arm64'].includes(platform))
    throw Error('Unexpected platform');
  const bytes = binary.length;
  if (!bytes || bytes > maxBytes) throw Error('Invalid binary size.');
  const schema = 1;
  const sha256 = createHash('sha256').update(binary).digest('hex');
  const payload = Buffer.from(JSON.stringify([schema, platform, version, bytes, sha256]), 'utf8');
  const signature = sign(null, payload, privateKey).toString('base64');
  const manifest = { schema, platform, version, bytes, sha256, signature };
  prepareOutput(out);
  const exe = join(out, 'chamber-connector-' + version + (platform === 'win32-x64' ? '.exe' : ''));
  if (bundle) {
    const digest = createHash('sha256').update(bundle.data).digest('hex');
    if (bundle.file !== 'claude-sdk-' + digest + '.zst' || bundle.data.length > 64 * 1024 * 1024)
      throw Error('Invalid SDK bundle.');
    writeFileSync(join(out, bundle.file), bundle.data, { flag: 'wx', mode: 0o644 });
  }
  writeFileSync(exe, binary, { flag: 'wx', mode: 0o755 });
  writeFileSync(join(out, 'rust-release.json'), JSON.stringify(manifest) + '\n', { flag: 'wx' });
  return exe;
}

module.exports = { options, generateKey, signingKey, prepareOutput, writeRelease, maxBytes };
