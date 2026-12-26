const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  collaborationAccessSchema,
  collaborationPolicySchema,
  collaborationProjectKey,
  sessionDirectorySchema,
} = require('../dist');

test('scope exceptions are unique, bounded and cannot grant access to a hidden session', () => {
  const defaults = { directory: true, activity: false, messageLimit: 0, steer: false, wake: false };
  const row = { projectKey: collaborationProjectKey({ workspaceId: 'legacy' }), access: defaults };
  const policy = { version: randomUUID(), paused: false, defaults, projects: [row] };
  assert.equal(row.projectKey, 'workspace:legacy');
  assert.equal(collaborationProjectKey({ workspaceId: 'legacy', projectId: 'x' }), 'project:x');
  assert.deepEqual(collaborationPolicySchema.parse(policy), policy);
  assert.ok(collaborationAccessSchema.safeParse({ ...defaults, messageLimit: 100 }).success);
  for (const patch of [
    { messageLimit: 101 },
    { messageLimit: -1 },
    { messageLimit: 0.1 },
    { directory: false, activity: true },
    { directory: false, wake: true },
    { directory: false, messageLimit: 1 },
    { directory: false, steer: true },
    { extra: true },
  ]) {
    assert.equal(collaborationAccessSchema.safeParse({ ...defaults, ...patch }).success, false);
  }
  assert.equal(
    collaborationPolicySchema.safeParse({ ...policy, projects: [row, row] }).success,
    false,
  );
});

test('native path syntax follows the producer OS and unknown activity is never manufactured', () => {
  const sample = { os: 'win32', cwd: 'D:\\Code\\hument', origin: false };
  assert.deepEqual(sessionDirectorySchema.parse(sample), sample);
  for (const patch of [
    { cwd: 'relative' },
    { projectRoot: 'D:relative' },
    { os: 'linux' },
    { os: 'darwin', cwd: '/Users/u\nfile' },
    { os: 'linux', cwd: '/work/\u202etest' },
    { lastActivityAt: 'unknown' },
    { origin: 'true' },
  ]) {
    assert.equal(sessionDirectorySchema.safeParse({ ...sample, ...patch }).success, false);
  }
});
