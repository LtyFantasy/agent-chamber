const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { join, dirname } = require('node:path');
const {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  symlinkSync,
} = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { MediaRelay } = require('../dist/media-relay');
const { SessionMedia } = require('../dist/codex-media');
const { Journal } = require('../dist/journal');
const { localReference, readMedia, saveCopy } = require('../dist/media-files');
const {
  MAX_ATTACHMENT_BYTES,
  OUTPUT_CHUNK_BYTES,
  messageSchema,
} = require('@agent-chamber/remote-protocol');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2F8QAAAAASUVORK5CYII=',
  'base64',
);
const msg = (text = '', messageId = 'msg') => ({
  messageId,
  role: 'user',
  turnId: 'turn',
  status: 'completed',
  at: new Date().toISOString(),
  text,
});
const target = {
  nativeId: 'thread',
  installationId: 'install',
  workspaceId: 'workspace',
  runtimeId: 'runtime',
};
const part = (kind = 'file', name = 'sample.txt', size = 4) => ({
  kind,
  name,
  id: randomUUID(),
  size,
  status: 'ready',
});
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(15);
  }
  throw Error('Timeout');
}

async function setup(t, reader) {
  const root = mkdtempSync(join(__dirname, 'assets-'));
  const folder = join(root, 'project');
  mkdirSync(folder);
  const cwd = realpathSync.native(folder),
    info = statSync(cwd, { bigint: true });
  const grant = { cwd, identity: info.dev + ':' + info.ino };
  const uploads = [],
    downloads = [],
    updates = [],
    bodies = new Map();
  const token = randomUUID(),
    stream = randomUUID(),
    key = randomBytes(32).toString('base64');
  const database = join(root, 'device.sqlite');
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET') {
      const id = url.pathname.split('/').at(-2);
      assert.equal(url.pathname, '/api/v1/remote/device/attachments/' + id + '/content');
      downloads.push([id, url.searchParams.get('commandId')]);
      const bytes = bodies.get(id);
      if (bytes === 'redirect') return res.writeHead(302, { Location: '/unexpected' }).end();
      if (!bytes) return res.writeHead(404).end();
      res.writeHead(200, { 'content-length': bytes.length }).end(bytes);
      return;
    }
    assert.equal(url.pathname, '/api/v1/remote/device/attachments');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), { headers: req.headers }).formData();
    assert.deepEqual(JSON.parse(form.get('target')), target);
    const id = form.get('attachmentId'),
      file = form.get('file');
    const bytes = Buffer.from(await file.arrayBuffer());
    uploads.push({ id, bytes });
    res.writeHead(201, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        data: {
          id,
          name: file.name,
          kind: file.type.startsWith('image/') ? 'image' : 'file',
          mime: file.type,
          status: 'ready',
          size: bytes.length,
        },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = { server: 'http://127.0.0.1:' + server.address().port, token };
  let journal;
  const open = () => {
    const initialize = !journal;
    journal?.close();
    journal = new Journal(database, stream, key, initialize);
    const relay = new MediaRelay(config, journal);
    relay.online();
    const media = new SessionMedia(
      grant,
      target,
      relay,
      (m) => updates.push(messageSchema.parse(m)),
      reader,
    );
    return { media, relay };
  };
  const { media, relay } = open();
  t.after(() => {
    media.clear();
    relay.offline();
    server.closeAllConnections();
    server.close();
    journal.close();
    assert.equal(dirname(root), __dirname);
    rmSync(root, { recursive: true, maxRetries: 4, force: true });
  });
  return { root, cwd, grant, media, relay, uploads, downloads, updates, bodies, open, database };
}

test('deferred native image waits for ACK, validates its reference and reads command output only on demand', async (t) => {
  const reads = [];
  const { media, relay, updates, uploads } = await setup(t, {
    read: async (method, params) => {
      reads.push({ method, params });
      if (method === 'thread/images/read')
        return { url: 'data:image/png;base64,' + png.toString('base64') };
      return {
        data: [
          {
            turnId: 'turn',
            item: { type: 'commandExecution', id: 'cmd', aggregatedOutput: 'partial result' },
          },
        ],
      };
    },
  });
  const ref = { turnId: 'turn', itemId: 'img', index: 1, sourceKey: 'key' };
  const projected = media.project(msg('caption', 'img'), {
    type: 'userMessage',
    content: [
      { type: 'text', text: 'caption' },
      { type: 'image', imageRef: ref },
    ],
  });
  const cmd = media.project(
    { ...msg('Command', 'cmd'), role: 'tool' },
    { type: 'commandExecution', outputDeferred: true },
  );
  assert.equal(reads.length, 0);
  relay.committed({ messages: [projected, cmd] }, 4);
  relay.acknowledged(4);
  await until(() => updates.length === 1);
  assert.equal(updates[0].attachments[0].status, 'ready');
  assert.deepEqual(reads[0], {
    method: 'thread/images/read',
    params: { threadId: 'thread', ...ref },
  });
  assert.deepEqual(uploads[0].bytes, png);
  const action = {
    kind: 'fetch',
    messageId: 'cmd',
    attachmentId: cmd.attachments[0].id,
    offset: 0,
  };
  await media.fetch(randomUUID(), action, () => true);
  assert.deepEqual(reads[1], {
    method: 'thread/items/read',
    params: { threadId: 'thread', turnId: 'turn', itemIds: ['cmd'], deferImages: true },
  });
  assert.equal(uploads.at(-1).bytes.toString(), 'partial result');
  const wrong = media.project(msg('', 'other'), {
    type: 'userMessage',
    content: [{ type: 'image', imageRef: ref }],
  });
  relay.committed({ messages: [wrong] }, 5);
  relay.acknowledged(5);
  await until(() => updates.length === 2);
  assert.equal(updates[1].attachments[0].status, 'unavailable');
  assert.equal(reads.length, 2);
});

test('inline, local and generated images wait for ACK, never enter control frames and replay by stable ID', async (t) => {
  const { root, cwd, media, relay, uploads, updates, open, database } = await setup(t);
  const path = join(root, 'camera.png');
  writeFileSync(path, png);
  const content = [
    { type: 'image', url: 'data:image/png;base64,' + png.toString('base64') },
    { type: 'localImage', path },
  ];
  const native = { type: 'userMessage', content };
  const first = media.project(msg(), native);
  const generated = { type: 'imageGeneration', result: png.toString('base64') };
  const second = media.project(msg('', 'generation'), generated);
  const external = media.project(msg('', 'blocked'), { type: 'imageGeneration', savedPath: path });
  const remote = media.project(msg('', 'external'), {
    type: 'userMessage',
    content: [{ type: 'image', url: 'https://invalid.example/a.png' }],
  });
  assert.equal(first.attachments.length, 2);
  assert.ok(!JSON.stringify(first).includes('base64'));
  assert.ok(!JSON.stringify(first).includes(cwd));
  relay.committed({ messages: [first, second, external, remote] }, 7);
  relay.acknowledged(6);
  assert.equal(uploads.length, 0);
  relay.acknowledged(7);
  await until(() => updates.length === 5);
  assert.equal(uploads.length, 3);
  for (const upload of uploads) assert.deepEqual(upload.bytes, png);
  assert.equal(updates.at(-1).attachments[0].status, 'unavailable');
  assert.equal(updates.at(-2).attachments[0].status, 'unavailable');
  assert.ok(updates[1].attachments.every((p) => p.status === 'ready'));
  relay.offline();
  media.clear();
  unlinkSync(path);
  const next = open();
  const restored = next.media.project(msg(), native);
  assert.deepEqual(restored.attachments, updates[1].attachments);
  next.relay.committed({ messages: [restored] }, 8);
  next.relay.acknowledged(8);
  await delay(40);
  assert.equal(uploads.length, 3);
  assert.ok(!readFileSync(database).includes('camera.png'));
  next.relay.offline();
});

test('Markdown files use current bytes only on demand, never use bare paths, foreign roots, or stale IDs', async (t) => {
  const { cwd, media, uploads } = await setup(t);
  const text =
    'file.png [outside](../other) [page](https://example.org) [code](<dir file.png#L17>)';
  const message = media.project(msg(text), { type: 'agentMessage' });
  const [file] = message.attachments;
  assert.equal(message.attachments.length, 1);
  assert.equal(file.kind, 'reference');
  assert.equal(file.line, 17);
  assert.equal(uploads.length, 0);
  const path = join(cwd, 'dir file.png');
  const action = { kind: 'fetch', messageId: 'msg', attachmentId: file.id };
  const fetch = (extra = {}) => media.fetch(randomUUID(), { ...action, ...extra }, () => true);
  writeFileSync(path, 'new');
  await assert.rejects(fetch({ messageId: 'other' }));
  await assert.rejects(fetch({ attachmentId: randomUUID() }));
  await fetch();
  writeFileSync(path, 'latest');
  await fetch();
  assert.deepEqual(
    uploads.map((u) => u.bytes.toString()),
    ['new', 'latest'],
  );
  unlinkSync(path);
  await assert.rejects(fetch());
  assert.equal(uploads.length, 2);
  assert.equal(localReference(cwd, 'file:///C:/outside.txt'), undefined);
  assert.equal(localReference(cwd, 'file.txt:secret'), undefined);
  assert.equal(localReference(cwd, '\\\\server\\private'), undefined);
});

test('tool output is a byte-addressed bounded stream, without automatic upload', async (t) => {
  const { media, uploads } = await setup(t);
  const aggregatedOutput = '甲'.repeat(12000);
  const message = media.project(msg('Command · completed'), {
    type: 'commandExecution',
    aggregatedOutput,
  });
  const [file] = message.attachments;
  assert.equal(file.size, Buffer.byteLength(aggregatedOutput));
  assert.equal(file.kind, 'output');
  assert.equal(uploads.length, 0);
  const command = randomUUID();
  const action = { kind: 'fetch', messageId: 'msg', attachmentId: file.id };
  await media.fetch(command, action, () => true);
  assert.equal(uploads[0].id, command);
  assert.equal(uploads[0].bytes.length, OUTPUT_CHUNK_BYTES);
  await media.fetch(randomUUID(), { ...action, offset: OUTPUT_CHUNK_BYTES }, () => true);
  assert.deepEqual(Buffer.concat(uploads.map((u) => u.bytes)), Buffer.from(aggregatedOutput));
  await assert.rejects(media.fetch(randomUUID(), { ...action, offset: file.size }, () => true));
});

test('image-only and mixed sends preserve real inputs and scope same-name files and echo across restart', async (t) => {
  const { media, relay, bodies, downloads, uploads, open } = await setup(t);
  const image = part('image', 'photo.png', png.length),
    file1 = part(),
    file2 = part();
  bodies.set(image.id, png);
  bodies.set(file1.id, Buffer.from('abcd'));
  bodies.set(file2.id, Buffer.from('efgh'));
  const cmd = randomUUID();
  const input = await media.inputs(cmd, { text: '', attachments: [image] }, () => true);
  assert.equal(input.length, 1);
  assert.equal(input[0].type, 'localImage');
  assert.deepEqual(readFileSync(input[0].path), png);
  const mixed = await media.inputs(
    cmd,
    { text: 'read', attachments: [file1, image, file2] },
    () => true,
  );
  assert.equal(mixed[1].type, 'localImage');
  const paths = [...mixed[0].text.matchAll(/<([^>]+)>/g)].map((m) => m[1]);
  assert.deepEqual(
    paths.map((path) => readFileSync(path, 'utf8')),
    ['abcd', 'efgh'],
  );
  assert.ok(downloads.every(([, id]) => id === cmd));
  assert.equal(readFileSync(join(paths[0], '..', '..', '.gitignore'), 'utf8'), '*\n');
  assert.equal(downloads.length, 3, 'a complete image copy is reused on retry');
  relay.offline();
  const next = open();
  const echo = next.media.project(msg(mixed[0].text), { type: 'userMessage', content: mixed });
  assert.equal(echo.text, 'read');
  assert.deepEqual(
    new Set(echo.attachments.map((p) => p.id)),
    new Set([file1.id, file2.id, image.id]),
  );
  assert.equal(uploads.length, 0);
  const forged = next.media.project(msg(mixed[0].text.replace(file1.id, randomUUID())), {
    type: 'userMessage',
  });
  assert.deepEqual(
    forged.attachments.map((p) => p.id),
    [file2.id],
  );
  await assert.rejects(readMedia(next.media.grant, paths[0]));
  next.relay.offline();
});

test('refuse jumps, over-limit reads, redirected downloads and partial sends', async (t) => {
  const { root, cwd, grant, media, bodies } = await setup(t);
  const other = join(root, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'file.txt'), 'unavailable');
  symlinkSync(other, join(cwd, 'junction'), 'junction');
  await assert.rejects(readMedia(grant, join(cwd, 'junction', 'file.txt')));
  await assert.rejects(saveCopy(grant, join(cwd, 'junction'), part(), Buffer.from('data')));
  const big = join(cwd, 'big');
  writeFileSync(big, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
  await assert.rejects(readMedia(grant, big));
  const first = part(),
    missing = part();
  bodies.set(first.id, Buffer.from('data'));
  await assert.rejects(
    media.inputs(randomUUID(), { text: '', attachments: [first, missing] }, () => true),
  );
  bodies.set(missing.id, 'redirect');
  await assert.rejects(
    media.inputs(randomUUID(), { text: '', attachments: [missing] }, () => true),
  );
  writeFileSync(join(media.folder, first.id, first.name), 'oops');
  await assert.rejects(media.inputs(randomUUID(), { text: '', attachments: [first] }, () => true));
  await assert.rejects(media.inputs(randomUUID(), { text: '', attachments: [first] }, () => false));
});
