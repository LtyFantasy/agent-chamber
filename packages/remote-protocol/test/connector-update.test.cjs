const test = require('node:test');
const assert = require('node:assert/strict');
const {
  serverFrameSchema,
  deviceFrameSchema,
  connectorChannelSchema,
  endpointUpdateSchema,
} = require('../dist');

test('RH-32 negotiates hints without changing legacy frames or offering an executable URL', () => {
  const ready = { type: 'ready', version: 1 };
  assert.deepEqual(serverFrameSchema.parse(ready), ready);
  assert.deepEqual(deviceFrameSchema.parse({ type: 'ping' }), { type: 'ping' });
  assert.ok(serverFrameSchema.safeParse({ ...ready, connectorUpdate: true }).success);
  assert.ok(!serverFrameSchema.safeParse({ ...ready, connectorUpdate: false }).success);
  for (const channel of ['macos-arm64', 'windows-x64', 'linux-x64'])
    assert.equal(connectorChannelSchema.parse(channel), channel);
  assert.ok(!connectorChannelSchema.safeParse('../windows-x64').success);
  const hint = { type: 'connectorRelease', version: '2.10.0' };
  assert.deepEqual(serverFrameSchema.parse(hint), hint);
  assert.ok(!serverFrameSchema.safeParse({ ...hint, url: 'elsewhere' }).success);
  for (const version of [
    '2.0.03',
    'v2.0.4',
    '2.3',
    '9007199254740992.0.1',
    '1.2.3-beta',
    '1.2.3\n',
  ]) {
    assert.ok(!serverFrameSchema.safeParse({ ...hint, version }).success);
  }
});

test('RH-32 only allows an update observation, never server metadata or local identifiers', () => {
  const report = { version: '2.0.4', phase: 'verifying', target: '2.0.4' };
  const ping = (connectorUpdate) =>
    deviceFrameSchema.safeParse({ type: 'ping', connectorUpdate }).success;
  assert.ok(ping(report));
  for (const extra of [
    { launch: 'opaque' },
    { channel: 'macos-arm64' },
    { latest: '2.0.5' },
    { phase: 'ok' },
    { target: '../../bin' },
  ]) {
    assert.ok(!ping({ ...report, ...extra }));
  }
  const snapshot = {
    ...report,
    channel: 'linux-x64',
    latest: '2.0.4',
    reportedAt: new Date().toISOString(),
  };
  assert.ok(!ping(snapshot));
  assert.deepEqual(endpointUpdateSchema.parse(snapshot), snapshot);
});
