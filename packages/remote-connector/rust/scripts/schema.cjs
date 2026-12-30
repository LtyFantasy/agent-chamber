// Build-time only. The TS service and Rust device use one strict v1 contract.
// Fail generation on new JSON Schema vocabulary until wire.rs handles it.
const fs = require('node:fs');
const path = require('node:path');
const from = require('node:module').createRequire(
  path.resolve(__dirname, '../../../remote-protocol/package.json'),
);
const api = from('.');
const z = from('zod');
const keywords = new Set(
  (
    '$schema $defs $ref type properties items const required additionalProperties ' +
    'enum allOf anyOf oneOf minimum maximum exclusiveMinimum minItems maxItems pattern format minLength maxLength'
  ).split(' '),
);
function check(schema) {
  for (const [k, value] of Object.entries(schema)) {
    if (
      !keywords.has(k) ||
      (k === 'format' && !schema.pattern) ||
      (k === 'additionalProperties' && value !== false) ||
      (k === '$ref' && !value.startsWith('#/$defs/'))
    )
      throw new Error('Unsupported wire constraint ' + k);
    if (['properties', '$defs'].includes(k)) Object.values(value).forEach(check);
    if (['allOf', 'anyOf', 'oneOf'].includes(k)) value.forEach(check);
    if (k === 'items') check(value);
  }
}
const contracts = {};
for (const name of [
  'serverFrame',
  'deviceFrame',
  'authorizationStartResult',
  'authorizationPollResult',
  'authorizationClaimResult',
  'attachment',
]) {
  const schema = z.toJSONSchema(api[name + 'Schema'], { reused: 'ref' });
  check(schema);
  contracts[name] = schema;
}
const id = '0f76e1ef-cc6a-46f5-b01c-a9ebc60ca724';
const t = { installationId: 'a', workspaceId: 'b', nativeId: 'c', runtimeId: 'd' };
const n = { topicId: id, messageId: id };
const a = { kind: 'send', text: api.topicReminder(n), mode: 'auto', expectedTurnId: null };
const cmd = (action, extra = {}) => ({
  type: 'command',
  command: { commandId: id, expiresAt: '2099-01-01T00:00:00Z', target: t, action, ...extra },
});
const policy = { mode: 'all', excludedProjects: [], excludedHarnesses: [], revision: 1 };
const frames = {
  serverFrame: [
    { type: 'getDeviceStatus', requestId: id },
    { type: 'getDeviceStatus', requestId: 'bad' },
    { type: 'ready', version: 1, connectorUpdate: true },
    { type: 'ready', version: 1, antigravity: true, offline: true, discovery: policy },
    { type: 'ready', version: 1, antigravity: true, antigravityInput: true, offline: true },
    { type: 'ready', version: 1, antigravityInput: false },
    { type: 'ready', version: 1, antigravity: true, antigravityInput: true, antigravityMedia: true, offline: true },
    { type: 'ready', version: 1, antigravityMedia: false },
    { type: 'ready', version: 1, antigravity: true, antigravityInput: true, antigravityCreation: true, offline: true, discovery: policy },
    ...['f'.repeat(64), 'bad'].map((antigravityProject) =>
      cmd({ kind: 'create', access: 'native', installationId: 'a', workspaceId: 'b', antigravityProject }, { target: null }),
    ),
    { type: 'ready', version: 1, antigravity: false },
    { type: 'ready', version: 1, reasoningRanges: true },
    { type: 'ready', version: 1, reasoningRanges: false },
    { type: 'connectorRelease', version: '2.0.4' },
    { type: 'connectorRelease', version: '02.0.4' },
    { type: 'connectorRelease', version: '2.0.4', url: 'untrusted' },
    ...[
      {},
      { discovery: policy },
      { discovery: { ...policy, excludedHarnesses: ['codex', 'codex'] } },
      { discovery: { ...policy, mode: 'selected', excludedProjects: [id] } },
    ].map((x) => ({ type: 'ready', version: 1, ...x })),
    { type: 'ack', seq: 0, streamId: id },
    { type: 'ack', seq: 2, streamId: id },
    { type: 'pong', bad: true },
    { type: 'revoked' },
    cmd(a, { notification: n }),
    cmd(a, { notification: n, idleWake: true }),
    cmd({ ...a, antigravityAccess: 'native' }),
    cmd({ ...a, antigravityAccess: 'native', confirmUnknownAccess: true }),
    cmd({ ...a, antigravityAccess: 'native', mode: 'steer' }),
    cmd({ ...a, antigravityAccess: 'native', expectedTurnId: 'active' }),
    cmd({ ...a, antigravityAccess: 'native' }, { idleWake: true }),
    cmd({ ...a, antigravityAccess: 'native' }, { notification: n }),
    cmd({ ...a, text: 'direct' }, { idleWake: true }),
    cmd({ ...a, mode: 'steer' }, { idleWake: true }),
    cmd({ ...a, expectedTurnId: 'active' }, { idleWake: true }),
    cmd({ ...a, confirmUnknownAccess: true }, { idleWake: true }),
    cmd({ ...a, attachments: [] }, { idleWake: true }),
    cmd({ kind: 'open' }, { idleWake: true }),
    cmd(a, { idleWake: false }),
    cmd({ ...a, text: 'wrong' }, { notification: n }),
    cmd({ ...a, confirmUnknownAccess: true }, { notification: n }),
    cmd(a, { target: null }),
    cmd({ ...a, text: '   ' }),
    cmd({ kind: 'open', historyPage: id, resume: true }),
    cmd({ kind: 'open', resume: true }),
    cmd({ kind: 'create', workspaceId: 'b', installationId: 'a' }, { target: null }),
    cmd({ kind: 'rename', title: 'new', expectedTitle: 'old' }),
    cmd({ kind: 'rename', title: '😀'.repeat(101), expectedTitle: 'old' }),
    cmd({ kind: 'goal', operation: 'pause', expectedRevision: '1' }),
    cmd({ kind: 'stop', expectedTurnId: 'turn' }),
    cmd({ kind: 'settings', change: { type: 'model', value: 'x' } }),
    cmd({ kind: 'compact' }),
    cmd({ kind: 'fetch', messageId: 'a', attachmentId: id }),
    cmd({ kind: 'approve', expectedTurnId: '1', decision: 'deny', requestId: '1' }),
  ],
  deviceFrame: [
    {
      type: 'deviceStatus',
      requestId: id,
      elapsedMs: 220,
      snapshot: {
        os: 'Linux',
        arch: 'x86_64',
        cpu: { model: 'Example', cores: 8, usage: 14.3, temperature: 45.8 },
        memory: { totalBytes: 4096, availableBytes: 1024 },
        uptimeSeconds: 12,
        sampledAt: '2026-12-28T01:02:03.456Z',
      },
    },
    { type: 'deviceStatus', requestId: id, elapsedMs: 3, snapshot: null },
    { type: 'deviceStatus', requestId: id, elapsedMs: -1, snapshot: null },
    {
      type: 'ping',
      connectorUpdate: { version: '2.0.3', phase: 'waitingForIdle', target: '2.0.4' },
    },
    { type: 'ping', connectorUpdate: { version: '2.0.3', phase: 'current', launch: 'extra' } },
    { type: 'ping', connectorUpdate: { version: 'dev', phase: 'failed' } },
    { type: 'hello', version: 1, workspaces: [] },
    { type: 'hello', version: 2, workspaces: [] },
    { type: 'ping' },
    ...['c'.repeat(64), 'ambiguous', 'unavailable', 'bad'].map((project) => ({
      type: 'ping', antigravityProjects: [{ installationId: 'a', workspaceId: 'b', project }],
    })),
    { type: 'skip', streamId: id, seq: 1 },
    { type: 'origin', target: t, turnId: '1', messageId: id, proof: id },
    { type: 'catalog', workspaces: [] },
    { type: 'update', seq: -1 },
    ...['unknown', 'accepted', 'applied', 'rejected', 'done'].map((state) => ({
      type: 'receipt',
      receipt: { commandId: id, state },
    })),
  ],
};
const cases = Object.entries(frames).flatMap(([key, items]) =>
  items.map((frame) => [key, api[key + 'Schema'].safeParse(frame).success, frame]),
);
for (const [file, obj] of [
  ['src/protocol.json', contracts],
  ['tests/frames.json', cases],
]) {
  const out = path.resolve(__dirname, '..', file);
  const data = JSON.stringify(obj) + '\n';
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n') !== data)
      throw new Error('Stale wire fixture ' + file);
  } else {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
  }
}
