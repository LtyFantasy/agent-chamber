// Packaging only. Rust verifies the exact compressed bytes before it opens
// a file. No executable URLs, symlinks or shell commands in the archive.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');

function pack(root) {
  assert(
    path.isAbsolute(root) && fs.lstatSync(root).isDirectory(),
    'Use an isolated SDK build directory.',
  );
  const windows = process.platform === 'win32';
  const python = windows ? 'python.exe' : 'bin/python3.14';
  const deps = windows ? 'deps' : 'lib/python3.14/site-packages';
  const probe = [
    'import sys,os,platform',
    'from pathlib import Path',
    'from claude_agent_sdk import rename_session,get_session_info,__version__',
    'import claude_agent_sdk as sdk',
    'assert sys.version_info[:2]==(3,14) and __version__=="0.2.204"',
    'assert Path(sdk.__file__).resolve().is_relative_to(Path.cwd().resolve())',
    'print(platform.machine().lower())',
  ].join('\n');
  const arch = execFileSync(path.join(root, python), ['-I', '-B', '-X', 'utf8', '-c', probe], {
    env: { SystemRoot: process.env.SystemRoot, PATH: '' },
    cwd: root,
    encoding: 'utf8',
  }).trim();
  assert((process.arch === 'arm64' ? ['arm64', 'aarch64'] : ['amd64', 'x86_64']).includes(arch));
  const chunks = [Buffer.from('ACSDK01\n')];
  let count = 0,
    total = 0;
  function visit(rel) {
    const target = path.join(root, rel);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(target).sort()) {
        if (['__pycache__', '.git', '.cache', '_bundled'].includes(child)) continue;
        visit(rel ? rel + '/' + child : child);
      }
      return;
    }
    assert(stat.isFile());
    if (windows) {
      if (
        !(
          rel.startsWith('deps/') ||
          /^[a-z0-9_+-]+\.(dll|zip|pyd|_pth)$/i.test(rel) ||
          rel === python ||
          rel === 'LICENSE.txt'
        )
      )
        return;
    } else if (
      !(
        rel.startsWith('lib/python3.14/') ||
        /^lib\/libpython3\.14\.(so\.1\.0|dylib)$/.test(rel) ||
        rel === python ||
        /^LICENSE/i.test(rel)
      )
    )
      return;
    if (/\.pyc$|\.pyo$|(^|\/)(?:bin|Scripts)\/(?!python3\.14$)|direct_url\.json$/.test(rel)) return;
    if (rel.startsWith(deps + '/') && /(^|\/)(?:test|tests|examples)\//.test(rel)) return;
    assert(!/(^|\/)(?:claude(?:\.exe)?|\.env|\.netrc|\.npmrc|id_rsa|pythonw\.exe)$/i.test(rel));
    assert(!/[:\\\0-\x1f]/.test(rel) && !rel.split('/').some((p) => !p || p === '.' || p === '..'));
    const name = Buffer.from(rel);
    assert(name.length < 2048 && stat.size <= 64 * 1024 * 1024);
    const header = Buffer.alloc(6);
    header.writeUInt16LE(name.length, 0);
    header.writeUInt32LE(stat.size, 2);
    chunks.push(header, name, fs.readFileSync(target));
    total += stat.size;
    count++;
  }
  visit('');
  assert(count > 100 && count <= 15000 && total < 256 * 1024 * 1024);
  chunks.push(Buffer.alloc(6));
  const data = zlib.zstdCompressSync(Buffer.concat(chunks), {
    params: { [zlib.constants.ZSTD_c_compressionLevel]: 9 },
  });
  assert(data.length < 64 * 1024 * 1024);
  const digest = createHash('sha256').update(data).digest('hex');
  return { file: 'claude-sdk-' + digest + '.zst', digest, data };
}
module.exports = { pack };
if (require.main === module) {
  const p = pack(path.resolve(process.argv[2]));
  const dest = path.resolve(process.argv[3]);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, p.file), p.data, { flag: 'wx' });
  console.log(p.file, p.data.length);
}
