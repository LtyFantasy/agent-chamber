/** @jest-environment node */
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import lock from '../../../scripts/connector-release.json';
import { GET as linux } from '../src/app/connector/linux-x64/[asset]/route';
import { GET as macos } from '../src/app/connector/macos-arm64/[asset]/route';
import { GET } from '../src/app/connector/windows-x64/[asset]/route';

const initialEnv = process.env;
const manifest = 'rust-release.json';
const exe = 'chamber-connector-1.2.3.exe';
let root: string;
let directory: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'chamber download-')));
  directory = join(root, '发布目录');
  await fs.mkdir(directory);
  process.env = { ...initialEnv, CHAMBER_CONNECTOR_DIR: directory };
});

afterEach(async () => {
  process.env = initialEnv;
  jest.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function get(asset: string, options?: RequestInit) {
  const request = new Request('https://example.test/connector/windows-x64/' + asset, options);
  return GET(request, { params: Promise.resolve({ asset }) });
}

async function expectMissing(asset: string) {
  const response = await get(asset);
  expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.body).toBeNull();
}

it('reads signed metadata without upstream I/O and only fetches an explicitly enabled, exact GET', async () => {
  const { manifest: current, sdk } = lock.channels['windows-x64'];
  const program = 'chamber-connector-' + current.version + '.exe';
  const component = 'claude-sdk-' + sdk.sha256 + '.zst';
  const cache = join(root, 'cache');
  await fs.mkdir(cache);
  process.env.CHAMBER_CONNECTOR_CACHE = cache;
  const upstream = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('private-upstream'));
  await fs.writeFile(join(directory, manifest), JSON.stringify(current) + '\n');
  // A self-managed directory with identical metadata must remain read-only.
  await expectMissing(program);
  await fs.writeFile(join(directory, '.on-demand-' + current.sha256), '');
  expect(await (await get(manifest)).json()).toEqual(current);
  await expectMissing('release.json');
  await expectMissing('chamber-connector-0.0.1.exe');
  await expectMissing('claude-sdk-' + lock.channels['linux-x64'].sdk.sha256 + '.zst');
  for (const [name, bytes] of [
    [program, current.bytes],
    [component, sdk.bytes],
  ] as const) {
    const head = await get(name, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get('content-length')).toBe(String(bytes));
  }
  expect(upstream).not.toHaveBeenCalled();
  const failure = await get(program);
  expect(failure.status).toBe(503);
  expect(failure.body).toBeNull();
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(String(upstream.mock.calls[0][0])).toBe(
    'https://github.com/LtyFantasy/agent-chamber/releases/download/v' +
      lock.version +
      '/chamber-connector-' +
      current.version +
      '-windows-x64.exe',
  );
  expect(await fs.readdir(cache)).toEqual([]);
  await fs.writeFile(join(directory, manifest), '{}');
  await expectMissing(program);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('serves only content-addressed Claude bundles in their own platform channel', async () => {
  const asset = 'claude-sdk-' + '0abc'.repeat(16) + '.zst';
  await fs.writeFile(join(directory, asset), 'fixture');
  const response = await get(asset);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('fixture');
  expect((await get(asset, { method: 'HEAD' })).body).toBeNull();
  await fs.truncate(join(directory, asset), 64 * 1024 * 1024 + 1);
  await expectMissing(asset);
});

it('keeps the Node update manifest separate and never falls back across generations', async () => {
  await fs.writeFile(join(directory, 'release.json'), 'node');
  await expectMissing(manifest);
  await fs.writeFile(join(directory, manifest), 'rust');
  expect(await (await get('release.json')).text()).toBe('node');
  expect(await (await get(manifest)).text()).toBe('rust');
  await fs.unlink(join(directory, 'release.json'));
  await expectMissing('release.json');
  await expectMissing('rust-release.json.bak');
});

it('serves exact manifest and binary bytes from the configured runtime directory', async () => {
  const json = JSON.stringify({ schema: 1, version: '1.2.3' }) + '\n';
  await fs.writeFile(join(directory, manifest), json);
  const response = await get(manifest);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(json)));
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await response.text()).toBe(json);

  const bytes = Buffer.alloc(160 * 1024 + 7, 0xab);
  await fs.writeFile(join(directory, exe), bytes);
  const binary = await get(exe);
  expect(binary.status).toBe(200);
  expect(binary.headers.get('content-type')).toBe('application/octet-stream');
  expect(binary.headers.get('content-disposition')).toBe(`attachment; filename="${exe}"`);
  expect(binary.headers.get('content-length')).toBe(String(bytes.length));
  expect(binary.headers.get('cache-control')).toContain('no-transform');
  expect(binary.headers.get('x-content-type-options')).toBe('nosniff');
  expect(bytes.equals(Buffer.from(await binary.arrayBuffer()))).toBe(true);
});

it('only accepts exact, canonical filenames before opening a file', async () => {
  await fs.writeFile(join(root, manifest), 'outside');
  await fs.writeFile(join(directory, 'secret.pem'), 'private');
  const open = jest.spyOn(fs, 'open');
  for (const asset of [
    'secret.pem',
    'claude-sdk-latest.zst',
    'claude-sdk-' + 'a'.repeat(63) + '.zst',
    'claude-sdk-' + 'A'.repeat(64) + '.zst',
    'claude-sdk-' + 'a'.repeat(64) + '.zip',
    '../release.json',
    '..\\release.json',
    '%2e%2e%2frelease.json',
    'release.json.bak',
    'chamber-connector.exe',
    'chamber-connector-01.2.3.exe',
    'chamber-connector-1.0.00.exe',
    'chamber-connector-1.9007199254740992.3.exe',
    'chamber-connector-1.2.exe',
    'chamber-connector-1.2.3-dev.exe',
    'chamber-connector-1.2.3.EXE',
  ]) {
    await expectMissing(asset);
  }
  expect(open).not.toHaveBeenCalled();
  const max = 'chamber-connector-0.9007199254740991.0.exe';
  await fs.writeFile(join(directory, max), 'valid');
  expect(await (await get(max)).text()).toBe('valid');
});

it('never falls back to the process directory or discloses filesystem errors', async () => {
  await expectMissing(manifest);
  await fs.writeFile(join(directory, manifest), 'ok');
  delete process.env.CHAMBER_CONNECTOR_DIR;
  await expectMissing(manifest);
  process.env.CHAMBER_CONNECTOR_DIR = '.';
  await expectMissing(manifest);
  process.env.CHAMBER_CONNECTOR_DIR = join(directory, 'missing');
  await expectMissing(manifest);
});

it('refuses directories, hard links and linked release trees', async () => {
  const outside = join(root, 'private');
  await fs.writeFile(outside, 'private');
  await fs.link(outside, join(directory, manifest));
  await expectMissing(manifest);
  await fs.mkdir(join(directory, exe));
  await expectMissing(exe);
  if (process.platform !== 'win32') {
    await fs.unlink(join(directory, manifest));
    await fs.symlink(outside, join(directory, manifest));
    await expectMissing(manifest);
  }
  const linked = join(root, 'linked');
  await fs.symlink(directory, linked, 'junction');
  await fs.writeFile(join(directory, 'chamber-connector-1.0.0.exe'), 'ok');
  process.env.CHAMBER_CONNECTOR_DIR = linked;
  await expectMissing('chamber-connector-1.0.0.exe');
});

it('rejects a file swapped between pathname validation and open without reading it', async () => {
  await fs.writeFile(join(directory, manifest), 'valid');
  const outside = join(root, 'private');
  await fs.writeFile(outside, 'private');
  const handle = await fs.open(outside, 'r');
  const read = jest.spyOn(handle, 'read');
  jest.spyOn(fs, 'open').mockResolvedValueOnce(handle);
  await expectMissing(manifest);
  expect(read).not.toHaveBeenCalled();
  expect(handle.fd).toBe(-1);
});

it('rejects empty and oversized files and accepts the inclusive limits without buffering', async () => {
  for (const [asset, limit] of [
    [manifest, 16 * 1024],
    [exe, 150 * 1024 * 1024],
  ] as const) {
    const path = join(directory, asset);
    await fs.writeFile(path, '');
    await expectMissing(asset);
    await fs.truncate(path, limit + 1);
    await expectMissing(asset);
    await fs.truncate(path, limit);
    const response = await get(asset, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get('content-length')).toBe(String(limit));
  }
});

it.each(['cancel', 'abort', 'error'])('closes the verified handle on %s', async (action) => {
  const path = join(directory, exe);
  await fs.writeFile(path, Buffer.alloc(512 * 1024));
  const handle = await fs.open(path, 'r');
  const close = jest.spyOn(handle, 'close');
  jest.spyOn(fs, 'open').mockResolvedValueOnce(handle);
  const controller = new AbortController();
  if (action === 'error') jest.spyOn(handle, 'read').mockRejectedValueOnce(new Error(path));
  const response = await get(exe, { signal: controller.signal });
  const reader = response.body!.getReader();
  if (action === 'error') {
    await expect(reader.read()).rejects.toThrow(/^Download interrupted$/);
  } else {
    expect((await reader.read()).value!.length).toBeLessThan(512 * 1024);
    if (action === 'cancel') await reader.cancel();
    else {
      controller.abort();
      await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    }
  }
  expect(close).toHaveBeenCalledTimes(1);
  await close.mock.results[0].value;
  expect(handle.fd).toBe(-1);
});

it('isolates Linux and Windows channels, suffixes and individual manifests', async () => {
  const request = (asset: string) =>
    linux(new Request('https://example.test/connector/linux-x64/' + asset), {
      params: Promise.resolve({ asset }),
    });
  const bin = exe.slice(0, -4);
  for (const item of [manifest, exe, bin]) await fs.writeFile(join(directory, item), 'windows');
  expect((await request(manifest)).status).toBe(404);
  await expectMissing(bin);
  const linuxDir = join(root, 'linux');
  await fs.mkdir(linuxDir);
  process.env.CHAMBER_LINUX_CONNECTOR_DIR = linuxDir;
  for (const item of [manifest, exe, bin]) await fs.writeFile(join(linuxDir, item), 'linux');
  for (const name of [exe, '../release.json', 'chamber-connector-01.2.3', bin + '.sh'])
    expect((await request(name)).status).toBe(404);
  expect(await (await request(bin)).text()).toBe('linux');
  expect(await (await request(manifest)).text()).toBe('linux');
  expect(await (await get(manifest)).text()).toBe('windows');
});

it('serves macOS only from its own release directory even for identical Linux filenames', async () => {
  const request = (asset: string, method = 'GET') =>
    macos(new Request('https://example.test/connector/macos-arm64/' + asset, { method }), {
      params: Promise.resolve({ asset }),
    });
  const bin = 'chamber-connector-1.2.3';
  delete process.env.CHAMBER_MACOS_CONNECTOR_DIR;
  process.env.CHAMBER_LINUX_CONNECTOR_DIR = directory;
  for (const asset of [manifest, bin]) {
    await fs.writeFile(join(directory, asset), 'another platform');
    expect((await request(asset)).status).toBe(404);
  }
  const macDir = join(root, 'Apple Silicon');
  await fs.mkdir(macDir);
  process.env.CHAMBER_MACOS_CONNECTOR_DIR = macDir;
  await fs.writeFile(join(macDir, manifest), '{"platform":"darwin-arm64"}');
  await fs.writeFile(join(macDir, bin), 'macos');
  await fs.writeFile(join(macDir, exe), 'wrong suffix');
  for (const name of [exe, '../release.json', bin + '.pkg', 'chamber-connector-1.2.03'])
    expect((await request(name)).status).toBe(404);
  expect(await (await request(manifest)).json()).toEqual({ platform: 'darwin-arm64' });
  const head = await request(bin, 'HEAD');
  expect(head.body).toBeNull();
  expect(head.headers.get('content-length')).toBe('5');
  expect(head.headers.get('content-disposition')).toBe(`attachment; filename="${bin}"`);
  expect(await (await request(bin)).text()).toBe('macos');
});
