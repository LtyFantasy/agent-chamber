// Loopback-only peer for Connector tests. A browser approval is simulated here,
// while the client still generates its own token and claims the actual grant.
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const {
  authorizationStartSchema,
  authorizationClaimSchema,
} = require('@agent-chamber/remote-protocol');

function authorizationFixture(endpointId, expectedName) {
  const deviceCode = randomBytes(32).toString('base64url');
  const approvalId = randomUUID();
  const operations = ['start', 'poll', 'claim'];
  let token;
  async function handle(req, res) {
    assert.equal(req.method, 'POST');
    const op = operations.shift();
    assert.ok(op);
    assert.equal(req.url, '/api/v1/remote/authorizations/' + op);
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const body = JSON.parse(payload);
    let data;
    if (op === 'start') {
      const proposal = authorizationStartSchema.parse(body);
      if (expectedName) assert.equal(proposal.name, expectedName);
      data = {
        linkId: randomUUID(),
        userCode: 'ABCD23',
        deviceCode,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        intervalSeconds: 3,
      };
    } else if (op === 'poll') {
      assert.deepEqual(body, { deviceCode });
      data = { status: 'approved', approvalId, account: 'Local fixture', confirmOnDevice: false };
    } else {
      const claim = authorizationClaimSchema.parse(body);
      assert.equal(claim.deviceCode, deviceCode);
      assert.equal(claim.approvalId, approvalId);
      token = claim.token;
      data = { endpointId };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  }
  return {
    handle,
    get token() {
      assert.ok(token, 'device never claimed its grant');
      return token;
    },
    ui: {
      interactive: () => true,
      columns: () => 100,
      write() {},
      async wait() {},
      open: assert.fail,
      confirm: assert.fail,
    },
  };
}

module.exports = { authorizationFixture };
