/**
 * RH-05a. After pnpm build, exercise actual signed Windows SEA releases, Next and
 * PowerShell against a disposable local WebSocket peer. Never install a login
 * shortcut or borrow a real device, desktop, native account or signing key.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID, randomBytes, createPrivateKey } = require('node:crypto');
const { once } = require('node:events');
const {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} = require('node:fs');
const { createServer, request } = require('node:http');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer } = require('ws');
const { generateKey, writeRelease } = require('./windows-release.cjs');

async function until(fn, name, seconds = 95) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(600);
  }
  throw Error('Timeout: ' + name);
}
async function run() {
  assert.equal(process.platform, 'win32');
  const web = resolve(__dirname, '../../../apps/web-next');
  const req = createRequire(join(web, 'package.json'));
  const { chromium } = req(process.env.RH_PLAYWRIGHT || 'playwright');
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'chamber-smoke-'));
  const cwd = join(dir, "工作区 ' &");
  const local = join(dir, 'local');
  const dist = join(dir, 'public');
  const profile = join(local, 'AgentChamber', 'remote-connector');
  const manager = join(profile, 'bin', 'chamber-connector.exe');
  const key = join(dir, 'test-key.pem');
  const site = createServer();
  const helper = createServer();
  const clients = new WebSocketServer({ server: site, path: '/ws/remote' });
  const user = {
    id: 'user-test-1',
    email: 'owner@example.test',
    name: 'Test',
    role: 'admin',
    avatar: null,
  };
  const endpoint = randomUUID();
  let webServer,
    browser,
    siteOrigin,
    apiCount = 0,
    load = 0;
  let cleanup;
  const env = {
    ...process.env,
    LOCALAPPDATA: local,
    USERPROFILE: dir,
    HOME: dir,
    APPDATA: join(dir, 'roaming'),
    KIMI_CODE_HOME: join(dir, 'kimi'),
    CODEX_HOME: join(dir, 'codex'),
  };
  for (const k of Object.keys(env))
    if (/^(CHAMBER_|RH_|CHATGPT_|CODEX_APP_|NODE_OPTIONS|PSModulePath)/i.test(k)) delete env[k];
  const isolated = { cwd, env, windowsHide: true };
  async function child(file, args, input = '', settings = isolated) {
    const proc = spawn(file, args, { ...settings, stdio: 'pipe', timeout: 100000 });
    let out = '',
      err = '';
    proc.stdout.on('data', (c) => (out += c));
    proc.stderr.on('data', (c) => (err += c));
    proc.stdin.end(input);
    const [code] = await once(proc, 'close');
    if (code !== 0)
      throw new Error(file.split(/[\\/]/).pop() + ' failed ' + code + ' ' + err.slice(-450));
    return out;
  }
  async function call(exe, ...args) {
    return JSON.parse(await child(exe, args));
  }
  function publish(v) {
    const folder = join(dir, v);
    const exe = 'chamber-connector-' + v + '.exe';
    copyFileSync(join(folder, exe), join(dist, exe));
    copyFileSync(join(folder, 'release.json'), join(dist, 'pending.json'));
    renameSync(join(dist, 'pending.json'), join(dist, 'release.json'));
  }
  async function seed(exe) {
    const output = await child(
      exe,
      [
        'install',
        '--server',
        siteOrigin,
        '--no-startup',
        '--legacy',
        '--workspace',
        cwd,
        '--harness',
        'kimi-web',
      ],
      randomUUID() + '\n',
    );
    const state = JSON.parse(output);
    cleanup = join(dir, '1.0.0', 'chamber-connector-1.0.0.exe');
    assert.equal(state.endpointId, endpoint);
    assert.equal(state.startup, false);
    await until(async () => (await call(exe, 'status')).event === 'ready', 'mock cloud ready');
  }
  async function firstRun(command, exe) {
    // Drive the actual website installer under ConPTY. Replace only device side
    // effects that do not belong in a smoke test. No personal browser or shortcut.
    const pty = require(process.env.RH_NODE_PTY);
    const isolatedCommand = command.replace(
      " --server '" + siteOrigin + "'",
      " --server '" + siteOrigin + "' --no-startup --no-browser --harness kimi-web",
    );
    assert.notEqual(isolatedCommand, command);
    cleanup = exe;
    const term = pty.spawn(
      'pwsh.exe',
      ['-NoProfile', '-EncodedCommand', Buffer.from(isolatedCommand, 'utf16le').toString('base64')],
      { cols: 110, rows: 34, env, cwd },
    );
    let transcript = '';
    term.onData((part) => {
      transcript = (transcript + part).slice(-16000);
    });
    await new Promise((done, fail) => {
      const timer = setTimeout(() => {
        term.kill();
        fail(Error('Interactive install timed out'));
      }, 50000);
      term.onExit(({ exitCode }) => {
        clearTimeout(timer);
        if (exitCode !== 0 || !transcript.includes('ABCD23'))
          fail(Error('TTY did not complete authorization ' + exitCode));
        else done();
      });
    });
    assert.equal(apiCount, 1);
    await version('1.0.0');
    console.log(
      'PASS copied command in ConPTY with isolated authorization start, approval and claim',
    );
  }
  async function version(expected) {
    return until(async () => {
      const s = await call(manager, 'status');
      if (
        s.running &&
        s.event === 'ready' &&
        s.update?.version === expected &&
        s.update.phase !== 'verifying'
      ) {
        assert.equal(s.endpointId, endpoint);
        assert.ok(s.paired && !s.startup);
        return s;
      }
    }, 'confirmed version ' + expected);
  }
  try {
    for (const path of [cwd, dist, local, env.KIMI_CODE_HOME, env.CODEX_HOME]) mkdirSync(path);
    generateKey(key);
    for (const v of ['1.0.0', '1.0.1']) {
      const output = join(dir, v);
      await child(
        process.execPath,
        [join(__dirname, 'package-windows.cjs'), '--release', v, '--out', output],
        '',
        { cwd, env: { ...process.env, CHAMBER_CONNECTOR_SIGNING_KEY: key }, windowsHide: true },
      );
    }
    const first = join(dir, '1.0.0', 'chamber-connector-1.0.0.exe');
    publish('1.0.0');
    helper.listen(0, '127.0.0.1');
    await once(helper, 'listening');
    const port = helper.address().port;
    await new Promise((done) => helper.close(done));
    webServer = spawn(
      process.execPath,
      [
        req.resolve('next/dist/bin/next'),
        'start',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(port),
      ],
      {
        cwd: web,
        env: {
          ...env,
          CHAMBER_CONNECTOR_DIR: dist,
          NODE_ENV: 'production',
          NEXT_TELEMETRY_DISABLED: '1',
        },
        windowsHide: true,
        stdio: 'ignore',
      },
    );
    site.on('request', (incoming, res) => {
      if (incoming.url.startsWith('/api/v1/remote/authorizations/')) {
        const op = incoming.url.split('/').pop();
        const replies = {
          start: {
            linkId: randomUUID(),
            userCode: 'ABCD23',
            deviceCode: randomBytes(32).toString('base64url'),
            expiresAt: new Date(Date.now() + 300000).toISOString(),
            intervalSeconds: 3,
          },
          poll: {
            status: 'approved',
            approvalId: randomUUID(),
            account: 'Local fixture',
            confirmOnDevice: false,
          },
          claim: { endpointId: endpoint },
        };
        if (op === 'claim') apiCount++;
        incoming.resume();
        return res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ data: replies[op] }));
      }
      if (incoming.url === '/api/v1/remote/pairings/redeem') {
        apiCount++;
        incoming.resume();
        return res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ data: { endpointId: endpoint, token: randomUUID() } }));
      }
      if (incoming.url.startsWith('/api/')) {
        return res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ code: 200, data: incoming.url.includes('/users/me') ? user : [] }));
      }
      if (incoming.url.endsWith('.exe')) load++;
      const q = request(
        {
          hostname: '127.0.0.1',
          port,
          agent: false,
          method: incoming.method,
          path: incoming.url,
          headers: incoming.headers,
        },
        (reply) => {
          res.writeHead(reply.statusCode, reply.headers);
          reply.on('error', () => res.destroy());
          reply.pipe(res);
        },
      );
      q.on('error', () => {
        if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
        else res.destroy();
      });
      incoming.pipe(q);
    });
    clients.on('connection', (ws) =>
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw);
        if (frame.type === 'hello')
          ws.send(
            JSON.stringify({
              type: 'ready',
              version: 1,
              ...(!frame.workspaces.length && {
                discovery: {
                  mode: 'all',
                  revision: 1,
                  excludedHarnesses: ['codex', 'kimi-desktop'],
                  excludedProjects: [],
                },
              }),
            }),
          );
        if (frame.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      }),
    );
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    siteOrigin = 'http://127.0.0.1:' + site.address().port;
    const url = siteOrigin + '/connector/windows-x64/';
    await until(
      async () => {
        const r = await fetch(url + 'release.json');
        await r.body?.cancel();
        return r.ok;
      },
      'Next release',
      20,
    );
    assert.equal((await fetch(url + 'test-key.pem')).status, 404);
    browser = await chromium.launch({ headless: true, executablePath: process.env.RH_CHROMIUM });
    let command;
    for (const width of [390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      await page.addInitScript((user) => {
        window.localStorage.setItem(
          'agent-chamber.web-next.auth.v1',
          JSON.stringify({
            user,
            accessToken: 'fixture',
            refreshToken: 'fixture',
            tokenType: 'Bearer',
            expiresAt: Date.now() + 7200000,
            expiresIn: 7200,
          }),
        );
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (s) => {
              window.copied = s;
            },
          },
        });
      }, user);
      await page.route('**/*', (route) =>
        route
          .request()
          .url()
          .startsWith(siteOrigin + '/')
          ? route.continue()
          : route.abort(),
      );
      page.setDefaultTimeout(10000);
      await page.goto(siteOrigin + '/remote');
      const pair = page.getByRole('button', { name: '配对设备' }).first();
      await pair.click().catch(async (error) => {
        console.log(page.url(), (await page.locator('body').innerText()).slice(-260));
        throw error;
      });
      await page.getByText('x64 · v1.0.0').waitFor();
      await page.getByRole('button', { name: '复制安装命令' }).click();
      await page.waitForFunction(() => !!window.copied);
      const value = await page.evaluate(() => window.copied);
      assert.ok(
        value.includes(url + 'chamber-connector-1.0.0.exe') &&
          value.includes(" --server '" + siteOrigin + "'"),
      );
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
      if (command) assert.equal(value, command);
      command = value;
      if (process.env.RH_CAPTURE_DIR)
        await page.screenshot({
          path: join(process.env.RH_CAPTURE_DIR, 'install-' + width + '.png'),
        });
      await page.close();
    }
    await browser.close();
    browser = undefined;
    console.log('PASS Next release, mobile and desktop copy identical one-line commands');
    // An actual unpaired installation uses a disposable one-time code and no real
    // browser or login shortcut. A same-site re-run can then use the exact UI command.
    const legacy = process.env.RH_OLD_CONNECTOR;
    if (!legacy && process.env.RH_NODE_PTY) await firstRun(command, first);
    else await seed(legacy || first);
    const scope = readFileSync(join(profile, 'device.dpapi'));
    for (const shell of [
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      'pwsh.exe',
    ]) {
      await child(shell, [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(command, 'utf16le').toString('base64'),
      ]);
      assert.equal(apiCount, 1);
      const live = await call(manager, 'status');
      assert.ok(live.running && !live.startup && live.endpointId === endpoint);
      if (legacy) assert.equal(live.update.pending, '1.0.0');
    }
    if (legacy) {
      const before = await call(manager, 'stop');
      assert.ok(!before.running);
      await call(manager, 'start');
    }
    await version('1.0.0');
    assert.deepEqual(readFileSync(join(profile, 'device.dpapi')), scope);
    console.log(
      'PASS Windows PowerShell and pwsh, original permissions and pairing retained',
      legacy ? 'legacy' : 'new',
    );
    // Restart only our fixture to start a new automatic check window after both downloads.
    await call(manager, 'stop');
    await call(manager, 'start');
    await version('1.0.0');
    const seen = load;
    publish('1.0.1');
    const checked = await call(manager, 'update', '--check');
    console.log('check-only', checked.update);
    assert.equal(checked.update.check, 'available');
    assert.equal(load, seen);
    await version('1.0.1');
    assert.equal(load, seen + 1);
    console.log('PASS idle signed update 1.0.0 -> 1.0.1 with no manual apply');
    // A correctly signed but non-launchable image must never strand the device.
    writeRelease(
      join(dir, '1.0.2'),
      '1.0.2',
      Buffer.from('fixture only'),
      createPrivateKey(readFileSync(key)),
    );
    publish('1.0.2');
    assert.equal((await call(manager, 'update')).update.pending, '1.0.2');
    await until(
      async () => (await call(manager, 'status')).update.blocked === '1.0.2',
      'automatic rollback',
    );
    await version('1.0.1');
    assert.deepEqual(readFileSync(join(profile, 'device.dpapi')), scope);
    assert.equal(apiCount, 1);
    assert.ok(!readdirSync(join(profile, 'bin')).some((f) => f.endsWith('.part')));
    console.log('PASS failed signed upgrade rolls back and quarantines 1.0.2');
  } finally {
    await browser?.close();
    if (cleanup) {
      try {
        await call(cleanup, 'stop');
        await call(cleanup, 'uninstall');
      } catch {
        console.error('Disposable install did not finish cleanup');
        process.exitCode = 1;
      }
    }
    for (const client of clients.clients) client.terminate();
    clients.close();
    site.closeAllConnections();
    site.close();
    if (webServer && webServer.exitCode === null) {
      const exit = once(webServer, 'exit');
      webServer.kill();
      await exit.catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
  }
}
run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    // The node-pty ConPTY output worker may retain a handle after onExit.
    // End only this standalone test process, after the fixture's awaited cleanup.
    if (!process.env.RH_OLD_CONNECTOR && process.env.RH_NODE_PTY) process.exit(process.exitCode ?? 0);
  });
