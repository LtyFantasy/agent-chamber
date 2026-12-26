const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, realpathSync, statSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { MAX_ATTACHMENT_BYTES, messageSchema } = require('@agent-chamber/remote-protocol');
const { KimiMedia } = require('../dist/kimi-media');
const { KapHost } = require('../dist/kimi-kap');
const { MediaRelay } = require('../dist/media-relay');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL6cAAAAASUVORK5CYII=',
  'base64',
);
const live = () => true;
const message = (messageId, role = 'user', text = '') => ({
  messageId,
  role,
  text,
  turnId: 'turn',
  status: 'completed',
  at: new Date().toISOString(),
});
const native = (attachments, ...prompt_ids) => ({
  type: 'user_message',
  origin: { kind: 'user' },
  attachments,
  prompt_ids,
});
const send = (attachments, text = '') => ({
  kind: 'send',
  text,
  mode: 'auto',
  expectedTurnId: null,
  attachments,
});
const fetchAction = (message, index = 0) => ({
  kind: 'fetch',
  messageId: message.messageId,
  attachmentId: message.attachments[index].id,
});
async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Timed out waiting for a media update');
}

/** No real network. Exercise both HTTP codecs and the shared ACK queue; host discovery is tested separately. */
function fixture(t) {
  const cwd = realpathSync.native(__dirname);
  const { dev, ino } = statSync(cwd, { bigint: true });
  const grant = { cwd, identity: dev + ':' + ino };
  const target = {
    nativeId: 'session_' + randomUUID(),
    runtimeId: randomUUID(),
    installationId: 'install',
    workspaceId: 'workspace',
  };
  const origin = 'http://127.0.0.1:19873';
  const server = 'https://chamber.invalid';
  const host = new KapHost({ origin }, 'native-token');
  host.files = true;
  t.mock.method(host, 'verify', async () => {});
  const journal = new Map();
  const relay = new MediaRelay(
    { server, token: 'device-token' },
    {
      rememberMedia: (key, value) => journal.set(key, value),
      mediaReceipt: (key) => journal.get(key),
    },
  );
  relay.online();
  const reads = [],
    writes = [],
    uploads = [],
    downloads = [],
    changes = [];
  const files = new Map(),
    drafts = new Map(),
    channels = [];
  const open = (scope = target) => {
    const ch = new KimiMedia(
      grant,
      { ...scope, title: 'not a target field' },
      host,
      relay,
      (message) => changes.push(messageSchema.parse(message)),
      live,
    );
    channels.push(ch);
    return ch;
  };
  t.after(() => {
    for (const ch of channels) ch.clear();
    relay.offline();
    host.close();
  });
  const stage = (name, bytes, kind = 'file') => {
    const id = randomUUID();
    drafts.set(id, bytes);
    return { id, kind, name, size: bytes.length, status: 'ready' };
  };
  const f = {
    target,
    host,
    relay,
    reads,
    writes,
    uploads,
    downloads,
    changes,
    files,
    drafts,
    stage,
    open,
    media: open(),
  };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const u = new URL(url);
    assert.equal(opts.redirect, 'error');
    opts.signal.throwIfAborted();
    const auth = new Headers(opts.headers).get('authorization');
    if (u.origin === origin) {
      assert.equal(auth, 'Bearer native-token');
      if (opts.method === 'POST') {
        assert.equal(u.pathname, '/api/v1/files');
        const file = opts.body.get('file');
        const id = 'f_' + randomUUID();
        const bytes = Buffer.from(await file.arrayBuffer());
        uploads.push({ id, name: file.name, bytes });
        return Response.json({
          code: 0,
          data: { id, size: bytes.length, name: file.name, media_type: file.type },
        });
      }
      assert.equal(u.search, '');
      const id = u.pathname.split('/').at(-1);
      assert.equal(u.pathname, '/api/v1/sessions/' + target.nativeId + '/media/' + id);
      reads.push(id);
      if (f.read) return f.read(opts.signal);
      return files.has(id) ? new Response(files.get(id)) : new Response(null, { status: 404 });
    }
    assert.equal(u.origin, server);
    assert.equal(auth, 'Bearer device-token');
    const path = '/api/v1/remote/device/attachments';
    if (opts.method !== 'POST') {
      const id = u.pathname.split('/').at(-2);
      assert.equal(u.pathname, path + '/' + id + '/content');
      downloads.push([u.searchParams.get('commandId'), id]);
      if (f.download) return f.download(opts.signal);
      return drafts.has(id) ? new Response(drafts.get(id)) : new Response(null, { status: 404 });
    }
    assert.equal(u.pathname, path);
    assert.deepEqual(JSON.parse(opts.body.get('target')), target);
    const id = opts.body.get('attachmentId');
    const file = opts.body.get('file');
    const bytes = Buffer.from(await file.arrayBuffer());
    writes.push({ id, bytes });
    const kind = file.type.startsWith('image/') ? 'image' : 'file';
    return Response.json({
      data: { id, size: bytes.length, kind, name: file.name, status: 'ready' },
    });
  });
  return f;
}

test('pure image, pure file and same-name mixed sends bind prompt + native file, including after reconnect', async (t) => {
  const f = fixture(t);
  const pic = f.stage('pixel.png', png, 'image');
  const a = f.stage('same.txt', Buffer.from('abc'));
  const b = f.stage('same.txt', Buffer.from('def'));
  for (const parts of [[pic], [a], [a, pic, b]]) {
    const command = randomUUID();
    const text = parts.length > 1 ? 'read' : '';
    const content = await f.media.inputs(command, send(parts, text), live);
    assert.deepEqual(
      f.downloads.slice(-parts.length),
      parts.map((p) => [command, p.id]),
    );
    if (text) assert.deepEqual(content.shift(), { type: 'text', text });
    assert.equal(content.length, parts.length);
    const echo = f.uploads.slice(-parts.length).map(({ id, name, bytes }, index) => {
      const part = parts[index];
      assert.deepEqual(bytes, f.drafts.get(part.id));
      const expected =
        part.kind === 'image'
          ? { type: 'image', name, source: { kind: 'file', file_id: id } }
          : {
              type: 'file',
              name,
              size: part.size,
              file_id: id,
              media_type: 'application/octet-stream',
            };
      assert.deepEqual(content[index], expected);
      return {
        kind: part.kind,
        name,
        ordinal: index + 1,
        file_id: id,
        ...(part.kind === 'file' && { size: part.size }),
      };
    });
    const fresh = f.open({ ...f.target, runtimeId: randomUUID() });
    const result = fresh.project(message('turn:' + command), native(echo, randomUUID(), command));
    assert.deepEqual(result.attachments, parts);
    assert.equal(JSON.stringify(result).includes('file_id'), false);
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.writes, []);
});

test('replayed file IDs from other sessions, installations, workspaces or prompts cannot borrow browser copies', async (t) => {
  const f = fixture(t);
  const part = f.stage('file', Buffer.from('x'));
  const command = randomUUID();
  const [item] = await f.media.inputs(command, send([part]), live);
  const echo = [{ name: 'file', kind: 'file', ordinal: 1, file_id: item.file_id }];
  for (const field of ['nativeId', 'installationId', 'workspaceId']) {
    const ch = f.open({ ...f.target, [field]: randomUUID() });
    const result = ch.project(message('same'), native(echo, command));
    assert.equal(result.attachments[0].kind, 'reference');
    assert.notEqual(result.attachments[0].id, part.id);
  }
  const wrong = f.media.project(message('same'), native(echo, randomUUID()));
  assert.equal(wrong.attachments[0].kind, 'reference');
  const changed = f.media.project(
    message('other'),
    native([{ ...echo[0], file_id: 'f_new' }], command),
  );
  assert.equal(changed.attachments[0].kind, 'reference');
});

test('KAP files and workspace links read only on click, use a fresh command ID, reject unobserved targets', async (t) => {
  const f = fixture(t);
  const item = f.media.project(
    message('one'),
    native([{ kind: 'file', name: 'sample.txt', file_id: 'f_1', size: 3 }]),
  );
  const links = f.media.project(
    message(
      'two',
      'assistant',
      'plain.txt [outside](../outside) [site](https://invalid.test) [private](.chamber-attachments/foo) [code](<media.test.cjs#L5>)',
    ),
    { type: 'assistant_message' },
  );
  assert.equal(links.attachments.length, 1);
  assert.equal(links.attachments[0].line, 5);
  assert.equal(item.attachments[0].kind, 'reference');
  const read = (change) => f.media.fetch(randomUUID(), { ...fetchAction(item), ...change }, live);
  await assert.rejects(read({ messageId: 'two' }));
  await assert.rejects(read({ attachmentId: randomUUID() }));
  await assert.rejects(read({ offset: 1 }));
  await assert.rejects(f.media.fetch(randomUUID(), fetchAction(item), () => false));
  assert.equal(f.reads.length, 0);
  for (const value of ['one', 'two']) {
    f.files.set('f_1', Buffer.from(value));
    const command = randomUUID();
    await f.media.fetch(command, fetchAction(item), live);
    assert.deepEqual(f.writes.at(-1), { id: command, bytes: Buffer.from(value) });
  }
  await f.media.fetch(randomUUID(), fetchAction(links), live);
  assert.deepEqual(f.writes.at(-1).bytes, readFileSync(join(__dirname, 'media.test.cjs')));
  f.files.delete('f_1');
  await assert.rejects(read());
  assert.deepEqual(f.reads, ['f_1', 'f_1', 'f_1']);
  assert.equal(f.writes.length, 3);
  f.media.clear();
  await assert.rejects(read());
});

test('only explicit image parts transfer after ACK, with stable history IDs, no URL fetch or raw tool data', async (t) => {
  const f = fixture(t);
  f.files.set('f_image', png);
  f.files.set('f_bad', Buffer.from('not an image'));
  const raw = native([
    { kind: 'image', file_id: 'f_image', name: 'pixel.png' },
    { kind: 'file', file_id: 'f_text', name: 'x.txt' },
  ]);
  const msg = f.media.project(message('one'), raw);
  const tool = f.media.project(message('tool', 'tool'), {
    type: 'tool_call',
    output: 'private tool text',
    media: [
      { kind: 'image', url: 'data:image/png;base64,' + png.toString('base64') },
      { kind: 'image', file_id: 'f_bad' },
    ],
  });
  const blocked = f.media.project(
    message('bad'),
    native([
      { kind: 'image', url: 'https://invalid.example/pixel.png' },
      { kind: 'image', file_id: '../escape' },
      { kind: 'file', file_id: 'f_large', size: MAX_ATTACHMENT_BYTES + 1 },
    ]),
  );
  assert.ok(blocked.attachments.every((p) => p.status === 'unavailable'));
  assert.doesNotMatch(
    JSON.stringify([msg, tool, blocked]),
    /base64|file_id|f_image|invalid\.example|private tool text/,
  );
  f.relay.committed({ messages: [msg, tool, blocked] }, 7);
  f.relay.acknowledged(6);
  await delay(5);
  assert.equal(f.reads.length, 0);
  assert.equal(f.writes.length, 0);
  f.relay.acknowledged(7);
  await until(() => f.changes.length === 3);
  assert.deepEqual(f.reads, ['f_image', 'f_bad']);
  assert.deepEqual(
    f.writes.map((x) => x.bytes),
    [png, png],
  );
  assert.deepEqual(
    f.changes.at(-1).attachments.map((x) => x.status),
    ['ready', 'unavailable'],
  );
  f.media.clear();
  const restored = f.open({ ...f.target, runtimeId: randomUUID() }).project(message('one'), raw);
  assert.deepEqual(restored.attachments, f.changes[0].attachments);
  assert.equal(f.writes.length, 2);
});

test('KAP tool media can arrive on a partial update or on the terminal patch without a type field', async (t) => {
  const f = fixture(t);
  const first = message('early', 'tool');
  const second = message('late', 'tool');
  const streaming = f.media.project(
    { ...first, status: 'streaming' },
    {
      media: [{ kind: 'image', file_id: 'f_early' }],
      output: 'sensitive tool data',
    },
  );
  assert.equal(streaming.attachments, undefined);
  f.files.set('f_early', png);
  f.files.set('f_late', png);
  const a = f.media.project(first, { status: 'ended', outcome: 'completed' });
  const b = f.media.project(second, {
    status: 'ended',
    media: [{ kind: 'image', file_id: 'f_late' }],
  });
  assert.deepEqual(f.reads, []);
  f.relay.committed({ messages: [a, b] }, 3);
  f.relay.acknowledged(3);
  await until(() => f.changes.length === 2);
  assert.deepEqual(f.reads, ['f_early', 'f_late']);
  assert.ok(f.changes.every((m) => m.attachments[0].status === 'ready'));
  assert.doesNotMatch(JSON.stringify(f.changes), /sensitive|f_early|f_late/);
});

test('invalid size, unavailable capability, missing files, bad images or a changed turn cannot produce partial prompts', async (t) => {
  const f = fixture(t);
  const a = f.stage('a', Buffer.from('A'));
  const b = f.stage('b', Buffer.from('B'));
  const submit = (parts, current = live) =>
    f.media.inputs(randomUUID(), send(parts, 'text'), current);
  f.host.files = false;
  assert.deepEqual(f.media.capabilities, { files: false, images: false, fetch: true });
  await assert.rejects(submit([a]));
  f.host.files = true;
  await assert.rejects(submit([{ ...a, size: MAX_ATTACHMENT_BYTES + 1 }]));
  await assert.rejects(submit(Array.from({ length: 10 }, () => ({ ...a, id: randomUUID() }))));
  assert.equal(f.downloads.length, 0);
  await assert.rejects(submit([{ ...a, kind: 'image' }]));
  await assert.rejects(submit([{ ...a, size: 2 }]));
  f.drafts.delete(b.id);
  await assert.rejects(submit([a, b]));
  let current = true;
  f.download = () => {
    current = false;
    return new Response('A');
  };
  await assert.rejects(submit([a], () => current));
  assert.equal(f.uploads.length, 1);
});

test('session-only KAP download refuses unsafe IDs, large headers, oversized streams and incomplete content', async (t) => {
  const f = fixture(t);
  const read = (id) => f.host.downloadFile(f.target.nativeId, id, f.relay.signal);
  for (const invalid of ['.', '..', 'f_one/other', 'https://other', 'f_x%2fother', 'a?x'])
    await assert.rejects(read(invalid));
  assert.deepEqual(f.reads, []);
  f.read = () =>
    new Response('x', { headers: { 'content-length': String(MAX_ATTACHMENT_BYTES + 1) } });
  await assert.rejects(read('f_big'));
  f.read = () => new Response(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
  await assert.rejects(read('f_stream'));
  f.read = () => new Response('x');
  const msg = f.media.project(
    message('short'),
    native([{ kind: 'file', file_id: 'f_short', size: 2 }]),
  );
  await assert.rejects(f.media.fetch(randomUUID(), fetchAction(msg), live));
  assert.equal(f.writes.length, 0);
});

test('detaching cancels pending image work, and losing the lease aborts a draft download', async (t) => {
  const f = fixture(t);
  const raw = native([{ kind: 'image', file_id: 'f_image' }]);
  const msg = f.media.project(message('one'), raw);
  f.relay.committed({ messages: [msg] }, 1);
  f.media.clear();
  f.relay.acknowledged(1);
  const fresh = f.open({ ...f.target, runtimeId: randomUUID() });
  const a = f.stage('a', Buffer.from('A'));
  let signal;
  f.download = (active) =>
    new Promise((_, reject) => {
      signal = active;
      active.addEventListener('abort', () => reject(active.reason), { once: true });
    });
  const pending = fresh.inputs(randomUUID(), send([a]), live);
  await until(() => !!signal);
  f.relay.offline();
  await assert.rejects(pending);
  assert.ok(signal.aborted);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.reads.length, 0);
  assert.equal(f.changes.length, 0);
});
