const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { ClaudeAdapter } = require('../dist/claude/adapter');
const { workspaceGrants } = require('../dist/pairing');
const { updateSchema } = require('@agent-chamber/remote-protocol');

test('official SDK rename is scoped to the opened Claude transcript even with duplicate titles', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'rh22-')));
  const prior = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  const cwd = join(home, 'workspace');
  const project = join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(cwd);
  mkdirSync(project, { recursive: true });
  const file = (sid) => join(project, sid + '.jsonl');
  const seed = () => {
    const sid = randomUUID();
    const rows = [
      {
        type: 'user',
        uuid: randomUUID(),
        sessionId: sid,
        cwd,
        message: { role: 'user', content: 'mock' },
      },
      { type: 'custom-title', customTitle: 'same', sessionId: sid },
    ];
    writeFileSync(file(sid), rows.map((row) => JSON.stringify(row) + '\n').join(''));
    return sid;
  };
  const [grant] = workspaceGrants([cwd], 'claude-code');
  const adapter = new ClaudeAdapter(
    [grant],
    { wasOpened: () => false, remember: () => {} },
    assert.fail,
    undefined,
    undefined,
    home,
  );
  t.after(async () => {
    await adapter.close();
    if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prior;
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const first = seed(),
    other = seed();
  const before = readFileSync(file(other), 'utf8');
  adapter.bin = 'unused';
  const updates = [];
  await adapter.start(async (u) => updates.push(updateSchema.parse(u)));
  const s = adapter.register(first, cwd, 'same', Date.now(), file(first));
  const { installationId, workspaceId, runtimeId, nativeId } = s.state;
  const execute = (action) =>
    adapter.execute({
      action,
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 5000).toISOString(),
      target: { installationId, workspaceId, runtimeId, nativeId },
    });
  assert.equal((await execute({ kind: 'open' })).state, 'applied');
  assert.equal(s.state.capabilities.native?.rename, true);
  const rename = { kind: 'rename', expectedTitle: 'same', title: '原生标题' };
  assert.equal((await execute(rename)).state, 'applied');
  assert.equal(updates.at(-1).session.title, rename.title);
  assert.equal(
    (await require('@anthropic-ai/claude-agent-sdk').getSessionInfo(first, { dir: cwd }))
      .customTitle,
    rename.title,
  );
  assert.equal(readFileSync(file(other), 'utf8'), before);
  assert.equal((await execute(rename)).state, 'rejected');
  renameSync(project, project + '-moved');
  assert.equal(
    (await execute({ ...rename, expectedTitle: rename.title, title: 'other' })).state !== 'applied',
    true,
  );
  assert.equal(
    readFileSync(join(project + '-moved', first + '.jsonl'), 'utf8').includes('other'),
    false,
  );
});
