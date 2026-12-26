const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');
const QRCode = require('qrcode');
const { authorizeDevice } = require('../dist/authorization');

const origin = 'https://example.org:8443';
const workspaces = [
  {
    installationId: randomUUID(),
    workspaceId: randomUUID(),
    harness: 'codex',
    label: '项目',
    create: true,
  },
];

function fixture(t) {
  const start = {
    linkId: randomUUID(),
    userCode: 'ABCD23',
    deviceCode: randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 300000).toISOString(),
    intervalSeconds: 3,
  };
  const approval = {
    status: 'approved',
    approvalId: randomUUID(),
    account: 'Alice (alice)',
    confirmOnDevice: false,
  };
  const claim = { endpointId: randomUUID() };
  const output = [],
    links = [],
    waits = [],
    requests = [];
  const replies = [start, approval, claim];
  const controller = new AbortController();
  const ui = {
    interactive: () => true,
    columns: () => 80,
    write: (line) => output.push(line),
    open: (url) => links.push(url) > 0,
    async wait(ms) {
      waits.push(ms);
      assert.ok(waits.length < 10, 'unexpected retry loop');
    },
    async confirm() {
      assert.fail('unexpected confirmation prompt');
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: url.href, body: JSON.parse(options.body), redirect: options.redirect });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (reply instanceof Response) return reply;
    return Response.json({ data: reply });
  });
  const run = (browser = true, server = origin) =>
    authorizeDevice(server, 'PC', workspaces, browser, controller.signal, ui);
  return { start, approval, claim, output, links, waits, requests, replies, controller, ui, run };
}

test('one same-origin browser and QR link, pending then direct approval and idempotent recovery', async (t) => {
  const f = fixture(t);
  f.replies.splice(1, 0, { status: 'pending' }, new Response('', { status: 503 }));
  f.replies.splice(-1, 0, new TypeError('reply lost after commit'));
  const { endpointId, token } = await f.run();
  assert.equal(endpointId, f.claim.endpointId);
  assert.match(token, /^rh1_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(token.slice(4), f.start.deviceCode);
  const link = origin + '/remote#connect=' + f.start.linkId;
  assert.deepEqual(f.links, [link]);
  assert.ok(f.output.includes(link));
  assert.ok(f.output.some((line) => line.includes(f.start.userCode)));
  assert.ok(
    f.output.some(
      (line) => line.includes('\x1b[38;2;0;0;0;48;2;255;255;255m') && /[▀▄█]/u.test(line),
    ),
  );
  const qr = await QRCode.toString(link, { type: 'utf8', margin: 4 });
  assert.ok(f.output.map(stripVTControlCharacters).includes(qr));
  assert.ok(!f.output.join('').includes(token));
  assert.ok(!f.output.join('').includes(f.start.deviceCode));
  assert.deepEqual(f.waits, [3000, 3000, 3000, 3000]);
  const base = origin + '/api/v1/remote/authorizations/';
  const { deviceCode } = f.start;
  const { approvalId } = f.approval;
  assert.deepEqual(f.requests, [
    { url: base + 'start', redirect: 'manual', body: { name: 'PC', workspaces } },
    ...Array(3).fill({ url: base + 'poll', redirect: 'manual', body: { deviceCode } }),
    ...Array(2).fill({
      url: base + 'claim',
      redirect: 'manual',
      body: { deviceCode, approvalId, token },
    }),
  ]);
});

test('device-only authorization includes the requested exclusions and no project paths', async (t) => {
  const f = fixture(t);
  const discovery = { excludedHarnesses: ['kimi-web'] };
  const result = await authorizeDevice(
    origin,
    'PC',
    [],
    true,
    f.controller.signal,
    f.ui,
    discovery,
  );
  assert.equal(result.endpointId, f.claim.endpointId);
  assert.deepEqual(f.requests[0].body, { name: 'PC', workspaces: [], discovery });
  assert.ok(f.output.some((line) => /自动发现所有项目.*codex.*kimi-desktop/.test(line)));
  assert.ok(!f.output.some((line) => line.includes('kimi-web')));
  await assert.rejects(authorizeDevice(origin, 'PC', [], true, f.controller.signal, f.ui));
  await assert.rejects(
    authorizeDevice(origin, 'PC', workspaces, true, f.controller.signal, f.ui, discovery),
  );
});

test('manual entry requires a local account check, including when launching the browser fails', async (t) => {
  const f = fixture(t);
  f.approval.confirmOnDevice = true;
  f.ui.open = () => {
    throw new Error('private OS error');
  };
  f.ui.confirm = async () => {
    assert.ok(f.output.some((line) => line.includes(f.approval.account)));
    assert.equal(f.requests.length, 2);
    return true;
  };
  assert.equal((await f.run()).endpointId, f.claim.endpointId);
  assert.ok(f.output.some((line) => line.includes(f.start.userCode)));
  assert.ok(f.output.some((line) => /[▀▄█]/u.test(line)));
  assert.doesNotMatch(f.output.join(''), /private OS error/);
});

test('declining locally, no browser and narrow terminal never claim a device', async (t) => {
  const f = fixture(t);
  f.ui.columns = () => 24;
  f.approval.confirmOnDevice = true;
  f.ui.confirm = async () => false;
  await assert.rejects(f.run(false), /Local confirmation/);
  assert.deepEqual(f.links, []);
  assert.equal(f.requests.length, 2);
  assert.ok(f.output.some((line) => line.includes(f.start.userCode)));
  assert.doesNotMatch(f.output.join(''), /[▀▄█]/u);
});

for (const [reason, reply] of Object.entries({
  expired: { status: 'expired' },
  denied: { status: 'denied' },
  redirect: Response.redirect('https://elsewhere.example'),
  unsafeAccount: {
    status: 'approved',
    approvalId: randomUUID(),
    account: 'wrong\x1b[2J',
    confirmOnDevice: true,
  },
})) {
  test('stop before claim on ' + reason, async (t) => {
    const f = fixture(t);
    f.replies[1] = reply;
    await assert.rejects(f.run(false));
    assert.equal(f.requests.length, 2);
    assert.doesNotMatch(f.output.join(''), /wrong/);
  });
}

test('no launch for invalid origin, redirected output, past deadline or untrusted link data', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.run(true, 'file:///tmp/exe'));
  f.ui.interactive = () => false;
  await assert.rejects(f.run());
  assert.deepEqual(f.requests, []);
  f.ui.interactive = () => true;
  f.start.expiresAt = new Date(0).toISOString();
  await assert.rejects(f.run());
  f.replies.unshift({
    ...f.start,
    expiresAt: new Date(Date.now() + 300000).toISOString(),
    linkId: 'https://elsewhere.example',
  });
  await assert.rejects(f.run());
  assert.deepEqual(f.links, []);
  assert.ok(!f.output.join('').includes(f.start.userCode));
});

test('cancellation during confirmation prevents a late answer from authorizing a device', async (t) => {
  const f = fixture(t);
  f.approval.confirmOnDevice = true;
  f.ui.confirm = async () => {
    f.controller.abort();
    return true;
  };
  await assert.rejects(f.run(false), { name: 'AbortError' });
  assert.equal(f.requests.length, 2);
});
