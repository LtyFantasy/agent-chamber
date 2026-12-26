const test = require('node:test');
const assert = require('node:assert/strict');
const { createConnection, createServer } = require('node:net');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { DesktopPeerVerifier } = require('../dist/desktop/peer');
const { peerDefinition, peerScript } = require('../dist/desktop/peer-native');
const { windows } = require('../dist/desktop/windows');
const win32 = process.platform === 'win32';

test(
  'one worker follows the current Store registration while keeping the original engine',
  { skip: !win32 },
  async () => {
    // Simulate the Store and TCP owner where Windows would supply them. Keep the
    // real PowerShell worker loop, package filter, path calculation and retries.
    const fakeOwner = `public static class ChamberPeer {
    public static bool Matches(int local, int remote, string image, uint pid, uint session, object user) {
      return pid == 42 && image == @"C:\\v1\\app\\resources\\codex.exe";
    }
    public static bool Matches(int local, int remote, string image, uint pid, uint session, object user, string full) {
      string version = local == 5011 ? "v1" : "v2";
      return image == @"C:\\" + version + @"\\app\\ChatGPT.exe" && full == "registered_" + version && pid == 0;
    }
  }`;
    const input =
      [
        '1 desktop 5011 6000',
        '2 desktop 5012 6000',
        '3 desktop 5011 6000',
        '4 desktop 5012 6000',
        '5 desktop 5012 6000',
        '6 desktop 5012 6000',
        '7 server 6000 5012',
        '8 desktop 5012 6000',
        '9 desktop 5012 6000',
      ].join('\n') + '\n';
    const result = await windows(
      `
    $env:RH_SERVER_PID='42'
    $env:RH_SERVER_IMAGE='C:\\v1\\app\\resources\\codex.exe'
    [Console]::SetIn([IO.StringReader]::new($env:TEST_REQUESTS))
    function Test-Path { return $request -ne '9' }
    function Get-AppxPackage {
      param($Name)
      if($Name -ne 'OpenAI.Codex'){throw 'wrong package'}
      if($request -eq '6' -and !$attempt){throw 'registration in progress'}
      $v=if($request -eq '1'){'v1'}else{'v2'}
      [PSCustomObject]@{
        PackageFamilyName=if($request -eq '4'){'other'}else{'OpenAI.Codex_2p2nqsd0c76g0'}
        Status=if($request -eq '8'){'invalid'}else{'Ok'}
        SignatureKind=if($request -eq '5'){'Developer'}else{'Store'}
        InstallLocation='C:\\'+$v
        PackageFullName='registered_'+$v
      }
    }
    ${peerScript.replace(peerDefinition, fakeOwner)}
  `,
      { TEST_REQUESTS: input },
    );
    assert.deepEqual(result.split(/\r?\n/), [
      '1 1',
      '2 1',
      '3 0',
      '4 0',
      '5 0',
      '6 1',
      '7 1',
      '8 0',
      '9 0',
    ]);
  },
);

async function loopback(t) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const accepted = once(server, 'connection');
  const client = createConnection(server.address().port, '127.0.0.1');
  await once(client, 'connect');
  const [peer] = await accepted;
  t.after(() => {
    client.destroy();
    peer.destroy();
    server.close();
  });
  return { client, peer, local: client.localPort, remote: client.remotePort };
}

test(
  'Win32 requires one live loopback tuple, correct image, PID, user and session',
  { skip: !win32 },
  async (t) => {
    const { local, remote } = await loopback(t);
    // Invoke the exact native implementation with synthetic expectations. No login change.
    const decisions = await windows(
      `
$ProgressPreference='SilentlyContinue'
Add-Type -TypeDefinition @'
${peerDefinition}
'@
$p=[uint32]$env:TEST_NODE_PID
$localPort=[int]$env:TEST_NODE_LOCAL
$remotePort=[int]$env:TEST_NODE_REMOTE
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$other=[Security.Principal.SecurityIdentifier]::new('S-1-0-0')
$app=$env:TEST_NODE_IMAGE
[ChamberPeer]::Matches($localPort,$remotePort,$app,$p,$session,$me)
[ChamberPeer]::Matches($localPort,$remotePort,$app,$PID,$session,$me)
[ChamberPeer]::Matches($localPort,$remotePort,($app+'.other'),$p,$session,$me)
[ChamberPeer]::Matches($localPort,$remotePort,$app,$p,($session+1),$me)
[ChamberPeer]::Matches($localPort,$remotePort,$app,$p,$session,$other)
[ChamberPeer]::Matches($localPort,$remotePort,$app,0,$session,$me)
[ChamberPeer]::Matches($localPort,$remotePort,$app,0,$session,$me,'OpenAI.Codex_Fixture')
[ChamberPeer]::Matches($localPort,$localPort,$app,$p,$session,$me)
[ChamberPeer]::Matches($remotePort,$remotePort,$app,$p,$session,$me)
`,
      {
        TEST_NODE_PID: String(process.pid),
        TEST_NODE_IMAGE: process.execPath,
        TEST_NODE_LOCAL: String(local),
        TEST_NODE_REMOTE: String(remote),
      },
    );
    assert.deepEqual(decisions.split(/\s+/), [
      'True',
      'False',
      'False',
      'False',
      'False',
      'False',
      'False',
      'False',
      'False',
    ]);
  },
);

test(
  'same worker checks each connection again and never reuses an old approval',
  { skip: !win32 },
  async (t) => {
    const { client, peer, local, remote } = await loopback(t);
    const check = new DesktopPeerVerifier(
      { app: process.execPath + '.other', codex: process.execPath },
      process.pid,
    );
    t.after(() => check.close());
    assert.equal(await check.verify('server', local, remote), true);
    const before = performance.now();
    assert.deepEqual(
      await Promise.all([
        check.verify('desktop', local, remote),
        check.verify('server', remote, local),
        check.verify('server', local, local),
      ]),
      [false, true, false],
    );
    t.diagnostic('three warm checks: ' + Math.round(performance.now() - before) + ' ms');
    const close = once(peer, 'close');
    client.end();
    await close;
    assert.equal(await check.verify('server', local, remote), false);
    await check.close();
    assert.equal(await check.verify('server', local, remote), false);
  },
);

// The test double only replaces the process transport. Verify denial and restart semantics
// independently of Win32 TCP state and without pausing a real process.
function workerFixture(t) {
  const helpers = [];
  t.mock.method(require('node:child_process'), 'spawn', (_bin, _args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      pid: 1,
      exitCode: null,
      signalCode: null,
      kill() {
        this.signalCode = 'SIGTERM';
        this.emit('exit', null, this.signalCode);
        this.emit('close', null, this.signalCode);
      },
      requests: [],
      options,
    });
    child.stdin.on('data', (b) => child.requests.push(b.toString().trim()));
    helpers.push(child);
    return child;
  });
  const check = new DesktopPeerVerifier({ app: 'test-app', codex: 'test-server' }, 42);
  t.after(() => check.close());
  return { helpers, check };
}

test(
  'failed or malformed replies settle the entire worker, never a subsequent connection',
  { skip: !win32 },
  async (t) => {
    const { check, helpers } = workerFixture(t);
    for (const args of [
      ['server', 0, 1],
      ['desktop', 1, 65536],
      ['unknown', 1, 2],
    ])
      assert.equal(await check.verify(...args), false);
    assert.equal(helpers.length, 0);
    const a = check.verify('desktop', 12, 34),
      b = check.verify('server', 56, 78);
    assert.equal(helpers.length, 1);
    assert.deepEqual(helpers[0].requests, ['1 desktop 12 34', '2 server 56 78']);
    assert.equal(helpers[0].options.windowsHide, true);
    helpers[0].stdout.write('2 0\n1 1\n');
    assert.deepEqual(await Promise.all([a, b]), [true, false]);
    const invalid = check.verify('server', 56, 78);
    helpers[0].stdout.write('1 1\n'); // Stale id
    assert.equal(await invalid, false);
    const interrupted = check.verify('server', 56, 78);
    helpers[1].kill();
    assert.equal(await interrupted, false);
    const broken = check.verify('server', 56, 78);
    helpers[2].stdout.emit('error', new Error('test pipe closed'));
    assert.equal(await broken, false);
    const closing = check.verify('server', 56, 78);
    await check.close();
    assert.equal(await closing, false);
    assert.equal(await check.verify('desktop', 12, 34), false);
    assert.equal(helpers.length, 4);
  },
);

test(
  'hung verifier fails closed at twelve seconds and does not replay pending work',
  { skip: !win32 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { check, helpers } = workerFixture(t);
    const pending = [check.verify('desktop', 12, 34), check.verify('server', 56, 78)];
    t.mock.timers.tick(11999);
    assert.equal(helpers[0].signalCode, null);
    t.mock.timers.tick(1);
    assert.deepEqual(await Promise.all(pending), [false, false]);
    assert.equal(helpers.length, 1);
    assert.equal(helpers[0].signalCode, 'SIGTERM');
  },
);
