#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { dirname, isAbsolute } from 'node:path';
import { background, updateConnector } from './background';
import { StartupError, startupHint } from './platform/startup';
import { isWindows } from './platform';
import { build } from './releases';
import { chamberOrigin } from './origin';
import { runConnector } from './connector';
import {
  automaticSelection,
  harnessSelection,
  pairedHarnesses,
  pairedStream,
  pairConnector,
  sameScope,
} from './pairing';
import { prepareDesktop } from './dsh-desktop';
import { removeClaudeHooks } from './claude/hooks';
import { localServer } from './codex-rpc';
import { desktopMain } from './desktop/host';

const help = `chamber-connector install [--server <HTTPS origin> [--name <device>]]
  Native Windows, Linux or macOS executable. Omit pairing options for an already paired profile.
  Install a private copy, start in the background and resume at user login unless --no-startup.
  Codex keeps the paired profile. Linux and macOS join an existing CLI server. Windows can also share Desktop.
  Set CHAMBER_CODEX_WS_URL and CHAMBER_CODEX_WS_TOKEN to pin a local server (protected user profile).
  Use --proxy <absolute Codex binary path> for CLI only. Neither explicit option changes the desktop.
  --web-origin <HTTPS origin> is only needed when the web site and API are separate.
  Existing devices retain their original identity and access. Rerun the site command once to enroll older installations.
chamber-connector update [--check]
  Signed builds check at startup and every six hours. --check reads only the signed manifest.
  update stages the release. The worker switches after local deliveries and interactions settle.
  A managed ChatGPT desktop is never stopped by an update. See status.update for progress and rollback.
chamber-connector --version
chamber-connector status
  startupIssue identifies an unsafe or unavailable login directory. Check its owner and permissions.
  A paired profile can resume with install after repair. For a fresh manual install use --no-startup.
  Windows only: waitingForDesktop = restart ChatGPT from its usual icon. ready = connected to Chamber.
  codex shows the native connection separately. codexProxy / codexWebSocket = attached.
  desktopIdentityRejected = finish updating ChatGPT, then reopen the registered application.
  desktopServerUnavailable = after saving active work, stop/start sharing and reopen ChatGPT.
  codex_unavailable = check the paired profile, CLI service or configured local endpoint; retries automatically.
  waitingForDesktopExit = remote off, waiting for the local window to close normally.
chamber-connector stop
  Stop background sharing until the next login or manual start. No desktop is forcibly closed.
chamber-connector start
  Resume an installed profile. Check status for failed startup, disconnects or revoked access.
chamber-connector uninstall
  Stop and disable login startup. Keep pairing and journal. Revoke on the web to withdraw access.
  If cleanupPending, run uninstall again from the download after the desktop exits.
chamber-connector pair --server <HTTPS origin> [--name <device>]
  The device name defaults to this computer's hostname. Install and pair discover all projects
  from Codex, Kimi Code, DeepSeek Harness and Claude Code. Adjust discovery on /remote.
  Optional --harness codex,kimi-desktop,kimi-web,deepseek-harness,claude-code selects an initial subset.
  Optional --workspace <absolute path> (repeatable) instead shares fixed projects only.
  For fixed projects the default is codex. Use --harness kimi-desktop, kimi-web,
  codex,kimi-desktop or codex,kimi-web. Append deepseek-harness and/or claude-code in that order.
  Claude Code uses the native CLI and user hooks. Open a trusted project with claude.
  Messages are external, scheduled by Claude Code. Press Esc in the terminal to stop a turn.
  Local history is read-only. Opening or paging a session never starts a harness.
  Continue or send to reuse the original service or start it on demand if supported.
  Kimi uses KIMI_CODE_HOME (default ~/.kimi-code). Unix uses kimi web and dsh web.
  A standalone TUI without a shared service cannot be joined.
  DeepSeek Harness uses a local Host plugin in the standard Windows Desktop or Unix Web profile.
  After enabling sharing, reopen the DSH host once if already running. No second host is started.
  For both pair and first install, confirm in the default browser or scan the QR code.
  Alternatively enter the six-character code on /remote and confirm the account here with yes.
  --no-browser skips opening the browser. Keep this terminal open until pairing finishes.
  --legacy reads an old one-time code from stdin. CHAMBER_PAIRING_CODE also selects legacy mode.
  Legacy codes require --workspace.
  Session titles and status are synced when connected. Open a session to sync messages and allow control.
  New sessions follow native permission defaults unless you choose a supported mode.
  Older Codex web requests remain read-only. Existing grants are never widened.
chamber-connector run [--proxy <absolute Codex binary path>]
  Resume the clients currently enabled on this device. The following transport choices apply to Codex only.
  Use CHAMBER_CODEX_WS_URL and CHAMBER_CODEX_WS_TOKEN for a local authenticated App Server.
  Without those variables, use codex app-server proxy. Explicit resume may start its native daemon.
  Pair separately to switch between a proxy and an authenticated WebSocket or change Codex profiles.
chamber-connector desktop [--once] (Windows only)
  --once restores the user setting after one launch or 20 minutes without a connection.
  Experimental Windows sharing. Temporarily sets the user CODEX_APP_SERVER_WS_URL if unused.
  Save work and restart ChatGPT from its normal icon yourself. Existing windows are not taken over.
  Some desktop tools (codex_app) may be unavailable. Stop sharing with Ctrl+C, or revoke the device.
All commands accept --state-dir <absolute path>. Linux defaults to ~/.local/state/agent-chamber/remote-connector (XDG_STATE_HOME).
Linux startup uses a systemd user service. Use --no-startup to manage it manually.
Linux stores a separate user key below ~/.config (XDG_CONFIG_HOME). Protect both state and key backups.
macOS (Apple Silicon) uses ~/Library/Application Support/Agent Chamber/remote-connector and a user LaunchAgent.
Its separate key is under ~/.config/agent-chamber/connector. Keep it private and back it up separately.
Windows defaults to %LOCALAPPDATA%\\AgentChamber\\remote-connector.`;

async function readCode(): Promise<string> {
  if (process.stdin.isTTY) console.error('Enter the one-time pairing code:');
  // 在交互终端接管回显，避免一次性码写入录屏、终端历史或重定向的日志。
  const input = createInterface({
    input: process.stdin,
    terminal: Boolean(process.stdin.isTTY),
    output: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
  });
  input.once('SIGINT', () => input.close());
  try {
    for await (const line of input) return line.trim();
    throw new Error('Missing code');
  } finally {
    input.close();
    process.stdin.pause();
  }
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === '--version') {
    console.log(build?.version ?? 'dev');
    return;
  }
  if (!mode || mode === '--help' || mode === 'help' || args.includes('--help')) {
    console.log(help);
    return;
  }
  if (!isWindows && (mode === 'desktop' || mode === 'desktop-host'))
    throw Error('Windows Desktop only');
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());
  const signal = controller.signal;
  const code = process.env.CHAMBER_PAIRING_CODE;
  const url = process.env.CHAMBER_CODEX_WS_URL;
  const token = process.env.CHAMBER_CODEX_WS_TOKEN;
  delete process.env.CHAMBER_PAIRING_CODE;
  delete process.env.CHAMBER_CODEX_WS_URL;
  delete process.env.CHAMBER_CODEX_WS_TOKEN;
  if (
    mode === 'login' ||
    mode === 'worker' ||
    mode === 'activate' ||
    mode === 'poll' ||
    mode === 'desktop-host'
  ) {
    if (args.length !== 1 || !/^[0-9a-f-]{36}$/.test(args[0])) throw new Error('Missing launch ID');
    if (mode === 'desktop-host') return desktopMain(args[0], signal);
    if (mode === 'poll') {
      const cancel = () => controller.abort();
      process.stdin.once('end', cancel).once('error', cancel).resume();
      try {
        const update = await updateConnector(
          dirname(dirname(process.execPath)),
          false,
          signal,
          args[0],
        );
        if (update.check === 'unavailable') process.exitCode = 1;
      } finally {
        process.stdin.destroy();
      }
      return;
    }
    await background({
      action: mode,
      stateDir: dirname(dirname(process.execPath)),
      id: args[0],
      signal,
    });
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      'state-dir': { type: 'string' },
      server: { type: 'string' },
      'web-origin': { type: 'string' },
      check: { type: 'boolean' },
      name: { type: 'string' },
      workspace: { type: 'string', multiple: true },
      harness: { type: 'string', multiple: true },
      proxy: { type: 'string' },
      once: { type: 'boolean' },
      'no-startup': { type: 'boolean' },
      'no-browser': { type: 'boolean' },
      legacy: { type: 'boolean' },
    },
  });
  if (values.once && mode !== 'desktop') throw new Error('Only for Desktop');
  if (values['no-startup'] && mode !== 'install') throw new Error('Only for install');
  const stateDir = values['state-dir'];
  if (mode === 'update') {
    if (Object.keys(values).some((k) => !['state-dir', 'check'].includes(k)))
      throw new Error('Unexpected update option');
    const update = await updateConnector(stateDir, !!values.check, signal);
    console.log(JSON.stringify({ update }));
    if (update.check === 'unavailable' || update.check === 'rejected') process.exitCode = 1;
    return;
  }
  if (values.check) throw new Error('Only for update');
  const { server, name, workspace, proxy } = values;
  const webOrigin = values['web-origin'] ? chamberOrigin(values['web-origin']).origin : undefined;
  if (webOrigin && (!server || !['install', 'pair'].includes(mode)))
    throw new Error('Expected a site');
  if (values.harness && (values.harness.length !== 1 || !server))
    throw new Error('Choose harness once during pairing');
  const harness = workspace ? harnessSelection(values.harness?.[0]) : values.harness?.[0];
  const selection = workspace ? undefined : automaticSelection(harness);
  const legacy = values.legacy || code !== undefined;
  if ((values.legacy || values['no-browser']) && !server)
    throw new Error('Pairing options required');
  if (server && legacy && !workspace) throw new Error('Legacy pairing requires workspaces');
  if (values['no-browser'] && legacy) throw new Error('Choose one pairing mode');
  const pair = server
    ? async () => {
        const profile = { server, name, workspaces: workspace, stateDir, harness, webOrigin };
        return legacy
          ? pairConnector({ ...profile, code: code ?? (await readCode()) })
          : pairConnector({ ...profile, browser: !values['no-browser'], signal });
      }
    : undefined;
  if (mode === 'pair' && pair && proxy === undefined) {
    console.log(JSON.stringify(await pair()));
    return;
  }
  if ((workspace || server !== undefined || name !== undefined) && (!pair || mode !== 'install'))
    throw new Error('Expected complete pairing options');
  if (
    mode === 'install' ||
    mode === 'status' ||
    mode === 'stop' ||
    mode === 'uninstall' ||
    mode === 'start'
  ) {
    if (mode !== 'install' && proxy !== undefined) throw new Error('Unexpected proxy');
    const kimiOnly =
      mode === 'install' &&
      (pair
        ? selection
          ? selection.excludedHarnesses.includes('codex')
          : !harness!.includes('codex')
        : !pairedHarnesses(stateDir).includes('codex'));
    if (mode === 'install') {
      if (kimiOnly && proxy !== undefined) throw new Error('Unexpected Codex proxy');
      if (
        pair &&
        (selection
          ? !selection.excludedHarnesses.includes('claude-code')
          : harness?.includes('claude-code'))
      )
        console.error(
          '启用 Claude Code 时会在当前用户设置中加入会话钩子。仍用 claude 启动，卸载时仅移除本程序的条目。',
        );
      if (!kimiOnly && (url !== undefined || token !== undefined)) {
        if (!url || !token || proxy !== undefined)
          throw new Error('Expected one authenticated transport');
        localServer(url, token);
        console.error('将在当前用户的受保护档案中保存指定的本机 App Server 连接设置。');
      }
      console.error(
        values['no-startup']
          ? '将为当前用户安装并启动后台共享。'
          : isWindows
            ? '将为当前用户安装并启动后台共享，登录时自动恢复。uninstall 可停用并取消自启。'
            : process.platform === 'darwin'
              ? '将安装到当前用户目录。登录 macOS 图形界面时由 LaunchAgent 恢复，uninstall 可停用并取消自启。'
              : '将安装到当前用户目录。登录后由 systemd 用户服务恢复，无用户服务时请手动 start。',
      );
      if (!isWindows)
        console.error(
          '优先复用 Codex CLI、kimi web 和 dsh web。继续原会话时可按需启动。现有 DSH Web 服务首次加载插件可能需要重开。',
        );
      if (isWindows && !kimiOnly && proxy === undefined && !url)
        console.error(
          '新档案优先复用已有 Codex 服务。需要桌面共享时才临时设置用户级 CODEX_APP_SERVER_WS_URL，codex_app 工具可能不可用。' +
            '仅当 status 显示 waitingForDesktop 时，请保存工作，自行退出 ChatGPT，再从原图标打开。',
        );
    }
    const result = await background({
      action: mode,
      external: mode === 'install' && !kimiOnly && url && token ? { url, token } : undefined,
      signal,
      stateDir,
      proxy,
      pair,
      kimiOnly,
      startup: !values['no-startup'],
      server,
      web: webOrigin,
      explicitScope: !!(workspace || values.harness || legacy),
      matchesScope: () => sameScope(stateDir, workspace, values.harness?.[0]),
    });
    if (mode === 'uninstall' && result?.event === 'uninstalled' && !result.running) {
      try {
        const owner = pairedStream(stateDir);
        if (owner) removeClaudeHooks(owner);
      } catch {
        console.error('请检查 Claude Code 中的 Chamber 会话钩子。');
      }
    }
    if (mode === 'uninstall' && !stateDir && result?.event === 'uninstalled' && !result.running) {
      try {
        prepareDesktop(undefined, true);
      } catch {
        console.error('请检查 DeepSeek Harness 中的 chamber-remote 插件。');
      }
    }
    if (mode === 'install' && result?.update) {
      console.error(
        result.update.pending
          ? '新版已就绪。支持独立升级的版本会在交付完成后自动切换，旧托管版本将在下次登录系统 或正常启动 Connector 时切换。'
          : '已启用自动升级。可用 status 查询状态，update --check 检查版本。',
      );
    }
    if (result?.startupIssue) {
      console.error(startupHint(result.startupIssue));
      if (mode === 'uninstall') process.exitCode = 1;
    }
    console.log(JSON.stringify(result));
    if ((mode === 'install' || mode === 'start') && !result?.running) process.exitCode = 1;
    return;
  }
  const log = (info: { event: string; endpointId: string }) => console.log(JSON.stringify(info));
  const options = { stateDir, signal: controller.signal, log };
  if (mode === 'desktop' && !values.proxy) {
    if (!pairedHarnesses(stateDir).includes('codex'))
      throw new Error('Use run for non-Codex profiles');
    console.error(
      '实验性共享将临时设置用户级 CODEX_APP_SERVER_WS_URL，如有冲突不会覆盖。codex_app 工具可能不可用。',
    );
    console.error(
      '看到 waitingForDesktop 后，请保存工作，自行退出 ChatGPT，再从原图标打开。不会接管已运行的窗口。',
    );
    await runConnector({ ...options, singleLaunch: values.once, codex: 'desktop' });
  } else if (mode === 'run') {
    if (!pairedHarnesses(stateDir).includes('codex')) {
      if (proxy !== undefined) throw new Error('Unexpected Codex proxy');
      await runConnector({ ...options, codex: 'auto' });
    } else if (url !== undefined || token !== undefined) {
      if (!url || !token || values.proxy) throw new Error('Expected one authenticated transport');
      localServer(url, token);
      await runConnector({ ...options, codex: { url, token } });
    } else {
      if (proxy !== undefined && !isAbsolute(proxy))
        throw new Error('Expected absolute Codex path');
      await runConnector({ ...options, codex: proxy ? { proxy } : 'auto' });
    }
  } else throw new Error('Unknown command');
}

void main().catch((error: unknown) => {
  // 原生错误可能含任意 RPC、令牌或路径。进程输出仅使用固定诊断。
  console.error(
    error instanceof StartupError
      ? startupHint(error.issue)
      : 'Connector failed. Check pairing, local profile, transport and arguments with --help.',
  );
  process.exitCode = 1;
});
