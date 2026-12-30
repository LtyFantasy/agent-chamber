/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · Windows 设备授权
 * [代码职责]
 *   - 浏览器、二维码与手输短码共用一次请求，设备在本地领取凭据。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §12.9、§12.18
 * [关键不变量]
 *   - 链接仅含同源地址与 linkId。手输短码须在本机确认账号。重试领取须复用相同凭据。
 * [关联代码]
 *   - pairing.ts 验证目录并保护凭据。cli.ts 仅在首次配对时发起设备授权。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { account } from './platform';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import {
  authorizationClaimResultSchema,
  authorizationClaimSchema,
  authorizationPollResultSchema,
  authorizationPollSchema,
  authorizationStartResultSchema,
  authorizationStartSchema,
  interactiveHarnesses as discoveryHarnesses,
  type DiscoveryHarness,
  type Credential,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { chamberOrigin } from './origin';

const terminal = {
  interactive: () => Boolean(process.stderr.isTTY),
  columns: () => process.stderr.columns,
  write: (line: string) => console.error(line),
  wait: (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }),
  open: (url: string) => account().open(url),
  async confirm(signal: AbortSignal) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
    signal.throwIfAborted();
    const input = createInterface({ input: process.stdin, output: process.stderr, signal });
    input.once('SIGINT', () => input.close());
    try {
      for await (const line of input) return /^y(es)?$/i.test(line.trim());
      return false;
    } finally {
      input.close();
      process.stdin.pause();
    }
  },
};

async function showCode(url: string, ui: typeof terminal) {
  try {
    // Each character represents two modules vertically. Preserve four quiet modules
    // and force black ink on white regardless of the terminal's theme.
    const qr = await QRCode.toString(url, { type: 'utf8', margin: 4 });
    const rows = qr.split('\n');
    if (rows[0].length >= ui.columns()) {
      ui.write('窗口太窄，无法完整显示二维码。请使用链接或授权码。');
      return;
    }
    const colors = '\x1b[38;2;0;0;0;48;2;255;255;255m';
    ui.write(rows.map((row) => colors + row + '\x1b[0m').join('\n'));
  } catch {
    ui.write('无法显示二维码。请使用链接或授权码。');
  }
}

/** No redirects. Retry transient transport failures only for poll and idempotent claim. */
async function post(
  server: string,
  operation: 'start' | 'poll' | 'claim',
  body: object,
  signal: AbortSignal,
  retry?: () => Promise<void>,
): Promise<unknown> {
  const url = new URL('/api/v1/remote/authorizations/' + operation, server);
  const payload = JSON.stringify(body);
  for (;;) {
    signal.throwIfAborted();
    let response: Response | undefined;
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          ...(operation === 'start' && { 'X-Chamber-DSH': '1', 'X-Chamber-Claude': '1' }),
        },
        body: payload,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (response.ok) {
        const { data } = (await response.json()) as { data: unknown };
        return data;
      }
    } catch {
      // The reply can disappear after commit. Repeat the exact request, including token.
      signal.throwIfAborted();
    }
    if (response && !response.ok) {
      await response.body?.cancel();
      if (response.status < 500 && ![408, 429].includes(response.status))
        throw new Error('Authorization failed');
    }
    if (!retry) throw new Error('Authorization failed');
    await retry();
  }
}

export async function authorizeDevice(
  origin: string,
  name: string,
  workspaces: RemoteWorkspace[],
  browser: boolean,
  signal: AbortSignal,
  ui = terminal,
  discovery?: { excludedHarnesses: DiscoveryHarness[] },
  webOrigin = origin,
): Promise<Credential> {
  const server = chamberOrigin(origin).origin;
  const web = chamberOrigin(webOrigin).origin;
  if (!ui.interactive()) {
    ui.write('请在交互终端中运行配对。授权码和链接不能重定向到日志。');
    throw new Error('Interactive terminal required');
  }
  const body = authorizationStartSchema.parse({
    name,
    workspaces,
    ...(discovery && { discovery }),
  });
  const start = authorizationStartResultSchema.parse(await post(server, 'start', body, signal));
  const remaining = Date.parse(start.expiresAt) - Date.now();
  if (remaining <= 0) throw new Error('Authorization expired');
  const deadline = AbortSignal.timeout(remaining);
  const active = AbortSignal.any([signal, deadline]);
  const wait = () => ui.wait(start.intervalSeconds * 1000, active);
  const url = new URL('/remote', web);
  // The locator bypasses the device-side short-code confirmation. Keep it out of HTTP access logs.
  url.hash = 'connect=' + start.linkId;
  try {
    active.throwIfAborted();
    const scope = discovery
      ? '自动发现所有项目 · ' +
        discoveryHarnesses.filter((h) => !discovery.excludedHarnesses.includes(h)).join('、')
      : '工作区 ' + body.workspaces.map((w) => w.harness + ' / ' + w.label).join('、');
    ui.write('设备 ' + body.name + ' · ' + scope);
    ui.write('请在浏览器中核对设备和工作区并授权，或用手机扫码。请勿分享链接、授权码或截图。');
    ui.write(url.href);
    await showCode(url.href, ui);
    ui.write('也可在 ' + web + '/remote 输入授权码 ' + start.userCode + '，再回到这里确认账号。');
    if (browser) {
      active.throwIfAborted();
      let opened = false;
      try {
        opened = ui.open(url.href);
      } catch {
        // A missing default browser or blocked shell must not prevent cross-device pairing.
      }
      if (!opened) ui.write('未能打开默认浏览器。请扫码或手动打开链接。');
    }
    ui.write(
      '等待授权，' + new Date(start.expiresAt).toLocaleTimeString() + ' 到期。按 Ctrl+C 取消。',
    );
    const { deviceCode } = start;
    const poll = authorizationPollSchema.parse({ deviceCode });
    for (;;) {
      await wait();
      const result = authorizationPollResultSchema.parse(
        await post(server, 'poll', poll, active, wait),
      );
      if (result.status === 'pending') continue;
      if (result.status !== 'approved') {
        ui.write(result.status === 'denied' ? '已拒绝授权。' : '授权已过期，请重新配对。');
        throw new Error('Authorization stopped');
      }
      if (result.confirmOnDevice) {
        ui.write('请求远程控制此设备的账号为 ' + result.account);
        ui.write('核对网页上的账号标识，一致时输入 Y 并按回车。其他输入将取消配对。');
        if (!(await ui.confirm(active))) throw new Error('Local confirmation required');
      }
      const token = 'rh1_' + randomBytes(32).toString('base64url');
      const claim = authorizationClaimSchema.parse({
        deviceCode,
        approvalId: result.approvalId,
        token,
      });
      const { endpointId } = authorizationClaimResultSchema.parse(
        await post(server, 'claim', claim, active, wait),
      );
      return { endpointId, token };
    }
  } catch (error) {
    if (deadline.aborted) ui.write('授权已过期，请重新配对。');
    throw error;
  }
}
