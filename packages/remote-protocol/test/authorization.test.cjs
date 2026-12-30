const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const protocol = require('../dist');

const secret = () => randomBytes(32).toString('base64url');
const linkId = randomUUID();
const requestId = randomUUID();
const userCode = 'K7M3XP';
const expiresAt = new Date().toISOString();
const workspace = {
  installationId: randomUUID(),
  workspaceId: randomUUID(),
  harness: 'codex',
  label: '试用项目',
  create: true,
};
const request = { name: 'Windows', workspaces: [workspace] };

test('endpoint renaming normalizes only the new label and preserves legacy names verbatim', () => {
  const expectedName = ' \n旧设备 \n';
  const name = '🖥'.repeat(48);
  const schema = protocol.renameEndpointSchema;
  assert.deepEqual(schema.parse({ name: '  ' + name + '  ', expectedName }), {
    name,
    expectedName,
  });
  assert.equal(schema.safeParse({ name: '👩‍💻的电脑', expectedName }).success, true);
  for (const invalid of [
    '',
    '    ',
    '\u200b\ufe0f\u3164\u2800',
    '\u0301',
    name + 'x',
    'line\n',
    '\tstart',
    'a\u2028b',
    'a\u202eb',
    'a\udfff',
  ]) {
    assert.equal(schema.safeParse({ name: invalid, expectedName }).success, false);
  }
  for (const old of [undefined, '', 'x'.repeat(97), 'a\u0000', 'a\ud800']) {
    assert.equal(schema.safeParse({ name, expectedName: old }).success, false);
  }
  assert.equal(schema.safeParse({ name, expectedName, ownerId: randomUUID() }).success, false);
});

test('discovery is explicit, unambiguous and independent of the fixed workspace snapshot', () => {
  const discovery = { excludedHarnesses: ['kimi-web'] };
  const automatic = { ...request, discovery, workspaces: [] };
  const preview = { ...automatic, requestId, userCode, expiresAt };
  assert.deepEqual(protocol.authorizationStartSchema.parse(automatic), automatic);
  assert.deepEqual(protocol.authorizationPreviewResultSchema.parse(preview), preview);
  for (const invalid of [
    { ...request, discovery },
    { ...automatic, discovery: undefined },
    { ...automatic, discovery: { excludedHarnesses: ['shell'] } },
    { ...automatic, discovery: { excludedHarnesses: ['codex', 'codex'] } },
    { ...request, workspaces: [{ ...workspace, projectId: randomUUID() }] },
  ]) {
    assert.equal(protocol.authorizationStartSchema.safeParse(invalid).success, false);
    assert.equal(
      protocol.authorizationPreviewResultSchema.safeParse({
        ...preview,
        ...invalid,
        discovery: invalid.discovery,
      }).success,
      false,
    );
  }
});

test('catalogs carry only local identities and skips never contain content', () => {
  const projectId = randomUUID();
  const w = { ...workspace, projectId };
  const policy = {
    mode: 'all',
    revision: 1,
    excludedProjects: [projectId],
    excludedHarnesses: ['kimi-web'],
  };
  const ready = { type: 'ready', version: 1, discovery: policy };
  assert.deepEqual(protocol.serverFrameSchema.parse(ready), ready);
  for (const invalid of [
    { mode: 'selected' },
    { revision: 0 },
    { excludedProjects: [projectId, projectId] },
    { excludedProjects: ['C:/secret'] },
  ]) {
    assert.equal(
      protocol.discoveryPolicySchema.safeParse({ ...policy, ...invalid }).success,
      false,
    );
  }
  assert.equal(protocol.discoveryAllows(policy, w), false);
  assert.equal(protocol.discoveryAllows(policy, { ...w, projectId: randomUUID() }), true);
  assert.equal(
    protocol.discoveryAllows(policy, { ...w, projectId: randomUUID(), harness: 'kimi-web' }),
    false,
  );
  const valid = (workspaces) =>
    protocol.deviceFrameSchema.safeParse({ type: 'catalog', workspaces }).success;
  assert.ok(valid([w]));
  for (const rows of [
    [],
    [workspace],
    [{ ...w, harness: 'unknown' }],
    [{ ...w, label: 'D:/secret' }],
    [{ ...w, cwd: 'D:/secret' }],
    Array(129).fill(w),
  ])
    assert.equal(valid(rows), false);
  const skip = { type: 'skip', streamId: randomUUID(), seq: 1 };
  assert.deepEqual(protocol.deviceFrameSchema.parse(skip), skip);
  assert.equal(protocol.deviceFrameSchema.safeParse({ ...skip, update: {} }).success, false);
});

test('DeepSeek Harness negotiates discovery independently of native-only creation', () => {
  const harness = 'deepseek-harness';
  const w = { ...workspace, projectId: randomUUID(), harness };
  const discovery = {
    mode: 'all',
    revision: 1,
    excludedHarnesses: [harness],
    excludedProjects: [],
  };
  const ready = { type: 'ready', version: 1, dsh: true, discovery };
  assert.deepEqual(protocol.serverFrameSchema.parse(ready), ready);
  assert.equal(protocol.serverFrameSchema.safeParse({ ...ready, dsh: false }).success, false);
  assert.ok(protocol.deviceFrameSchema.safeParse({ type: 'catalog', workspaces: [w] }).success);
  assert.equal(protocol.discoveryAllows(discovery, w), false);
  assert.equal(protocol.discoveryAllows({ ...discovery, excludedHarnesses: [] }, w), true);
  assert.equal(protocol.supportsCreation(w), true);
  assert.equal(protocol.supportsCreation({ ...w, create: false }), false);
  assert.deepEqual(protocol.creationModes(harness), []);
  for (const choice of ['manual', 'yolo', 'dangerFullAccess'])
    assert.equal(protocol.supportsCreation({ ...w, createAccessModes: [choice] }, choice), false);
});

test('Antigravity negotiates history without gaining native sends or creation', () => {
  assert.deepEqual(protocol.discoveryHarnesses, [...protocol.interactiveHarnesses, 'antigravity']);
  const w = { ...workspace, projectId: randomUUID(), harness: 'antigravity', create: false };
  assert.ok(protocol.deviceFrameSchema.safeParse({ type: 'catalog', workspaces: [w] }).success);
  for (const access of [undefined, 'native', 'manual'])
    assert.equal(protocol.supportsCreation({ ...w, create: true }, access), false);
  const ready = { type: 'ready', version: 1, offline: true, antigravity: true };
  assert.deepEqual(protocol.serverFrameSchema.parse(ready), ready);
  assert.equal(protocol.serverFrameSchema.safeParse({ ...ready, antigravity: false }).success, false);
});

test('RH-64 requires a live native project binding and a separate empty create action', () => {
  const { installationId, workspaceId } = workspace;
  const project = 'a1'.repeat(32);
  const ag = { ...workspace, harness: 'antigravity', create: false };
  const view = { ...ag, antigravityProject: project };
  const ready = {
    type: 'ready',
    version: 1,
    offline: true,
    antigravity: true,
    antigravityInput: true,
    antigravityCreation: true,
  };
  assert.deepEqual(protocol.serverFrameSchema.parse(ready), ready);
  assert.equal(
    protocol.serverFrameSchema.safeParse({ ...ready, antigravityCreation: false }).success,
    false,
  );
  assert.deepEqual(protocol.endpointWorkspaceSchema.parse(view), view);
  assert.equal(protocol.workspaceSchema.safeParse(view).success, false);
  assert.equal(protocol.supportsCreation(view, 'native', project), true);
  for (const access of [undefined, 'manual', 'workspaceWrite', 'yolo'])
    assert.equal(protocol.supportsCreation(view, access, project), false);
  assert.equal(protocol.supportsCreation(view, 'native'), false);
  assert.equal(protocol.supportsCreation(view, 'native', 'b'.repeat(64)), false);
  assert.equal(protocol.supportsCreation(ag, 'native', project), false);
  assert.equal(protocol.supportsCreation({ ...view, create: true }, 'native', project), false);
  assert.equal(protocol.supportsCreation(workspace, undefined, project), false);

  const offer = { installationId, workspaceId, project };
  const ping = (rows) =>
    protocol.deviceFrameSchema.safeParse({ type: 'ping', antigravityProjects: rows });
  const action = {
    kind: 'create',
    installationId,
    workspaceId,
    access: 'native',
    antigravityProject: project,
  };
  const create = (fields) =>
    protocol.commandRequestSchema.safeParse({
      commandId: requestId,
      action: { ...action, ...fields },
    });
  assert.ok(create({}).success);
  for (const extra of [{ text: 'first' }, { attachments: [] }, { projectId: randomUUID() }])
    assert.equal(create(extra).success, false);
  assert.ok(ping([offer]).success);
  assert.ok(ping([]).success);
  assert.equal(ping(Array(257).fill(offer)).success, false);
  assert.equal(ping([{ ...offer, path: 'private' }]).success, false);
  for (const invalid of ['A'.repeat(64), '1'.repeat(63), '1'.repeat(65), 'C:/private']) {
    assert.equal(ping([{ ...offer, project: invalid }]).success, false);
    assert.equal(create({ antigravityProject: invalid }).success, false);
  }
  for (const reason of ['ambiguous', 'unavailable']) {
    assert.ok(ping([{ ...offer, project: reason }]).success);
    assert.equal(create({ antigravityProject: reason }).success, false);
    assert.equal(
      protocol.supportsCreation({ ...view, antigravityProject: reason }, 'native', reason),
      false,
    );
  }
});

test('Claude Code discovery and creation are explicit without expanding previous settings', () => {
  const harness = 'claude-code';
  const createAccessModes = protocol.creationModes(harness);
  const w = { ...workspace, projectId: randomUUID(), harness };
  const ready = {
    type: 'ready',
    version: 1,
    claude: true,
    discovery: {
      mode: 'all',
      revision: 1,
      excludedHarnesses: [...protocol.discoveryHarnesses],
      excludedProjects: [],
    },
  };
  assert.equal(protocol.interactiveHarnesses.at(-1), harness);
  assert.deepEqual(protocol.serverFrameSchema.parse(ready), ready);
  assert.equal(protocol.serverFrameSchema.safeParse({ ...ready, claude: false }).success, false);
  assert.ok(protocol.deviceFrameSchema.safeParse({ type: 'catalog', workspaces: [w] }).success);
  assert.equal(protocol.discoveryAllows(ready.discovery, w), false);
  assert.deepEqual(createAccessModes, ['manual', 'plan', 'acceptEdits']);
  const grant = { ...w, createAccessModes };
  for (const access of ['native', ...createAccessModes]) {
    assert.equal(protocol.supportsCreation(w, access), false);
    assert.equal(protocol.supportsCreation(grant, access), true);
  }
  for (const access of [undefined, 'auto', 'bypassPermissions', 'yolo', 'readOnly'])
    assert.equal(protocol.supportsCreation(grant, access), false);
  for (const value of ['plan', 'acceptEdits']) {
    assert.equal(protocol.settingChangeSchema.safeParse({ type: 'access', value }).success, false);
    assert.equal(protocol.supportsCreation({ ...grant, harness: 'kimi-web' }, value), false);
  }
});

test('Claude Code mode snapshots never imply a Kimi or filesystem policy', () => {
  const unknown = { sandbox: 'unknown', approval: 'unknown' };
  const live = {
    claude: 'live',
    send: true,
    stop: false,
    approve: true,
    resume: false,
    busySend: 'native',
  };
  for (const claudeMode of [
    'default',
    'acceptEdits',
    'plan',
    'auto',
    'bypassPermissions',
    'dontAsk',
  ]) {
    const access = { ...unknown, claudeMode };
    assert.ok(protocol.capabilitiesSchema.safeParse({ ...live, access }).success);
    assert.equal(protocol.needsAccessConfirmation(access), false);
  }
  for (const patch of [
    { nativeMode: 'auto' },
    { sandbox: 'readOnly' },
    { approval: 'never' },
    { claudeMode: 'other' },
  ])
    assert.equal(
      protocol.accessSchema.safeParse({ ...unknown, claudeMode: 'plan', ...patch }).success,
      false,
    );
  assert.ok(protocol.needsAccessConfirmation(unknown));
  for (const patch of [
    { claude: 'history' },
    { claude: 'waiting' },
    { stop: true },
    { busySend: 'steer' },
    { controls: { compact: true } },
  ])
    assert.equal(protocol.capabilitiesSchema.safeParse({ ...live, ...patch }).success, false);
  const resume = { kind: 'open', resume: true };
  assert.deepEqual(protocol.actionSchema.parse(resume), resume);
  for (const patch of [{ resume: false }, { historyPage: randomUUID() }])
    assert.equal(protocol.actionSchema.safeParse({ ...resume, ...patch }).success, false);
});

test('creation requires a current offer and never mixes native permission families', () => {
  const { supportsCreation, creationModes } = protocol;
  const grant = (harness) => ({ ...workspace, harness, createAccessModes: creationModes(harness) });
  const codex = grant('codex');
  assert.equal(supportsCreation(workspace), true);
  assert.equal(supportsCreation(workspace, 'native'), false);
  assert.equal(supportsCreation(codex, 'native'), true);
  assert.equal(supportsCreation(codex, 'yolo'), false);
  assert.equal(
    supportsCreation({ ...codex, createAccessModes: ['readOnly'] }, 'workspaceWrite'),
    false,
  );
  for (const harness of ['kimi-desktop', 'kimi-web']) {
    const kimi = grant(harness);
    assert.equal(supportsCreation(kimi), false);
    assert.equal(supportsCreation(kimi, 'native'), true);
    assert.equal(supportsCreation(kimi, 'manual'), true);
    assert.equal(supportsCreation(kimi, 'dangerFullAccess'), false);
    assert.equal(supportsCreation({ ...kimi, create: false }, 'native'), false);
    assert.equal(
      supportsCreation({ ...kimi, createAccessModes: codex.createAccessModes }, 'native'),
      false,
    );
    assert.equal(protocol.endpointWorkspaceSchema.safeParse(kimi).success, true);
    assert.equal(protocol.workspaceSchema.safeParse(kimi).success, false);
  }
});

test('short codes tolerate keyboard differences but never grant device access', () => {
  for (const raw of [' k7m-3Xp ', 'K7M 3XP', userCode]) {
    assert.deepEqual(protocol.authorizationPreviewSchema.parse({ userCode: raw }), { userCode });
  }
  for (const raw of [
    'K7M3X',
    'K7M3XPP',
    'K7M3X0',
    'K7M3XI',
    'K7M3XO',
    'K7M3X1',
    'K7M3X\n',
    'ß7M3X',
  ]) {
    assert.equal(protocol.userCodeSchema.safeParse(raw).success, false);
  }
  assert.equal(protocol.authorizationPollSchema.safeParse({ deviceCode: userCode }).success, false);
  assert.equal(
    protocol.authorizationPreviewSchema.safeParse({ userCode: randomBytes(16).toString('base64url') }).success,
    false,
  );
});

test('only a single installation with distinct workspace IDs and display labels may be granted', () => {
  const parse = (...workspaces) =>
    protocol.authorizationStartSchema.safeParse({ ...request, workspaces }).success;
  assert.ok(parse(workspace, { ...workspace, workspaceId: randomUUID() }));
  const leadingSpace = { ...request, workspaces: [{ ...workspace, label: ' 项目' }] };
  assert.deepEqual(protocol.authorizationStartSchema.parse(leadingSpace), leadingSpace);
  assert.equal(parse({ ...workspace, label: '   ' }), false);
  assert.equal(parse(), false);
  assert.equal(parse(workspace, workspace), false);
  assert.equal(
    parse(workspace, { ...workspace, installationId: randomUUID(), workspaceId: randomUUID() }),
    false,
  );
  for (const label of ['C:\\secret\\dir', '/tmp/code', 'a\u202Eexe', 'a\nb', 'a\x1b[0m']) {
    assert.equal(parse({ ...workspace, label }), false);
  }
});

test('separate harnesses on one device keep distinct installation and workspace identities', () => {
  const second = {
    ...workspace,
    harness: 'kimi-desktop',
    installationId: randomUUID(),
    workspaceId: randomUUID(),
    create: false,
  };
  const accepts = (entry) =>
    protocol.authorizationStartSchema.safeParse({ ...request, workspaces: [workspace, entry] })
      .success;
  assert.equal(accepts(second), true);
  assert.equal(accepts({ ...second, installationId: workspace.installationId }), false);
  assert.equal(accepts({ ...second, workspaceId: workspace.workspaceId }), false);
  const unknown = { sandbox: 'unknown', approval: 'unknown' };
  assert.ok(protocol.needsAccessConfirmation(unknown));
  for (const nativeMode of ['manual', 'auto', 'yolo']) {
    const value = protocol.accessSchema.parse({ ...unknown, nativeMode });
    assert.equal(protocol.needsAccessConfirmation(value), false);
    assert.equal(protocol.accessSchema.safeParse({ ...value, sandbox: 'readOnly' }).success, false);
  }
  assert.equal(
    protocol.accessSchema.safeParse({ ...unknown, nativeMode: 'invalid' }).success,
    false,
  );
});

test('public previews cannot disclose a link, grant proof, credential or on-device path', () => {
  const preview = { ...request, requestId, userCode, expiresAt };
  assert.ok(protocol.authorizationPreviewResultSchema.parse(preview));
  assert.ok(protocol.authorizationPreviewSchema.parse({ linkId }));
  assert.equal(protocol.authorizationPreviewSchema.safeParse({ linkId, userCode }).success, false);
  for (const extra of [
    { linkId },
    { deviceCode: secret() },
    { token: secret() },
    { path: '/tmp' },
  ]) {
    assert.equal(
      protocol.authorizationPreviewResultSchema.safeParse({ ...preview, ...extra }).success,
      false,
    );
  }
  const decision = { requestId, decision: 'approve', linkId };
  assert.ok(protocol.authorizationDecisionSchema.parse(decision));
  assert.equal(
    protocol.authorizationDecisionSchema.safeParse({ ...decision, confirmOnDevice: false }).success,
    false,
  );
});

test('only an approval can choose collaboration and each new device has its own defaults', () => {
  const decision = { requestId, decision: 'approve' };
  for (const enableCollaboration of [true, false]) {
    const body = { ...decision, enableCollaboration };
    assert.deepEqual(protocol.authorizationDecisionSchema.parse(body), body);
    assert.equal(
      protocol.authorizationDecisionSchema.safeParse({ ...body, decision: 'deny' }).success,
      false,
    );
  }
  for (const enableCollaboration of [null, 1, 'false']) {
    assert.equal(
      protocol.authorizationDecisionSchema.safeParse({ ...decision, enableCollaboration }).success,
      false,
    );
  }
  const policy = protocol.initialCollaboration();
  assert.deepEqual(policy, {
    paused: false,
    defaults: { directory: true, activity: true, messageLimit: 100, wake: true, steer: false },
    projects: [],
  });
  policy.defaults.steer = true;
  assert.equal(protocol.initialCollaboration(false).paused, true);
  assert.equal(protocol.initialCollaboration().defaults.steer, false);
});

test('a similar name prompts an explicit separate-device decision, never an implicit replacement', () => {
  assert.equal(protocol.sameDeviceName('  ＭacBook  Pro ', 'macbook\u00a0pro'), true);
  assert.equal(protocol.sameDeviceName('Cafe\u0301', 'Café'), true);
  assert.equal(protocol.sameDeviceName('MacBook 1', 'MacBook 2'), false);
  const decision = { requestId, linkId, decision: 'approve', createAnother: true };
  assert.deepEqual(protocol.authorizationDecisionSchema.parse(decision), decision);
  const replace = { endpointId: randomUUID(), revision: 'a'.repeat(64) };
  for (const extra of [{ replace }, { createAnother: false }, { decision: 'deny' }]) {
    assert.equal(
      protocol.authorizationDecisionSchema.safeParse({ ...decision, ...extra }).success,
      false,
    );
  }
});

test('owner status accepts only a request ID and reveals the endpoint only after claim', () => {
  const { authorizationStatusSchema: input, authorizationStatusResultSchema: result } = protocol;
  assert.deepEqual(input.parse({ requestId }), { requestId });
  for (const body of [{ requestId: 'invalid' }, { requestId, linkId }, { deviceCode: secret() }]) {
    assert.equal(input.safeParse(body).success, false);
  }
  const endpointId = randomUUID();
  const approved = { status: 'approved' };
  const claimed = { status: 'claimed', endpointId };
  assert.deepEqual(result.parse(approved), approved);
  assert.deepEqual(result.parse(claimed), claimed);
  for (const invalid of [
    { status: 'pending' },
    { ...approved, endpointId },
    { ...approved, approvalId: randomUUID() },
    { status: 'claimed' },
    { ...claimed, endpointId: 'invalid' },
    { ...claimed, token: secret() },
  ]) {
    assert.equal(result.safeParse(invalid).success, false);
  }
});

test('only the requesting device receives the approval and may submit a distinct credential', () => {
  const deviceCode = secret();
  const start = { linkId, deviceCode, userCode, expiresAt, intervalSeconds: 3 };
  assert.ok(protocol.authorizationStartResultSchema.parse(start));
  assert.equal(
    protocol.authorizationStartResultSchema.safeParse({ ...start, intervalSeconds: 0 }).success,
    false,
  );
  const approvalId = randomUUID();
  const approved = { status: 'approved', approvalId, account: '@owner', confirmOnDevice: true };
  assert.ok(protocol.authorizationPollResultSchema.parse(approved));
  assert.equal(
    protocol.authorizationPollResultSchema.safeParse({ ...approved, account: 'evil\ruser' })
      .success,
    false,
  );
  for (const status of ['pending', 'denied', 'expired']) {
    assert.ok(protocol.authorizationPollResultSchema.parse({ status }));
    assert.equal(
      protocol.authorizationPollResultSchema.safeParse({ status, approvalId }).success,
      false,
    );
  }
  const token = 'rh1_' + secret();
  assert.ok(protocol.authorizationClaimSchema.parse({ deviceCode, approvalId, token }));
  for (const invalid of [linkId, userCode, token]) {
    assert.equal(
      protocol.authorizationClaimSchema.safeParse({ deviceCode: invalid, approvalId, token })
        .success,
      false,
    );
  }
  assert.equal(
    protocol.authorizationClaimResultSchema.safeParse({ endpointId: randomUUID(), token }).success,
    false,
  );
});
