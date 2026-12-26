/**
 * RH-22 · real Web Next with browser-side fixtures, no real login, device or network API.
 * From the inner root after build, serve Web Next on 127.0.0.1, then run
 * node apps/web-next/tests/remote-native.browser.mjs <port> [RH_PLAYWRIGHT, RH_CHROME, RH_RESULTS via env].
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.RH_PLAYWRIGHT || 'playwright');
const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port < 65536, 'Pass the loopback Web Next port');
const origin = 'http://127.0.0.1:' + port;
const fixtureUser = {
  id: '854aa051-0e3e-49d0-8abd-e642f0753573',
  role: 'editor',
  email: 'fixture@example.test',
  name: 'RH-22',
};
const device = {
  id: '854aa051-0e3e-49d0-8abd-e642f0753572',
  name: '开发机',
  online: true,
  lastSeenAt: null,
  workspaces: [
    {
      installationId: 'codex',
      workspaceId: 'work',
      label: '目标管理项目',
      harness: 'Codex',
      create: true,
    },
  ],
};
const session = {
  id: 'aa8aad37-3bf4-4326-96de-03261b06a602',
  endpointId: device.id,
  installationId: 'codex',
  workspaceId: 'work',
  runtimeId: 'instance',
  phase: 'active',
  turnId: 't1',
  updatedAt: new Date().toISOString(),
  approvals: [],
};
const output = '中'.repeat(26000) + '🚀'.repeat(4200);
const messages = [
  'MCP tool · completed\n' +
    JSON.stringify({ name: 'read_doc', input: { path: 'notes' }, output: 'secret=fixture' }),
  'MCP tool · completed\n' + JSON.stringify({ name: 'list_docs', output: [] }),
  'Command · completed\n' + JSON.stringify({ command: 'echo 原文', output }),
].map((text, i) => ({
  messageId: 'call-' + i,
  turnId: session.turnId,
  role: 'tool',
  at: session.updatedAt,
  status: 'completed',
  text,
}));
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const browser = await chromium.launch({ headless: true, executablePath: process.env.RH_CHROME });
try {
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [1440, 900],
  ]) {
    const mobile = width < 768;
    const page = await browser.newPage({
      viewport: { width, height },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error' && /hydration/i.test(message.text()))
        errors.push(message.text());
    });
    const capture = async (name) => {
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
      if (process.env.RH_RESULTS)
        await page.screenshot({
          animations: 'disabled',
          path: join(process.env.RH_RESULTS, 'rh22-' + width + '-' + name + '.png'),
        });
    };
    // Verify the real touch area and hit target after scrolling the short modal, not just visibility.
    const touchable = async (locator) => {
      await locator.scrollIntoViewIfNeeded();
      assert(
        await locator.evaluate((node, mobile) => {
          const rect = node.getBoundingClientRect();
          return (
            (!mobile || (rect.width >= 44 && rect.height >= 44)) &&
            rect.left >= 0 &&
            rect.right <= innerWidth &&
            rect.top >= 0 &&
            rect.bottom <= innerHeight &&
            node.contains(
              document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
            )
          );
        }, mobile),
        'Obscured or undersized button ' + locator,
      );
    };
    const press = async (locator) => {
      await touchable(locator);
      if (mobile) await locator.tap();
      else await locator.click();
    };
    await page.addInitScript(
      ({ user, dark }) => {
        localStorage.setItem(
          'agent-chamber.web-next.auth.v1',
          JSON.stringify({
            accessToken: 'fixture-only',
            refreshToken: 'fixture-only',
            tokenType: 'Bearer',
            user,
            expiresIn: 3600,
            expiresAt: Date.now() + 3600000,
          }),
        );
        if (dark) localStorage.setItem('agent-chamber.web-next.theme.v1', 'obsidian');
      },
      { user: fixtureUser, dark: width === 320 },
    );
    const actions = [];
    let title = '核对多端同步和移动端会话展示 · ' + '长标题'.repeat(20);
    let goal = {
      revision: 'initial',
      status: 'active',
      operations: ['pause', 'cancel'],
      objective: '检查手机端目标状态与派遣详情。\n' + '长目标'.repeat(1000),
      truncated: true,
      tokensUsed: 3500,
      tokenBudget: 50000,
    };
    await page.route('**/*', (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      if (!path.startsWith('/api/'))
        return url.origin === origin ? route.continue() : route.abort();
      const ok = (data) => route.fulfill({ json: { code: 200, data } });
      if (path.endsWith('/users/me')) return ok(fixtureUser);
      if (!path.includes('/remote/')) return ok([]);
      if (path.endsWith('/events'))
        return route.fulfill({ contentType: 'text/event-stream', body: '' });
      if (request.headers()['x-chamber-session-tools'] !== '1')
        errors.push('No native header ' + path);
      if (path.endsWith('/endpoints')) return ok([device]);
      const capabilities = {
        send: true,
        busySend: 'steer',
        stop: true,
        approve: true,
        resume: true,
        access: { sandbox: 'workspaceWrite', approval: 'on-request' },
        // Deliberately vary the advertised limit independently of the client label.
        native: {
          rename: true,
          ...(width === 390 && { titleMaxBytes: 15 }),
          subagents: { dispatched: 3, running: 1 },
        },
      };
      if (path.endsWith('/sessions')) return ok([{ ...session, title, capabilities }]);
      if (path.endsWith('/snapshot')) {
        if (goal) capabilities.native.goal = goal;
        return ok({ session: { ...session, title, capabilities }, messages, nextCursor: null });
      }
      if (path.endsWith('/commands')) {
        const { action, commandId, expectedRuntimeId, sessionId } = request.postDataJSON();
        if (expectedRuntimeId !== session.runtimeId || sessionId !== session.id)
          errors.push('Wrong target');
        actions.push(action.operation ?? action.kind);
        if (action.kind === 'rename') {
          if (action.expectedTitle !== title) errors.push('Wrong title');
          title = action.title;
        }
        if (action.kind === 'goal') {
          if (action.expectedRevision !== goal.revision) errors.push('Wrong revision');
          goal =
            action.operation === 'cancel'
              ? undefined
              : {
                  ...goal,
                  revision: commandId,
                  status: action.operation === 'pause' ? 'paused' : 'active',
                  operations: [action.operation === 'pause' ? 'resume' : 'pause', 'cancel'],
                };
        }
        return ok({ commandId, sessionId, state: 'applied' });
      }
      errors.push('Unexpected route ' + path);
      return route.abort();
    });
    await page.goto(origin + '/remote');
    const more = button(page, '更多会话操作');
    await more.waitFor();
    assert.equal(await page.getByLabel('1 个子 Agent 运行中').innerText(), '1');
    await capture('list');
    if (!mobile) await more.hover();
    await press(more);
    await press(button(page, '重命名会话'));
    if (mobile) await page.setViewportSize({ width, height: 340 });
    if (width === 390) {
      await page.getByLabel('会话名称').fill('移动端验收👍');
      await page.getByText(/已用 19 \/ 15 字节/).waitFor();
      assert(await button(page, '保存名称').isDisabled());
      await capture('over-limit');
    }
    await page.getByLabel('会话名称').fill('移动端验收');
    await capture('rename');
    await press(button(page, '保存名称'));
    if (mobile) await page.setViewportSize({ width, height });
    const goalSummary = page.getByText('目标执行中');
    await goalSummary.waitFor();
    const running = goalSummary.locator('xpath=ancestor::header').getByLabel('1 个子 Agent 运行中');
    assert.equal(await running.innerText(), '1');
    const info = button(page, /^查看会话信息/);
    if (mobile) {
      assert(
        await info.getByText(/工作区可写/).evaluate((node) => {
          const text = Array.from(node.childNodes).find((child) =>
            child.textContent.includes('工作区可写'),
          );
          const range = document.createRange();
          range.setStart(text, 0);
          range.setEnd(text, text.textContent.indexOf('工作区可写') + 5);
          return range.getBoundingClientRect().right <= node.getBoundingClientRect().right;
        }),
        'Permission summary was clipped',
      );
    }
    await capture('session');
    // RH-27 · 保留真实触控和同一页历史，避免横滑被浏览器当作返回上一页。
    const editor = page.getByRole('textbox', { name: '消息', exact: true });
    const timeline = page.getByRole('region', { name: '会话消息' });
    await editor.fill('保留草稿');
    if (mobile) {
      const switcher = button(page, '切换会话');
      assert(await switcher.evaluate((el) => !!el.closest('header')));
      assert.equal(await page.locator('[aria-controls="remote-directory"]').count(), 0);
      await touchable(switcher);
      const client = await page.context().newCDPSession(page);
      const bounds = await timeline.boundingBox();
      for (let step = 0; step <= 9; ++step) {
        // 手指滑到位再松开。高速甩动时 Chromium 可能用下一次轻触停止惯性，不产生 click。
        if (step === 9) await page.waitForTimeout(120);
        await client.send('Input.dispatchTouchEvent', {
          type: step === 0 ? 'touchStart' : step === 9 ? 'touchEnd' : 'touchMove',
          touchPoints: step === 9 ? [] : [{ x: 37 + step * 22, y: bounds.y + bounds.height / 2 }],
        });
      }
      await client.detach();
      const drawer = page.getByRole('dialog', { name: '切换会话' });
      await drawer.waitFor();
      await capture('drawer');
      const actions = button(drawer, '更多会话操作');
      await press(actions);
      await touchable(button(drawer, '会话协作'));
      await page.keyboard.press('Escape');
      assert(await drawer.isVisible());
      assert.equal(await actions.getAttribute('aria-expanded'), 'false');
      assert(await actions.evaluate((el) => el === document.activeElement));
      const search = drawer.getByRole('searchbox');
      await search.fill('移动端');
      await page.setViewportSize({ width, height: 340 });
      await press(button(drawer, /移动端验收/).first());
      await drawer.waitFor({ state: 'hidden' });
      await page.setViewportSize({ width, height });
      await press(switcher);
      assert.equal(await search.inputValue(), '移动端');
      await press(button(drawer, '关闭对话框'));
    } else {
      const before = await timeline.boundingBox();
      const handle = button(page, '收起会话列表');
      const assertPosition = async (target, edge) => {
        await touchable(target);
        const bounds = await target.boundingBox();
        const pane = await target.evaluate((el) => {
          const rect = document
            .getElementById(el.getAttribute('aria-controls'))
            .parentElement.getBoundingClientRect();
          return { y: rect.y + rect.height / 2, inHeader: !!el.closest('header') };
        });
        assert(!pane.inHeader);
        assert(Math.abs(bounds.x + bounds.width / 2 - edge) < 2);
        assert(Math.abs(bounds.y + bounds.height / 2 - pane.y) < 2);
      };
      await assertPosition(handle, before.x);
      await handle.focus();
      await page.keyboard.press('Enter');
      const restore = button(page, '展开会话列表');
      await assertPosition(restore, (await timeline.boundingBox()).x);
      assert(await restore.evaluate((el) => el === document.activeElement));
      assert((await timeline.boundingBox()).width > before.width + 260);
      await capture('folded');
      await press(button(page, '展开会话列表'));
    }
    assert.equal(await editor.inputValue(), '保留草稿');
    assert.deepEqual(actions, ['rename']);
    await editor.fill('');
    const initialHeight = await info.evaluate((el) => el.closest('header').clientHeight);
    await press(info);
    await press(button(page.getByRole('dialog'), '重命名会话'));
    assert.equal(await page.getByLabel('会话名称').inputValue(), '移动端验收');
    assert(await button(page, '保存名称').isDisabled());
    await press(button(page, '取消'));
    await press(info);
    await page.getByText(/已派遣 3 个子 Agent · 1 个运行中/).waitFor();
    await capture('goal');
    await touchable(button(page, '暂停目标'));
    await capture('controls');
    await press(button(page, '暂停目标'));
    await page.getByText('目标已暂停').waitFor();
    await press(info);
    await press(button(page, '继续目标'));
    await page.getByText('目标执行中').waitFor();
    await press(info);
    await press(button(page, '取消目标'));
    await press(button(page, '保留目标'));
    assert.deepEqual(actions, ['rename', 'pause', 'resume']);
    await press(button(page, '取消目标'));
    await touchable(button(page, '确认取消目标'));
    await capture('confirm');
    await press(button(page, '确认取消目标'));
    await page.getByText(/已取消原生目标/).waitFor();
    await page.getByText('目标执行中').waitFor({ state: 'hidden' });
    await press(info);
    await page.getByText('未同步到原生目标。').waitFor();
    assert.equal(await info.evaluate((el) => el.closest('header').clientHeight), initialHeight);
    assert.deepEqual(actions, ['rename', 'pause', 'resume', 'cancel']);
    await press(button(page, '关闭对话框'));
    await button(page, /执行了 3 次工具调用/).click();
    await button(page, /工具调用 · read_doc/).click();
    await page.getByText('secret=fixture', { exact: true }).waitFor();
    await button(page, /执行命令 · echo 原文/).click();
    const command = page.getByRole('region', { name: '工具调用原文' }).last();
    assert.equal(
      await command
        .getByText('输出', { exact: true })
        .evaluate((el) => el.nextElementSibling.textContent),
      output,
    );
    await command.locator('summary').click();
    assert.equal(await command.locator('details pre').textContent(), messages[2].text);
    await capture('native-tools');
    assert.deepEqual(errors, []);
    console.log('RH-22 browser OK', width, height);
    await page.close();
  }
} finally {
  await browser.close();
}
