import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TextDecoder, TextEncoder } from 'node:util';
import type {
  CollaborationPolicy,
  CommandRequest,
  NativeGoal,
  NativeSessionTools,
  RemoteDeviceStatus,
  RemoteEndpoint,
  RemoteMessage,
  RemoteSession,
  RemoteTurnOutcome,
  SessionBinding,
} from '@agent-chamber/remote-protocol';
import RemotePage from '../src/app/remote/page';
import { API_ROOT, httpReadEvents } from '../src/lib/http';
import { remoteApi } from '../src/lib/remote-api';
import { DeviceRuntime } from '../src/scenes/remote/DeviceRuntime';
import { sendLabel } from '../src/scenes/remote/SessionPane';
import { contextUsage } from '../src/scenes/remote/SessionControls';
import { mergeSnapshot, refreshNativeWindow } from '../src/scenes/remote/use-remote';
import { executeOnce, receiptLabel } from '../src/scenes/remote/use-commands';
import {
  installerOrigins,
  windowsInstallCommand,
  connectorRelease,
  unixInstallCommand,
} from '../src/scenes/remote/connector-install';
import { deferred, testUser } from './auth-fixtures';

const mockAuth = {
  user: testUser,
  getAccessToken: () => 'test-access',
  refreshAccessToken: jest.fn(),
};
jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
const mockFetch = jest.fn();
global.fetch = mockFetch;
Object.assign(global, { TextDecoder, TextEncoder });
const workspace = {
  installationId: 'codex',
  workspaceId: 'work',
  label: '项目目录',
  harness: 'Codex',
  create: true,
};
const at = '2026-10-30T03:00:00.000Z';
const device: RemoteEndpoint = {
  id: '854aa051-0e3e-49d0-8abd-e642f0753572',
  name: '主机',
  online: true,
  lastSeenAt: at,
  workspaces: [workspace],
};
const original: RemoteSession = {
  id: 'aa8aad37-3bf4-4326-96de-03261b06a602',
  endpointId: device.id,
  title: '原会话',
  installationId: 'codex',
  workspaceId: 'work',
  runtimeId: 'instance',
  turnId: 't1',
  phase: 'active',
  updatedAt: at,
  approvals: [],
  capabilities: { send: true, busySend: 'steer', stop: true, approve: true, resume: true },
};
const msg: RemoteMessage = {
  messageId: 'm1',
  text: '**进度**',
  role: 'assistant',
  status: 'streaming',
  at,
  turnId: 't1',
};
const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ code: 200, data }) });
let session: RemoteSession;
let messages: RemoteMessage[];
let turnOutcomes: RemoteTurnOutcome[] | undefined;
let olderOutcomes: RemoteTurnOutcome[] | undefined;
let endpoints: RemoteEndpoint[];
let requests: CommandRequest[];
let execute: (request: CommandRequest) => unknown;
let streamSignal: AbortSignal;
let readStatus: number;
const commandRoute = '/endpoints/' + device.id + '/commands';
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const linkId = '0d171a22-02c9-4174-aadb-912517a444f5';
const requestId = '17c16d4a-9cbb-4c7b-954a-2f0819bf8862';
const preview = () => ({
  requestId,
  userCode: 'ABC234',
  name: '开发机',
  workspaces: [
    { ...workspace, installationId: device.id, workspaceId: original.id, label: '本地项目' },
  ],
  expiresAt: new Date(Date.now() + 60000).toISOString(),
});
const previewResponse = jest.fn();
const decisionResponse = jest.fn();
const statusResponse = jest.fn();

beforeEach(() => {
  session = original;
  messages = [msg];
  turnOutcomes = undefined;
  olderOutcomes = undefined;
  endpoints = [device];
  requests = [];
  readStatus = 200;
  mockAuth.user = testUser;
  previewResponse.mockReset().mockImplementation(() => ok(preview()));
  statusResponse.mockReset().mockImplementation(() => ok({ status: 'approved' }));
  decisionResponse
    .mockReset()
    .mockImplementation(() => ok({ status: 'approved', confirmOnDevice: false }));
  execute = (req) => ok({ commandId: req.commandId, state: 'applied', sessionId: session.id });
  mockFetch.mockReset().mockImplementation(async (url: string, init: RequestInit) => {
    if (url === releaseUrl || url === releaseUrl.replace('windows-x64', 'macos-arm64'))
      return { ok: false, status: 404 };
    const path = url.slice((API_ROOT + '/remote').length);
    switch (path) {
      case '/endpoints':
        return ok(endpoints);
      case '/endpoints/' + device.id + '/status':
        return ok({ endpointId: device.id, name: device.name, status: 'unsupported' });
      case '/sessions?recovery=1':
        return ok(endpoints.length ? [session] : []);
      case '/events':
        streamSignal = init.signal!;
        return new Promise(() => {});
      case commandRoute: {
        const request = JSON.parse(String(init.body)) as CommandRequest;
        requests.push(request);
        return execute(request);
      }
      case '/authorizations/preview?recovery=1':
        return previewResponse(JSON.parse(String(init.body)), init.method);
      case '/authorizations/decide?claude=1':
        return decisionResponse(JSON.parse(String(init.body)), init.method);
      case '/authorizations/status':
        return statusResponse(JSON.parse(String(init.body)), init.method, init.signal);
      case '/sessions/' + session.id + '/snapshot?recovery=1':
        if (readStatus !== 200)
          return { ok: false, status: readStatus, json: async () => ({ code: 404 }) };
        return ok({ session, messages, turnOutcomes, nextCursor: 'a+b' });
      case '/sessions/' + session.id + '/snapshot?recovery=1&cursor=' + requestId:
        return ok({
          session,
          messages: [{ ...msg, messageId: 'm-earlier', turnId: 't-earlier', text: '电脑上的记录' }],
          nextCursor: null,
        });
      case '/sessions/' + session.id + '/snapshot?recovery=1&cursor=a%2Bb':
        return ok({
          session,
          messages: [{ ...msg, messageId: 'm0', turnId: 't0', text: '早期记录' }, msg],
          turnOutcomes: olderOutcomes,
          ...(session.capabilities.historyPage && { historyAnchor: requestId }),
          nextCursor: null,
        });
      case '/sessions/' + session.id + '/clear':
        endpoints = [];
        return ok({ cleared: true });
      case '/revoke-all':
      case '/endpoints/' + device.id + '/revoke':
        endpoints = [];
        return ok({ revoked: true });
      default:
        if (path.startsWith('/commands/'))
          return ok({
            commandId: path.split('/').pop(),
            state: 'applied',
            delivery: 'steer',
            turnId: 't1',
          });
        throw new Error(path);
    }
  });
});

async function open() {
  const view = render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: /原会话/ }));
  expect(await screen.findByText('进度')).toBeInTheDocument();
  return view;
}

function setAccess(access: RemoteSession['capabilities']['access']) {
  session = { ...session, capabilities: { ...session.capabilities, access } };
}

/** Same computer and directory label, but a separate authorized installation and runtime. */
function setKimiFixture(nativeMode: 'manual' | 'auto' | 'yolo', busySend: 'native' | 'queue') {
  const kimi = {
    ...workspace,
    harness: 'Kimi Code Desktop',
    installationId: 'kimi-install',
    workspaceId: 'kimi-project',
    create: false,
  };
  endpoints = [{ ...device, workspaces: [workspace, kimi] }];
  session = {
    ...original,
    installationId: kimi.installationId,
    workspaceId: kimi.workspaceId,
    runtimeId: 'kap-host',
    capabilities: {
      ...original.capabilities,
      access: { sandbox: 'unknown', approval: 'unknown', nativeMode },
      resume: false,
      busySend,
    },
  };
}

function setClaudeFixture(state: 'catalog' | 'history' | 'waiting' | 'live') {
  const live = state === 'live';
  const claude = { ...workspace, harness: 'claude-code', installationId: 'cli' };
  endpoints = [
    {
      ...device,
      workspaces: [{ ...claude, createAccessModes: ['manual', 'plan', 'acceptEdits'] }],
    },
  ];
  session = {
    ...original,
    installationId: claude.installationId,
    phase: live ? 'active' : 'unloaded',
    turnId: live ? original.turnId : null,
    capabilities: {
      claude: state,
      send: live,
      busySend: live ? 'native' : 'none',
      stop: false,
      approve: live,
      resume: state === 'history',
      ...(state === 'history' && { historyPage: linkId }),
      access: { sandbox: 'unknown', approval: 'unknown', claudeMode: 'default' },
      controls: { model: 'Flash', effort: 'high', source: 'last' },
    },
  };
}

function offlineFixture(stage: 'catalog' | 'history', resume = true) {
  session = {
    ...original,
    phase: 'unloaded',
    turnId: null,
    runtimeId: 'archive',
    capabilities: {
      offline: stage,
      send: false,
      approve: false,
      stop: false,
      busySend: 'none',
      resume,
      ...(stage === 'history' && { historyPage: linkId }),
    },
  };
}

it('opens Antigravity history from the session tree without offering unsupported actions', async () => {
  offlineFixture('catalog', false);
  endpoints = [
    { ...device, workspaces: [{ ...workspace, harness: 'antigravity', create: false }] },
  ];
  execute = async (req) => {
    offlineFixture('history', false);
    session = { ...session, runtimeId: 'verified-history' };
    return ok({ commandId: req.commandId, state: 'applied', sessionId: session.id });
  };
  await open();
  expect(await screen.findByText(/目前只能查看 Antigravity 会话/)).toBeVisible();
  expect(screen.getByText(/Agent Chamber 辅助程序/)).toHaveTextContent('Gemini Helium');
  expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }]);
  expect(screen.queryByLabelText('消息')).toBeNull();
  expect(
    screen.queryByRole('button', { name: /继续原会话|会话设置|压缩上下文|恢复并发送/ }),
  ).toBeNull();
});

function antigravityFixture(phase: 'idle' | 'unknown', runtimeId: string, withMedia = false) {
  endpoints = [
    { ...device, workspaces: [{ ...workspace, harness: 'antigravity', create: false }] },
  ];
  session = {
    ...original,
    runtimeId,
    phase,
    turnId: null,
    capabilities: {
      send: phase === 'idle',
      busySend: 'none',
      stop: false,
      approve: false,
      resume: false,
      historyPage: linkId,
      media: withMedia ? media : { files: true, images: false, fetch: false },
    },
  };
}

it('explains unknown Antigravity permissions only on demand without interrupting the draft', async () => {
  antigravityFixture('idle', 'bridge');
  await open();
  const editor = await screen.findByLabelText('消息');
  fireEvent.change(editor, { target: { value: '保留草稿' } });
  const status = button('权限未知');
  expect(screen.queryByRole('tooltip')).toBeNull();
  const mouse = (type: string) =>
    Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType: 'mouse' });
  fireEvent(status, mouse('pointerover'));
  expect(screen.getByRole('tooltip')).toHaveTextContent(
    'Chamber 未获取到此会话的权限设置。是否需要审批由 Antigravity 决定。',
  );
  fireEvent(status, mouse('pointerout'));
  expect(screen.queryByRole('tooltip')).toBeNull();
  act(() => status.focus());
  expect(status).toHaveAccessibleDescription(/由 Antigravity 决定/);
  fireEvent.keyDown(status, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(status).toHaveFocus();
  expect(editor).toHaveValue('保留草稿');
  expect(requests.map((r) => r.action.kind)).toEqual(['open']);
});

it('keeps the Antigravity draft and explains a worker update without confirming or retrying', async () => {
  antigravityFixture('idle', 'bridge');
  await open();
  const editor = await screen.findByLabelText('消息');
  execute = () => ({
    ok: false,
    status: 409,
    json: async () => ({ code: 409, data: { reason: 'antigravity_connector_update_required' } }),
  });
  fireEvent.change(editor, { target: { value: '等设备更新' } });
  fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
  fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true, repeat: true });
  await screen.findByText(/请先更新该电脑上的 Chamber Connector/);
  expect(editor).toHaveValue('等设备更新');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'send']);
  expect(requests[1].action).toEqual({
    kind: 'send',
    mode: 'auto',
    text: '等设备更新',
    expectedTurnId: null,
    antigravityAccess: 'native',
  });
});

it('sends a long Antigravity prompt and file once, then displays only the original native steps', async () => {
  antigravityFixture('idle', 'bridge-1');
  const file = {
    ...picture,
    kind: 'file' as const,
    name: '验证.txt',
    mime: 'application/octet-stream',
  };
  const upload = jest.fn(() => ok(file));
  intercept((path) => (path === uploadPath ? upload() : undefined));
  await open();
  await screen.findByText(/可附普通文件/);
  expect(screen.queryByRole('button', { name: /会话设置|上下文 ·|停止本轮|本轮插话/ })).toBeNull();
  const text = '长'.repeat(6088) + '原文末尾';
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], file.name)] } });
  execute = ({ commandId }) => ok({ commandId, state: 'accepted', delivery: 'native' });
  fireEvent.click(button('发送'));
  expect(screen.queryByRole('dialog')).toBeNull();
  await screen.findByText(/原生客户端已受理/);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(requests[1]).toMatchObject({
    sessionId: original.id,
    expectedRuntimeId: 'bridge-1',
    action: {
      kind: 'send',
      mode: 'auto',
      expectedTurnId: null,
      text,
      antigravityAccess: 'native',
      attachments: [file],
    },
  });
  expect(requests[1].action).not.toHaveProperty('confirmUnknownAccess');
  // The acknowledgement may arrive before the first snapshot. Do not invent an echo.
  expect(screen.queryByText(/原文末尾/)).toBeNull();
  fireEvent.click(button('关闭提示'));
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
  const echo: RemoteMessage = {
    ...msg,
    role: 'user',
    status: 'completed',
    turnId: null,
    messageId: 'ag:a:4:user',
    text,
    attachments: [file],
  };
  antigravityFixture('unknown', 'bridge-1');
  messages = [echo];
  fireEvent.click(button('刷新会话'));
  await screen.findByText(file.name);
  expect(button('预览 · 验证.txt')).toBeEnabled();
  expect(screen.getByLabelText('展开的输出')).toHaveTextContent(text);
  antigravityFixture('idle', 'bridge-2');
  messages = [
    echo,
    { ...msg, messageId: 'ag:a:5:reply', text: '原会话回答', status: 'completed', turnId: null },
  ];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('原会话回答');
  await screen.findByLabelText('消息');
  expect(screen.getAllByText(file.name)).toHaveLength(1);
  expect(screen.getAllByText(/原文末尾/)).toHaveLength(1);
  expect(requests.map((req) => req.action.kind)).toEqual(['open', 'send']);
});

it('keeps the Antigravity editor after acceptance and retires the receipt only on aligned idle', async () => {
  antigravityFixture('idle', 'before');
  await open();
  const input = await screen.findByLabelText('消息');
  execute = ({ commandId }) => ok({ commandId, state: 'accepted', delivery: 'native' });
  fireEvent.change(input, { target: { value: '读文件' } });
  fireEvent.click(button('发送'));
  await screen.findByText(/原生客户端已受理/);
  expect(screen.getByLabelText('消息')).toBe(input);
  expect(input).toHaveValue('');
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull();

  // A retry and a final answer can arrive before the native idle evidence.
  antigravityFixture('unknown', 'before');
  messages = [
    {
      ...msg,
      messageId: 'ag:a:2:user',
      role: 'user',
      text: '读文件',
      status: 'completed',
      turnId: null,
    },
    { ...msg, messageId: 'ag:a:3:error', text: '请求失败', status: 'failed', turnId: null },
    tool('ag:a:4:read', { text: 'read_file', turnId: null }),
    { ...msg, messageId: 'ag:a:6:reply', text: '重试后的回答', status: 'completed', turnId: null },
  ];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('重试后的回答');
  expect(screen.getByText(/尚未确认会话空闲/)).toBeVisible();
  expect(screen.getByLabelText('消息')).toBe(input);
  fireEvent.change(input, { target: { value: '下一问' } });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

  let listed = session;
  intercept((path) => (path === '/sessions?recovery=1' ? ok([listed]) : undefined));
  antigravityFixture('idle', 'after');
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/正在同步会话状态/);
  expect(screen.getByText(/原生客户端已受理/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

  listed = session;
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/可附普通文件/);
  expect(screen.queryByText(/原生客户端已受理/)).toBeNull();
  expect(screen.getByLabelText('消息')).toHaveValue('下一问');
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'send']);
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  await screen.findByText(/原生客户端已受理/);
  expect(requests).toHaveLength(3);
  expect(requests[2]).toMatchObject({
    expectedRuntimeId: 'after',
    action: { kind: 'send', text: '下一问' },
  });
});

it('keeps the Antigravity draft during a wait until a shortcut on the next idle instance', async () => {
  antigravityFixture('idle', 'before');
  const file = { ...picture, kind: 'file', name: '草稿.txt', mime: 'application/octet-stream' };
  const upload = jest.fn(() => ok(file));
  intercept((path) => (path === uploadPath ? upload() : undefined));
  await open();
  const input = await screen.findByLabelText('消息');
  fireEvent.change(input, { target: { value: '等我确认' } });
  fireEvent.paste(input, { clipboardData: { files: [new File(['x'], '草稿.txt')] } });
  antigravityFixture('unknown', 'before');
  fireEvent(window, new Event('online'));
  expect(await screen.findByText(/尚未确认会话空闲/)).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: /^(发送|连接原会话|继续原会话)$/ })).toBeNull();
  expect(screen.getByLabelText('消息')).toHaveValue('等我确认');
  expect(screen.getByText('草稿.txt')).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  antigravityFixture('idle', 'after');
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/可附普通文件/);
  expect(requests.map((req) => req.action.kind)).toEqual(['open']);
  expect(upload).not.toHaveBeenCalled();
  execute = ({ commandId }) => ok({ commandId, state: 'accepted', delivery: 'native' });
  fireEvent.keyDown(screen.getByLabelText('消息'), { key: 'Enter', metaKey: true });
  await screen.findByText(/原生客户端已受理/);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(requests.map((req) => req.action.kind)).toEqual(['open', 'send']);
  expect(requests[1]).toMatchObject({
    expectedRuntimeId: 'after',
    action: { antigravityAccess: 'native' },
  });
});

it('keeps the Antigravity draft if a pasted image is classified as a regular file', async () => {
  antigravityFixture('idle', 'bridge', true);
  const file = { ...picture, kind: 'file', mime: 'application/octet-stream' };
  const upload = jest.fn(() => ok(file));
  intercept((path) => (path === uploadPath ? upload() : undefined));
  await open();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '请看图' } });
  fireEvent.paste(input, {
    clipboardData: { files: [new File(['x'], picture.name), new File(['x'], '保留.txt')] },
  });
  fireEvent.click(button('发送'));
  expect(await screen.findByRole('alert')).toHaveTextContent('识别为图片');
  expect(input).toHaveValue('请看图');
  expect(screen.getByText('保留.txt')).toBeVisible();
  expect(button('发送')).toBeDisabled();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  expect(upload).toHaveBeenCalledTimes(1);
  fireEvent.click(button('移除 · ' + picture.name));
  expect(button('发送')).toBeEnabled();
});

it('rejects mixed image batches and keeps oversized Antigravity input intact', async () => {
  antigravityFixture('idle', 'bridge');
  await open();
  const input = await screen.findByLabelText('消息');
  const regular = new File(['x'], '普通.txt');
  fireEvent.change(screen.getByLabelText('选择附件'), {
    target: { files: [regular, screenshot()] },
  });
  expect(screen.getByRole('alert')).toHaveTextContent(/本批附件未添加/);
  expect(screen.queryByText(regular.name)).toBeNull();
  fireEvent.paste(input, { clipboardData: { files: [new File(['x'], '无类型.jpg')] } });
  expect(screen.queryByText('无类型.jpg')).toBeNull();
  expect(screen.queryByLabelText('选择相片')).toBeNull();
  expect(input).not.toHaveAttribute('maxlength');
  const long = '字'.repeat(16001);
  fireEvent.change(input, { target: { value: long } });
  expect(input).toHaveValue(long);
  expect(button('发送')).toBeDisabled();
  expect(screen.getByText(/超出输入上限/)).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(requests.map((req) => req.action.kind)).toEqual(['open']);
  expect(mockFetch.mock.calls.some(([url]) => url.endsWith(uploadPath))).toBe(false);
});

it.each([
  ['input_too_large', '超出输入上限'],
  ['attachment_failed', '未能准备好全部附件'],
])('explains Antigravity rejection %s and retains the uploaded draft', async (reason, message) => {
  antigravityFixture('idle', 'bridge');
  const file = { ...picture, kind: 'file', name: '输入.txt', mime: 'application/octet-stream' };
  intercept((path) => (path === uploadPath ? ok(file) : undefined));
  await open();
  const input = await screen.findByLabelText('消息');
  execute = ({ commandId }) => ok({ commandId, state: 'rejected', reason });
  fireEvent.change(input, { target: { value: '请核对' } });
  fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], file.name)] } });
  fireEvent.click(button('发送'));
  await screen.findByText(new RegExp(message));
  expect(input).toHaveValue('请核对');
  expect(screen.getByText(file.name)).toBeVisible();
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'send']);
});

it('reopens Antigravity history after a native receipt without resending or resuming', async () => {
  antigravityFixture('idle', 'bridge');
  await open();
  fireEvent.click(button('查看会话信息'));
  expect(screen.getByRole('dialog')).toHaveTextContent(/可能保留完整输入/);
  fireEvent.click(button('关闭对话框'));
  execute = ({ commandId, action }) => {
    if (action.kind === 'send') {
      offlineFixture('catalog', false);
      return ok({ commandId, state: 'accepted', delivery: 'native' });
    }
    offlineFixture('history', false);
    return ok({ commandId, state: 'applied', sessionId: session.id });
  };
  fireEvent.change(await screen.findByLabelText('消息'), { target: { value: '原会话文字' } });
  fireEvent.click(button('发送'));
  fireEvent.click(await screen.findByRole('button', { name: '连接原会话' }));
  await screen.findByText(/目前只能查看 Antigravity 会话/);
  expect(requests.map((r) => r.action)).toEqual([
    { kind: 'open' },
    {
      kind: 'send',
      mode: 'auto',
      text: '原会话文字',
      expectedTurnId: null,
      antigravityAccess: 'native',
    },
    { kind: 'open' },
  ]);
});

const agProject = 'a'.repeat(64);
const agWorkspace = {
  ...workspace,
  harness: 'antigravity',
  create: false,
  antigravityProject: agProject,
};
const agCreate = {
  kind: 'create',
  installationId: workspace.installationId,
  workspaceId: workspace.workspaceId,
  access: 'native',
  antigravityProject: agProject,
};

async function startAntigravityCreation() {
  endpoints = [{ ...device, workspaces: [agWorkspace] }];
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '在 主机 的 Antigravity 新建会话' }));
  expect(screen.getByText(/新建空会话/)).toHaveTextContent('Gemini Helium（低），沿用原生权限');
  expect(screen.queryByLabelText('初始权限')).toBeNull();
  expect(screen.queryByLabelText('消息')).toBeNull();
  expect(screen.queryByLabelText('选择附件')).toBeNull();
  fireEvent.click(button('创建会话'));
}

// Keep a more recently updated conversation in the very same project throughout creation.
function antigravityCatalog(withMedia = false) {
  offlineFixture('catalog', false);
  const recent = { ...session, updatedAt: '2026-12-29T04:00:00.000Z' };
  messages = [];
  intercept((path) => {
    if (path === '/sessions?recovery=1')
      return ok(session.id === recent.id ? [recent] : [recent, session]);
    if (path === '/sessions/' + linkId + '/snapshot?recovery=1')
      return ok({ session, messages, nextCursor: null });
  });
  execute = ({ action, commandId }) => {
    if (action.kind === 'create') session = { ...session, id: linkId, title: '' };
    if (action.kind === 'open') {
      antigravityFixture('idle', 'opened-blank', withMedia);
      endpoints = [{ ...device, workspaces: [agWorkspace] }];
      session = { ...session, id: linkId, title: '' };
    }
    return action.kind === 'send'
      ? ok({ commandId, state: 'accepted', delivery: 'native' })
      : ok({ commandId, state: 'applied', sessionId: session.id });
  };
}

it.each(['text', 'file', 'both', 'image', 'captioned'])(
  'opens the acknowledged Antigravity root and sends the first %s input once',
  async (kind) => {
    const image = kind === 'image' || kind === 'captioned';
    antigravityCatalog(image);
    const text = kind === 'file' || kind === 'image' ? '' : '第一条问题';
    const file = image
      ? picture
      : { ...picture, kind: 'file' as const, name: '首问.txt', mime: 'application/octet-stream' };
    const upload = jest.fn(() => ok(file));
    intercept((path) => (path === '/sessions/' + linkId + '/attachments' ? upload() : undefined));
    await startAntigravityCreation();
    await screen.findByText(image ? /原生工具读取图片副本/ : /可附普通文件/);
    expect(screen.getByText('暂无已同步消息')).toBeVisible();
    expect(requests).toEqual([
      { commandId: expect.any(String), action: agCreate },
      {
        commandId: expect.any(String),
        sessionId: linkId,
        expectedRuntimeId: 'archive',
        action: { kind: 'open' },
      },
    ]);
    const input = screen.getByLabelText('消息');
    fireEvent.change(input, { target: { value: '   ' } });
    expect(button('发送')).toBeDisabled();
    if (text) fireEvent.change(input, { target: { value: text } });
    if (kind !== 'text')
      fireEvent.paste(input, {
        clipboardData: { files: [image ? screenshot() : new File(['x'], file.name)] },
      });
    fireEvent.click(button('发送'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await screen.findByText(/原生客户端已受理/);
    expect(upload).toHaveBeenCalledTimes(kind === 'text' ? 0 : 1);
    expect(requests[2]).toEqual({
      commandId: expect.any(String),
      sessionId: linkId,
      expectedRuntimeId: 'opened-blank',
      action: {
        kind: 'send',
        mode: 'auto',
        text,
        expectedTurnId: null,
        antigravityAccess: 'native',
        ...(kind !== 'text' && { attachments: [file] }),
      },
    });
    expect(screen.queryByText('第一条问题')).toBeNull();
    expect(screen.queryByText(file.name)).toBeNull();
    messages = [
      {
        ...msg,
        messageId: 'ag:root:0:user',
        turnId: null,
        role: 'user',
        text,
        status: 'completed',
        ...(kind !== 'text' && { attachments: [file] }),
      },
      {
        ...msg,
        messageId: 'ag:root:1:reply',
        turnId: null,
        text: '原生第一条回答',
        status: 'completed',
      },
    ];
    session = { ...session, runtimeId: 'next-idle' };
    fireEvent.click(button('刷新会话'));
    expect(await screen.findByText('原生第一条回答')).toBeVisible();
    expect(await screen.findByRole('button', { name: '发送' })).toBeDisabled();
    expect(screen.queryByText(/原生客户端已受理/)).toBeNull();
    if (text) expect(screen.getAllByText(text)).toHaveLength(1);
    if (kind !== 'text') expect(screen.getAllByText(file.name)).toHaveLength(1);
    if (image) expect(button('查看原图 · ' + picture.name)).toBeEnabled();
    expect(requests.map((r) => r.action.kind)).toEqual(['create', 'open', 'send']);
  },
);

it('withdraws a replaced project selection and explains unavailable Antigravity projects', async () => {
  endpoints = [{ ...device, workspaces: [agWorkspace] }];
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '新建' }));
  const select = screen.getByLabelText('设备与工作区') as HTMLSelectElement;
  expect(button('创建会话')).toBeDisabled();
  fireEvent.change(select, { target: { value: select.options[1].value } });
  expect(button('创建会话')).toBeEnabled();
  endpoints = [{ ...device, workspaces: [{ ...agWorkspace, antigravityProject: 'b'.repeat(64) }] }];
  fireEvent(window, new Event('online'));
  await waitFor(() => expect(select).toHaveValue(''));
  expect(button('创建会话')).toBeDisabled();
  endpoints = [
    {
      ...device,
      workspaces: [
        { ...agWorkspace, antigravityProject: 'ambiguous' },
        {
          ...agWorkspace,
          workspaceId: 'other',
          label: '其他项目',
          antigravityProject: 'unavailable',
        },
        { ...agWorkspace, workspaceId: 'old', label: '旧版项目', antigravityProject: undefined },
      ],
    },
  ];
  fireEvent(window, new Event('online'));
  expect(await screen.findByText(/同一目录对应多个 Antigravity 项目/)).toBeVisible();
  expect(screen.getByText(/无法确认可用的本机普通项目/)).toBeVisible();
  expect(screen.getByText(/设备尚未提供新建权限/)).toBeVisible();
  expect(screen.getByText(/antigravity-manifest --allow-create/)).toBeVisible();
  expect(screen.queryByLabelText('设备与工作区')).toBeNull();
  expect(screen.queryByRole('button', { name: '创建会话' })).toBeNull();
  expect(requests).toEqual([]);
});

it('shows agy instructions for a Linux device without an available project', async () => {
  endpoints = [
    {
      ...device,
      connectorUpdate: {
        channel: 'linux-x64',
        version: '2.0.7',
        phase: 'current',
        reportedAt: '2026-12-30T00:00:00Z',
      },
      workspaces: [{ ...agWorkspace, antigravityProject: 'unavailable' }],
    },
  ];
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '新建' }));
  expect(await screen.findByText(/Linux.*agy/)).toHaveTextContent(/非交互/);
  expect(screen.queryByText(/antigravity-manifest/)).toBeNull();
  expect(screen.queryByRole('button', { name: '创建会话' })).toBeNull();
});

it('checks only the original command when Antigravity creation is unconfirmed', async () => {
  antigravityCatalog();
  const respond = execute;
  execute = (req) => {
    const result = respond(req);
    if (req.action.kind === 'create') throw new Error('lost response');
    return result;
  };
  const lookups: string[] = [];
  intercept((path) => {
    if (!path.startsWith('/commands/')) return;
    lookups.push(path);
    const commandId = requests[0].commandId;
    return ok(
      lookups.length === 1
        ? { commandId, state: 'unknown' }
        : { commandId, state: 'applied', sessionId: linkId },
    );
  });
  await startAntigravityCreation();
  await screen.findByText(/避免重复新建/, {}, { timeout: 2500 });
  expect(button('创建会话')).toBeDisabled();
  expect(screen.queryByLabelText('消息')).toBeNull();
  expect(requests.map((r) => r.action)).toEqual([agCreate]);
  fireEvent.click(button('查询回执'));
  await screen.findByText(/可附普通文件/);
  expect(lookups).toEqual(Array(2).fill('/commands/' + requests[0].commandId));
  expect(requests.map((r) => r.action)).toEqual([agCreate, { kind: 'open' }]);
});

it('does not follow a late Antigravity receipt after leaving the creation dialog', async () => {
  offlineFixture('catalog', false);
  const recent = session;
  const gate = deferred<void>();
  const created = { ...recent, id: linkId, title: '迟到的新会话' };
  let visible = false;
  intercept((path) =>
    path === '/sessions?recovery=1' && visible ? ok([created, recent]) : undefined,
  );
  execute = async ({ commandId, action }) => {
    if (action.kind === 'create') {
      await gate.promise;
      visible = true;
      return ok({ commandId, state: 'applied', sessionId: linkId });
    }
    offlineFixture('history', false);
    return ok({ commandId, state: 'applied', sessionId: recent.id });
  };
  await startAntigravityCreation();
  fireEvent.click(button('关闭对话框'));
  fireEvent.click(button(/原会话/));
  await screen.findByText('进度');
  await act(async () => gate.resolve());
  await screen.findByRole('button', { name: /迟到的新会话/ });
  expect(screen.getByRole('heading', { name: '原会话' })).toBeVisible();
  expect(requests.map((r) => r.action)).toEqual([agCreate, { kind: 'open' }]);
  expect(requests[1]).toMatchObject({ sessionId: recent.id });
});

it('never opens a returned Antigravity ID in another workspace, even with the same label', async () => {
  offlineFixture('catalog', false);
  execute = ({ commandId }) => {
    endpoints = [
      { ...device, workspaces: [agWorkspace, { ...agWorkspace, workspaceId: 'other' }] },
    ];
    session = { ...session, id: linkId, workspaceId: 'other', title: '不同目录' };
    return ok({ commandId, state: 'applied', sessionId: linkId });
  };
  await startAntigravityCreation();
  await screen.findByText('不同目录');
  expect(screen.getByRole('dialog')).toBeVisible();
  expect(requests.map((r) => r.action)).toEqual([agCreate]);
});

it('cancels first-message upload when Antigravity receives native input first', async () => {
  antigravityCatalog();
  await startAntigravityCreation();
  await screen.findByText(/可附普通文件/);
  const file = { ...picture, kind: 'file', name: '等候.txt', mime: 'application/octet-stream' };
  const gate = deferred<void>();
  let uploading: AbortSignal | undefined;
  intercept((path, init) => {
    if (path !== '/sessions/' + linkId + '/attachments') return;
    uploading = init.signal!;
    return gate.promise.then(() => ok(file));
  });
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '先等一等' } });
  fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], file.name)] } });
  fireEvent.click(button('发送'));
  await waitFor(() => expect(uploading?.aborted).toBe(false));
  session = {
    ...session,
    phase: 'unknown',
    capabilities: { ...session.capabilities, send: false },
  };
  messages = [
    {
      ...msg,
      messageId: 'ag:root:0:user',
      turnId: null,
      role: 'user',
      text: '电脑已先发',
      status: 'completed',
    },
  ];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('电脑已先发');
  await waitFor(() => expect(uploading?.aborted).toBe(true));
  await act(async () => gate.resolve());
  expect(screen.getByLabelText('消息')).toHaveValue('先等一等');
  expect(screen.getByText(file.name)).toBeVisible();
  expect(requests.map((r) => r.action.kind)).toEqual(['create', 'open']);
});

it('retains an uploaded first Antigravity file and text when the send receipt is lost', async () => {
  antigravityCatalog();
  await startAntigravityCreation();
  await screen.findByText(/可附普通文件/);
  const file = { ...picture, kind: 'file', name: '待确认.txt', mime: 'application/octet-stream' };
  const upload = jest.fn(() => ok(file));
  const lookups: string[] = [];
  intercept((path) => {
    if (path === '/sessions/' + linkId + '/attachments') return upload();
    if (!path.startsWith('/commands/')) return;
    lookups.push(path);
    const commandId = requests[2].commandId;
    return ok(
      lookups.length === 1
        ? { commandId, state: 'unknown' }
        : { commandId, state: 'accepted', delivery: 'native' },
    );
  });
  execute = () => {
    throw new Error('lost response');
  };
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '查原回执' } });
  fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], file.name)] } });
  fireEvent.click(button('发送'));
  await screen.findByText(/结果待确认/, {}, { timeout: 2500 });
  expect(input).toHaveValue('查原回执');
  expect(screen.getByText(file.name)).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  fireEvent.click(button('查询回执'));
  await screen.findByText(/原生客户端已受理/);
  expect(lookups).toEqual(Array(2).fill('/commands/' + requests[2].commandId));
  expect(upload).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(file.name)).toBeNull();
  expect(requests.map((r) => r.action.kind)).toEqual(['create', 'open', 'send']);
});

it('negotiates Antigravity creation and input on the intended routes without changing pairing', async () => {
  const api = remoteApi(mockAuth);
  const { signal } = new AbortController();
  await api.directory(signal);
  await api.snapshot(session.id, signal, 'a+b');
  await api.command(
    device.id,
    {
      commandId: linkId,
      sessionId: session.id,
      expectedRuntimeId: session.runtimeId,
      action: { kind: 'open' },
    },
    signal,
  );
  await api.previewAuthorization({ linkId }, signal);
  const input = 'X-Chamber-Antigravity-Input';
  for (const [url, init] of mockFetch.mock.calls) {
    const headers = new Headers(init.headers);
    expect(headers.get('X-Chamber-Antigravity')).toBe('1');
    const creation = url.endsWith(commandRoute) || url.endsWith('/endpoints');
    expect(headers.get('X-Chamber-Antigravity-Creation')).toBe(creation ? '1' : null);
    const forInput = creation || url.includes('/sessions?') || url.includes('/snapshot?');
    expect(headers.get(input)).toBe(forInput ? '1' : null);
  }
});

async function startDraft(
  options: { readOnly?: boolean; unknown?: boolean; changed?: boolean; busy?: boolean } = {},
) {
  offlineFixture('catalog');
  const gate = deferred<void>();
  execute = async (req) => {
    const receipt = { commandId: req.commandId, state: 'applied', sessionId: session.id };
    if (req.action.kind !== 'open') return ok(receipt);
    if (!req.action.resume) {
      offlineFixture('history', !options.readOnly);
      return ok(receipt);
    }
    await gate.promise;
    session = options.busy ? original : { ...original, phase: 'idle', turnId: null };
    if (!options.unknown) setAccess({ sandbox: 'workspaceWrite', approval: 'on-request' });
    return ok({ ...receipt, resumedRuntimeId: options.changed ? 'different' : session.runtimeId });
  };
  const view = await open();
  await screen.findByText(options.readOnly ? /仅供查看/ : /发送时会在电脑/);
  expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }]);
  if (!options.readOnly) {
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '接着做' } });
    fireEvent.click(button('恢复并发送'));
    expect(requests[1]).toMatchObject({
      expectedRuntimeId: 'archive',
      action: { kind: 'open', resume: true },
    });
    expect(JSON.stringify(requests)).not.toContain('接着做');
    expect(await screen.findByText(/正在电脑后台恢复/)).toBeVisible();
  }
  return { gate, view };
}

it.each([
  ['current', false, '上线后自动更新', false],
  ['waitingForIdle', true, '空闲后自动更新', false],
  ['retrying', true, '将自动重试', false],
  ['verifying', true, '正在验证连接', false],
  ['failed', true, '更新失败，请在设备上检查 Connector', true],
  ['rolledBack', true, '已回退，请检查新版 Connector', true],
] as const)(
  'presents Connector %s without turning pending work into a failure',
  async (phase, online, label, attention) => {
    endpoints = [
      {
        ...device,
        online,
        connectorUpdate: {
          version: '2.9.0',
          latest: '2.10.0',
          phase,
          channel: 'macos-arm64',
          reportedAt: '2026-12-25T12:00:00Z',
        },
      },
    ];
    render(<RemotePage />);
    const manage = await screen.findByRole('button', {
      name: attention ? '设备 · 1，1 台更新需处理' : '设备 · 1',
    });
    fireEvent.click(manage);
    expect(await screen.findByText(label)).toBeVisible();
    expect(screen.getByText(/Connector v2\.9\.0/)).toBeVisible();
  },
);

it('opens and pages local history without launcher support and never offers sending', async () => {
  await startDraft({ readOnly: true });
  expect(screen.queryByLabelText('消息')).toBeNull();
  expect(screen.queryByText('继续原会话')).toBeNull();
  fireEvent.click(button('更早的消息'));
  await screen.findByText('早期记录');
  await waitFor(() => expect(button('更早的消息')).toBeEnabled());
  fireEvent.click(button('更早的消息'));
  expect(await screen.findByText('电脑上的记录')).toBeVisible();
  expect(requests[1].action).toEqual({ kind: 'open', historyPage: linkId });
});

it('sends an offline draft once and only after the exact live session is read back', async () => {
  const { gate } = await startDraft();
  gate.resolve();
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]).toMatchObject({
    sessionId: original.id,
    expectedRuntimeId: original.runtimeId,
    action: { kind: 'send', mode: 'auto', text: '接着做', expectedTurnId: null },
  });
  await waitFor(() => expect(screen.getByLabelText('消息')).toHaveValue(''));
  expect(requests).toHaveLength(3);
  for (const [url, init] of mockFetch.mock.calls) {
    if (
      url.endsWith(commandRoute) ||
      url.endsWith('/sessions?recovery=1') ||
      url.endsWith('/snapshot?recovery=1')
    )
      expect(new Headers(init.headers).get('X-Chamber-Offline')).toBe('1');
  }
});

it('rechecks unknown permissions on the new live runtime before sending', async () => {
  const { gate } = await startDraft({ unknown: true });
  gate.resolve();
  const confirm = await screen.findByRole('button', { name: '确认发送' });
  expect(requests).toHaveLength(2);
  fireEvent.click(confirm);
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2].action).toMatchObject({ kind: 'send', confirmUnknownAccess: true });
});

it.each(['edited', 'hidden', 'busy', 'changed', 'unmounted'])(
  'keeps a restored draft unsent when %s',
  async (change) => {
    const { gate, view } = await startDraft({
      changed: change === 'changed',
      busy: change === 'busy',
    });
    if (change === 'edited') {
      for (const value of ['新内容', '接着做'])
        fireEvent.change(screen.getByLabelText('消息'), { target: { value } });
    }
    if (change === 'hidden') fireEvent(document, new Event('visibilitychange'));
    if (change === 'unmounted') view.unmount();
    await act(async () => {
      gate.resolve();
    });
    if (change !== 'unmounted') {
      await screen.findByRole('button', { name: change === 'busy' ? '本轮插话' : '发送' });
      expect(screen.getByLabelText('消息')).toHaveValue('接着做');
    }
    expect(requests).toHaveLength(2);
  },
);

it('reads Claude history and pages without starting a process, then explicitly resumes once', async () => {
  setClaudeFixture('catalog');
  execute = (req) => {
    if (req.action.kind === 'open' && req.action.resume) setClaudeFixture('live');
    else setClaudeFixture('history');
    return ok({ commandId: req.commandId, state: 'applied', sessionId: session.id });
  };
  await open();
  expect(await screen.findByText(/当前为只读历史/)).toBeVisible();
  expect(screen.queryByLabelText('消息')).toBeNull();
  expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }]);
  fireEvent.click(button('更早的消息'));
  expect(await screen.findByText('早期记录')).toBeVisible();
  await waitFor(() => expect(button('更早的消息')).toBeEnabled());
  fireEvent.click(button('更早的消息'));
  expect(await screen.findByText('电脑上的记录')).toBeVisible();
  expect(requests[1].action).toEqual({ kind: 'open', historyPage: linkId });
  fireEvent.click(button('继续原会话'));
  expect(await screen.findByText(/外部消息 · Claude Code 决定插话时机/)).toBeVisible();
  expect(requests[2].action).toEqual({ kind: 'open', resume: true });
  expect(requests).toHaveLength(3);
});

it('permits explicit Claude resume after native acceptance and a terminal exit without resending', async () => {
  setClaudeFixture('live');
  await open();
  execute = (req) => {
    if (req.action.kind === 'send') {
      setClaudeFixture('history');
      return ok({ commandId: req.commandId, state: 'accepted', delivery: 'native' });
    }
    setClaudeFixture('live');
    return ok({ commandId: req.commandId, state: 'applied', sessionId: session.id });
  };
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '继续' } });
  fireEvent.click(button('原生发送'));
  fireEvent.click(await screen.findByRole('button', { name: '继续原会话' }));
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'send', 'open']);
  expect(requests[2].action).toEqual({ kind: 'open', resume: true });
});

it('keeps Claude waiting read-only and offers no implicit recovery', async () => {
  setClaudeFixture('waiting');
  await open();
  expect(await screen.findByText(/等待电脑上的 Claude Code/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '继续原会话' })).toBeNull();
  expect(screen.queryByLabelText('消息')).toBeNull();
  expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }]);
});

it('offers Claude native defaults and only its advertised creation modes', async () => {
  setClaudeFixture('history');
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '在 主机 的 Claude Code 新建会话' }));
  const modes = screen.getByLabelText('初始权限') as HTMLSelectElement;
  expect(modes).toHaveValue('native');
  expect(Array.from(modes.options, (o) => o.value)).toEqual([
    'native',
    'manual',
    'plan',
    'acceptEdits',
  ]);
  fireEvent.change(modes, { target: { value: 'acceptEdits' } });
  expect(screen.getByText(/Claude Code 可直接编辑文件/)).toBeVisible();
  fireEvent.click(button('创建会话'));
  await waitFor(() =>
    expect(requests[0].action).toMatchObject({ kind: 'create', access: 'acceptEdits' }),
  );
});

it('only offers verifiable one-time Claude approval decisions for this turn', async () => {
  setClaudeFixture('live');
  session = {
    ...session,
    phase: 'approval',
    approvals: [
      {
        turnId: 't1',
        requestId: 'tool',
        title: '执行请求',
        detail: '查看文件',
        decisions: ['accept', 'decline'],
      },
    ],
  };
  await open();
  await waitFor(() => expect(button('批准一次')).toBeEnabled());
  expect(screen.queryByText('拒绝并停止本轮')).toBeNull();
  fireEvent.click(button('批准一次'));
  await waitFor(() =>
    expect(requests[1].action).toEqual({
      kind: 'approve',
      requestId: 'tool',
      expectedTurnId: 't1',
      decision: 'accept',
    }),
  );
  expect(button('批准一次')).toBeDisabled();
});

it('opens only by intent and merges paged messages. A turn conflict preserves the draft without fallback', async () => {
  setAccess({ sandbox: 'dangerFullAccess', approval: 'never' });
  await open();
  expect(requests).toEqual([
    {
      commandId: expect.any(String),
      action: { kind: 'open' },
      sessionId: session.id,
      expectedRuntimeId: 'instance',
    },
  ]);
  expect(screen.getByText('原生权限 · 完全访问 · 从不审批')).toBeInTheDocument();
  fireEvent.click(button('更早的消息'));
  expect(await screen.findByText('早期记录')).toBeInTheDocument();
  expect(screen.getAllByText('进度')).toHaveLength(1);
  execute = () => ({ ok: false, status: 409, json: async () => ({ code: 409 }) });
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '追加验证' } });
  fireEvent.click(button('本轮插话'));
  expect(await screen.findByText(/设备或会话状态已变更/)).toBeInTheDocument();
  expect(requests[1].action).toEqual({
    kind: 'send',
    mode: 'steer',
    expectedTurnId: 't1',
    text: '追加验证',
  });
  expect(screen.getByLabelText('消息')).toHaveValue('追加验证');
  expect(requests).toHaveLength(2);
});

it('uses cloud pages first, then an explicit device page without replaying a send or losing the draft', async () => {
  session = { ...original, capabilities: { ...original.capabilities, historyPage: linkId } };
  await open();
  const editor = await screen.findByLabelText('消息');
  fireEvent.change(editor, { target: { value: '留在这里' } });
  fireEvent.click(button('更早的消息'));
  expect(await screen.findByText('早期记录')).toBeVisible();
  expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }]);
  execute = (req) => {
    session = original;
    return ok({ commandId: req.commandId, state: 'applied', sessionId: original.id });
  };
  await waitFor(() => expect(button('更早的消息')).toBeEnabled());
  fireEvent.click(button('更早的消息'));
  expect(await screen.findByText('电脑上的记录')).toBeVisible();
  expect(requests.map((r) => r.action)).toEqual([
    { kind: 'open' },
    { kind: 'open', historyPage: linkId },
  ]);
  expect(screen.getByLabelText('消息')).toHaveValue('留在这里');
  expect(screen.getAllByText('进度')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '更早的消息' })).toBeNull();
});

it('locks controls after open is rejected, even when the old snapshot advertised them', async () => {
  execute = () =>
    ok({ commandId: requests[0].commandId, state: 'rejected', reason: '无法加入实例' });
  await open();
  expect(await screen.findByText('无法加入实例')).toBeInTheDocument();
  expect(screen.queryByText('本轮插话')).toBeNull();
  expect(screen.queryByText('停止本轮')).toBeNull();
  expect(button('连接原会话')).toBeEnabled();
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '保留草稿' } });
  fireEvent.keyDown(screen.getByLabelText('消息'), { key: 'Enter', ctrlKey: true });
  expect(requests).toHaveLength(1);
});

it('reconnects an unconfirmed open only by explicit intent, preserving the draft and using the live runtime', async () => {
  const retry = deferred<unknown>();
  const reads: string[] = [];
  intercept((path) => {
    if (!path.startsWith('/commands/')) return;
    const commandId = path.split('/').pop()!;
    reads.push(commandId);
    return ok({ commandId, state: 'unknown' });
  });
  execute = ({ commandId }) =>
    requests.length === 1 ? ok({ commandId, state: 'unknown' }) : retry.promise;
  await open();
  await screen.findByText(/原会话连接未确认/, {}, { timeout: 2500 });
  expect(screen.getByText(/设备在线/)).toBeVisible();
  expect(screen.queryByText(/最近同步|已核对，关闭提示|停止本轮|本轮插话/)).toBeNull();
  const input = await screen.findByLabelText('消息');
  fireEvent.change(input, { target: { value: '保留我的草稿' } });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  fireEvent.click(button('查询回执'));
  await screen.findByRole('button', { name: '连接原会话' });
  expect(reads).toEqual([requests[0].commandId, requests[0].commandId]);
  fireEvent.click(button('返回会话列表'));
  fireEvent.click(button(/原会话/));
  await screen.findByText('进度');
  expect(requests).toHaveLength(1);

  endpoints = [{ ...device, online: false }];
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/设备离线/);
  expect(screen.queryByText('连接原会话')).toBeNull();
  endpoints = [device];
  session = { ...session, runtimeId: 'new-instance' };
  fireEvent.click(button('刷新会话'));
  const connect = await screen.findByRole('button', { name: '连接原会话' });
  fireEvent.click(connect);
  fireEvent.click(connect);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual({
    commandId: expect.any(String),
    sessionId: original.id,
    expectedRuntimeId: 'new-instance',
    action: { kind: 'open' },
  });
  expect(requests[1].commandId).not.toBe(requests[0].commandId);
  expect(screen.queryByText(/停止本轮|本轮插话/)).toBeNull();
  expect(screen.getByText(/正在连接原会话/)).toBeVisible();
  await act(async () => retry.resolve(ok({ commandId: requests[1].commandId, state: 'applied' })));
  expect(await screen.findByRole('button', { name: '本轮插话' })).toBeEnabled();
  expect(screen.getByLabelText('消息')).toHaveValue('保留我的草稿');
  expect(requests).toHaveLength(2);
});

it.each(['snapshot', 'directory'])(
  'waits for a fresh %s after a successful open before enabling controls',
  async (resource) => {
    const opened = deferred<unknown>();
    const fresh = deferred<unknown>();
    execute = () => opened.promise;
    await open();
    expect(screen.getByText(/正在连接原会话/)).toBeVisible();
    expect(screen.queryByText(/连接原会话$|本轮插话|停止本轮/)).toBeNull();
    intercept((path) =>
      (
        resource === 'snapshot'
          ? path.endsWith('/snapshot?recovery=1')
          : path === '/sessions?recovery=1'
      )
        ? fresh.promise
        : undefined,
    );
    await act(async () =>
      opened.resolve(ok({ commandId: requests[0].commandId, state: 'applied' })),
    );
    expect(screen.getByText(/正在同步会话状态/)).toBeVisible();
    expect(screen.queryByText(/连接原会话|本轮插话|停止本轮/)).toBeNull();
    await act(async () =>
      fresh.resolve(
        ok(resource === 'snapshot' ? { session, messages, nextCursor: null } : [session]),
      ),
    );
    expect(await screen.findByRole('button', { name: '停止本轮' })).toBeEnabled();
    expect(requests).toHaveLength(1);
  },
);

it.each([
  ['history_unavailable', /暂时无法读取原会话历史/],
  ['history_too_large', /原会话历史过大/],
] as const)(
  'explains %s without mislabelling the catalogue timestamp or dispatching on reselect',
  async (reason, label) => {
    session = {
      ...original,
      turnId: null,
      phase: 'idle',
      capabilities: {
        ...original.capabilities,
        send: false,
        busySend: 'none',
        stop: false,
        approve: false,
      },
    };
    messages = [];
    execute = ({ commandId }) => ok({ commandId, state: 'rejected', reason });
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: /原会话/ }));
    await screen.findByText(label);
    expect(screen.getByText('暂无已同步消息')).toBeVisible();
    expect(screen.queryByText(/最近同步|暂时仅可查看/)).toBeNull();
    fireEvent.click(button(/会话设置/));
    expect(screen.getByText(/仅供查看 · 会话更新/)).toBeVisible();
    fireEvent.click(button('关闭对话框'));
    fireEvent.click(button('返回会话列表'));
    fireEvent.click(button(/原会话/));
    await screen.findByRole('button', { name: '连接原会话' });
    expect(requests).toHaveLength(1);
    session = original;
    messages = [msg];
    execute = ({ commandId }) => ok({ commandId, state: 'applied' });
    fireEvent.click(button('连接原会话'));
    expect(await screen.findByText('进度')).toBeVisible();
    expect(requests.map((request) => request.action)).toEqual([{ kind: 'open' }, { kind: 'open' }]);
  },
);

it('offers an explicit open on a catalogue-only session after reconnect and respects resume capability', async () => {
  endpoints = [{ ...device, online: false }];
  session = {
    ...original,
    turnId: null,
    phase: 'idle',
    capabilities: { send: false, busySend: 'none', resume: false, stop: false, approve: false },
  };
  await open();
  endpoints = [device];
  fireEvent.click(button('刷新会话'));
  await screen.findByRole('button', { name: '连接原会话' });
  expect(screen.queryByText('发送')).toBeNull();
  session = { ...session, phase: 'unloaded' };
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/不支持恢复此会话/);
  expect(screen.queryByText('连接原会话')).toBeNull();
  session = { ...session, capabilities: { ...session.capabilities, resume: true } };
  fireEvent.click(button('刷新会话'));
  fireEvent.click(await screen.findByRole('button', { name: '连接原会话' }));
  await screen.findByText(/会话尚未就绪/);
  expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }]);
});

it('preserves an unknown send when a replacement device connection advertises only the catalogue', async () => {
  setAccess({ sandbox: 'readOnly', approval: 'on-request' });
  await open();
  execute = ({ commandId }) => ok({ commandId, state: 'unknown' });
  intercept((path) =>
    path.startsWith('/commands/')
      ? ok({ commandId: requests[1].commandId, state: 'unknown' })
      : undefined,
  );
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '不要重发' } });
  fireEvent.click(button('本轮插话'));
  await screen.findByText(/结果待确认/, {}, { timeout: 2500 });
  session = { ...session, phase: 'unloaded', turnId: null, runtimeId: 'another' };
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/会话尚未就绪/);
  fireEvent.click(button('返回会话列表'));
  fireEvent.click(button(/原会话/));
  await screen.findByText(/会话尚未就绪/);
  expect(screen.queryByText('连接原会话')).toBeNull();
  expect(button('查询回执')).toBeEnabled();
  expect(screen.getByLabelText('消息')).toHaveValue('不要重发');
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'send']);
});

it('renews a private stream once, revokes the matching device and treats data only as hints', async () => {
  mockAuth.refreshAccessToken.mockResolvedValueOnce('rotated');
  const chunks = [
    new TextEncoder().encode(
      'data: {"type":"refresh","text":"ignore"}\n\ndata: {"type":"revoked","endpointId":"' +
        device.id +
        '"}\n\n',
    ),
  ];
  mockFetch
    .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ code: 401 }) })
    .mockResolvedValueOnce({
      ok: true,
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader: () => ({
          read: async () => (chunks.length ? { value: chunks.shift() } : { done: true }),
          cancel: async () => {},
        }),
      },
    });
  const revoked = jest.fn();
  const refresh = jest.fn();
  await remoteApi(mockAuth).events(new AbortController().signal, refresh, revoked);
  expect(mockAuth.refreshAccessToken).toHaveBeenCalledTimes(1);
  expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe('Bearer rotated');
  expect(refresh.mock.calls).toEqual([[], []]);
  expect(revoked).toHaveBeenCalledWith(device.id);
});

it('checks past the 30-second server deadline and never replays an unresolved action', async () => {
  await open();
  jest.useFakeTimers();
  try {
    const start = Date.now();
    const checks: number[] = [];
    const pending = () => ok({ commandId: requests[1].commandId, state: 'pending' });
    execute = pending;
    const handler = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.includes('/remote/commands/')) {
        checks.push(Date.now() - start);
        if (Date.now() - start >= 30000)
          return ok({ commandId: requests[1].commandId, state: 'unknown' });
        return pending();
      }
      return handler(url, init);
    });
    fireEvent.click(button('停止本轮'));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(35000);
    });
    expect(checks.at(-1)).toBeGreaterThanOrEqual(30000);
    expect(button('查询回执')).toBeEnabled();
    expect(button('停止本轮')).toBeDisabled();
    expect(requests).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});

it('looks up the original ID after transport failure and never repeats an effect', async () => {
  setAccess({ sandbox: 'readOnly', approval: 'on-request' });
  await open();
  expect(screen.getByText('原生权限 · 只读 · 按需审批')).toBeInTheDocument();
  execute = () => {
    throw new Error('lost');
  };
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '继续' } });
  fireEvent.click(button('本轮插话'));
  expect(await screen.findByText('已插入指定轮次。', {}, { timeout: 2500 })).toBeInTheDocument();
  expect(mockFetch).toHaveBeenCalledWith(
    API_ROOT + '/remote/commands/' + requests[1].commandId,
    expect.objectContaining({ method: 'GET' }),
  );
  expect(requests).toHaveLength(2);
  expect(screen.getByLabelText('消息')).toHaveValue('');
});

it('confirms only the current steer on a legacy device, retaining drafts on cancellation', async () => {
  await open();
  expect(screen.getByText('原生权限 · 沙箱未知 · 审批策略未知')).toBeInTheDocument();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '追加' } });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(screen.getByRole('dialog')).toHaveTextContent('追加');
  fireEvent.click(button('取消'));
  expect(input).toHaveValue('追加');
  expect(requests).toHaveLength(1);
  fireEvent.click(button('本轮插话'));
  fireEvent.click(button('确认插话'));
  await waitFor(() => expect(input).toHaveValue(''));
  expect(requests[1]).toMatchObject({
    sessionId: session.id,
    expectedRuntimeId: session.runtimeId,
    action: {
      kind: 'send',
      mode: 'steer',
      expectedTurnId: 't1',
      text: '追加',
      confirmUnknownAccess: true,
    },
  });
  fireEvent.change(input, { target: { value: '第二次' } });
  fireEvent.click(button('本轮插话'));
  expect(button('确认插话')).toBeEnabled();
  expect(requests).toHaveLength(2);
});

it.each([
  {
    mode: 'manual',
    route: 'native',
    buttonName: '原生发送',
    result: 'accepted',
    receipt: '原生客户端已受理，实际发送轮次待确认。',
  },
  {
    mode: 'auto',
    route: 'queue',
    buttonName: '下一轮排队',
    result: 'queued',
    receipt: '已加入原生队列，等待下一轮。',
  },
] as const)(
  'sends once with Kimi $mode and reports only $result',
  async ({ mode, route, buttonName, result, receipt }) => {
    setKimiFixture(mode, route);
    await open();
    const label = mode === 'manual' ? '手动审批（manual）' : '自动审批（auto）';
    expect(await screen.findByText('原生权限 · Kimi · ' + label)).toBeVisible();
    expect(screen.queryByText(/沙箱未知/)).toBeNull();
    expect(screen.queryByRole('button', { name: '本轮插话' })).toBeNull();
    execute = ({ commandId }) => ok({ commandId, state: result, delivery: route });
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '继续' } });
    fireEvent.click(button(buttonName));
    expect(await screen.findByText(receipt)).toBeVisible();
    expect(screen.queryByText(/已插入指定轮次/)).toBeNull();
    expect(requests).toHaveLength(2);
    expect(requests[0].action).toEqual({ kind: 'open' });
    expect(requests[1]).toEqual({
      sessionId: session.id,
      expectedRuntimeId: 'kap-host',
      commandId: expect.any(String),
      action: { kind: 'send', mode: 'auto', expectedTurnId: 't1', text: '继续' },
    });
  },
);

it('keeps the draft locked if Kimi changes access before the directory catches up', async () => {
  setKimiFixture('manual', 'native');
  await open();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '等待核对' } });
  const stale = session;
  const fetch = mockFetch.getMockImplementation()!;
  mockFetch.mockImplementation((url: string, init: RequestInit) =>
    url.endsWith('/sessions?recovery=1') ? ok([stale]) : fetch(url, init),
  );
  setAccess({ sandbox: 'unknown', approval: 'unknown', nativeMode: 'yolo' });
  fireEvent.click(button('刷新会话'));
  await screen.findByText('上次同步权限 · Kimi · 全自动（yolo） · 操作可能跳过审批');
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(requests).toHaveLength(1);
  expect(input).toHaveValue('等待核对');
  mockFetch.mockImplementation(fetch);
  fireEvent.click(button('刷新会话'));
  expect(
    await screen.findByText('原生权限 · Kimi · 全自动（yolo） · 操作可能跳过审批'),
  ).toBeVisible();
  expect(button('原生发送')).toBeEnabled();
});

it('confirms an idle send when only approval is unknown', async () => {
  session = { ...session, turnId: null, phase: 'idle' };
  setAccess({ sandbox: 'workspaceWrite', approval: 'unknown' });
  await open();
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '测试' } });
  fireEvent.click(button('发送'));
  expect(requests).toHaveLength(1);
  expect(screen.getByRole('dialog')).toHaveTextContent('工作区可写 · 审批策略未知');
  fireEvent.click(button('确认发送'));
  await waitFor(() => expect(screen.getByLabelText('消息')).toHaveValue(''));
  expect(requests[1].action).toEqual({
    kind: 'send',
    mode: 'auto',
    expectedTurnId: null,
    text: '测试',
    confirmUnknownAccess: true,
  });
});

it.each(['draft', 'runtime', 'turn', 'permissions', 'offline'])(
  'discards confirmation when %s changes',
  async (change) => {
    await open();
    const input = screen.getByLabelText('消息');
    fireEvent.change(input, { target: { value: '第一条' } });
    fireEvent.click(button('本轮插话'));
    const confirm = button('确认插话');
    if (change === 'draft') fireEvent.change(input, { target: { value: '修改' } });
    if (change === 'runtime') session = { ...session, runtimeId: 'other' };
    if (change === 'turn') session = { ...session, turnId: 't2' };
    if (change === 'permissions') setAccess({ sandbox: 'unknown', approval: 'never' });
    if (change === 'offline') endpoints = [{ ...device, online: false }];
    fireEvent.click(button('刷新会话'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(confirm);
    expect(requests).toHaveLength(1);
    expect(input).toHaveValue(change === 'draft' ? '修改' : '第一条');
  },
);

it('only reports a stopped turn with native evidence, even with zero messages', async () => {
  await open();
  execute = ({ commandId }) => {
    session = { ...session, phase: 'idle', turnId: null };
    messages = [];
    turnOutcomes = [{ turnId: 't0', status: 'interrupted' }];
    return ok({ commandId, state: 'accepted' });
  };
  fireEvent.click(button('停止本轮'));
  await screen.findByText('暂无已同步消息');
  expect(screen.getByText('设备已受理，执行结果待确认。')).toBeInTheDocument();
  expect(screen.queryByText('该轮次已中断。')).toBeNull();
  turnOutcomes = [{ turnId: 't1', status: 'interrupted' }];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('该轮次已中断。');
  expect(screen.getByText('轮次已中断')).toBeVisible();
  expect(screen.getByText(/轮次 ID · t1/)).toBeVisible();
  session = { ...session, runtimeId: 'restarted' };
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(screen.queryByText('该轮次已中断。')).toBeNull());
  expect(requests).toHaveLength(2);
});

it('keeps the interruption in history but retires its notice when the computer continues', async () => {
  await open();
  execute = ({ commandId }) => {
    session = { ...session, phase: 'idle', turnId: null };
    turnOutcomes = [{ turnId: 't1', status: 'interrupted' }];
    return ok({ commandId, state: 'accepted', turnId: 't1' });
  };
  fireEvent.click(button('停止本轮'));
  await screen.findByText('该轮次已中断。');
  session = { ...original, turnId: 't2' };
  messages = [msg, { ...msg, messageId: 'm2', turnId: 't2', text: '电脑续聊' }];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('电脑续聊');
  expect(screen.queryByText('该轮次已中断。')).toBeNull();
  expect(screen.queryByText('关闭提示')).toBeNull();
  expect(screen.getByText('轮次已中断')).toBeVisible();
  session = { ...session, phase: 'idle', turnId: null };
  turnOutcomes = [
    { turnId: 't1', status: 'interrupted' },
    { turnId: 't2', status: 'completed' },
  ];
  fireEvent.click(button('刷新会话'));
  await screen.findByRole('button', { name: '发送' });
  expect(screen.queryByText('该轮次已中断。')).toBeNull();
  expect(screen.getByText('轮次已中断')).toBeVisible();
  expect(requests).toHaveLength(2);
});

it('distinguishes a native writer refusal from an unconfirmed send', () => {
  const request = {
    commandId: 'c',
    sessionId: original.id,
    expectedRuntimeId: original.runtimeId,
    action: { kind: 'send', text: 'hello', mode: 'auto', expectedTurnId: null },
  } as const;
  expect(
    receiptLabel({
      endpointId: device.id,
      request,
      result: { commandId: 'c', state: 'rejected', reason: 'occupied' },
    }),
  ).toContain('消息未发送');
  expect(
    receiptLabel({
      endpointId: device.id,
      request,
      result: { commandId: 'c', state: 'unknown' },
    }),
  ).toContain('结果待确认');
});

it('keeps an unknown stop receipt open for reconciliation across native turns', () => {
  expect(
    receiptLabel(
      {
        endpointId: device.id,
        request: {
          commandId: 'c',
          sessionId: original.id,
          expectedRuntimeId: original.runtimeId,
          action: { kind: 'stop', expectedTurnId: 't1' },
        },
        result: { commandId: 'c', state: 'unknown' },
      },
      {
        session: { ...original, turnId: 't2' },
        messages: [],
        nextCursor: null,
        turnOutcomes: [{ turnId: 't1', status: 'interrupted' }],
      },
    ),
  ).toContain('结果待确认');
});

it('keeps turn markers across pagination and overlapping refreshes, resetting at a new instance', async () => {
  session = { ...session, phase: 'idle', turnId: null };
  turnOutcomes = [{ turnId: 't1', status: 'failed' }];
  olderOutcomes = [{ turnId: 't0', status: 'interrupted' }, ...turnOutcomes];
  await open();
  fireEvent.click(button('更早的消息'));
  await screen.findByText('早期记录');
  messages = [{ ...msg, text: '已刷新' }];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('已刷新');
  expect(screen.queryByText('生成中')).toBeNull();
  expect(screen.getAllByText('轮次失败')).toHaveLength(1);
  expect(screen.getAllByText('轮次已中断')).toHaveLength(1);
  session = { ...session, runtimeId: 'new' };
  messages = [{ ...msg, text: '新实例' }];
  turnOutcomes = undefined;
  fireEvent.click(button('刷新会话'));
  await screen.findByText('新实例');
  expect(screen.getByText('生成中')).toBeInTheDocument();
  expect(screen.queryByText('轮次失败')).toBeNull();
  expect(screen.queryByText('轮次已中断')).toBeNull();
});

it('keeps the draft when a known access policy becomes unknown on the device', async () => {
  setAccess({ sandbox: 'readOnly', approval: 'never' });
  await open();
  expect(screen.getByText('原生权限 · 只读 · 从不审批')).toBeInTheDocument();
  execute = ({ commandId }) => {
    setAccess(undefined);
    return ok({ commandId, state: 'rejected', reason: 'access_confirmation_required' });
  };
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '保留草稿' } });
  fireEvent.click(button('本轮插话'));
  await screen.findByText(/原生权限已变化/);
  await screen.findByText(/审批策略未知/);
  expect(screen.getByLabelText('消息')).toHaveValue('保留草稿');
  fireEvent.click(button('本轮插话'));
  expect(button('确认插话')).toBeEnabled();
  expect(requests).toHaveLength(2);
});

it('rejects malformed or contradictory native turn outcomes', async () => {
  const api = remoteApi(mockAuth);
  for (const outcomes of [
    [{ turnId: 't1', status: 'idle' }],
    [
      { turnId: 't1', status: 'completed' },
      { turnId: 't1', status: 'interrupted' },
    ],
  ]) {
    mockFetch.mockResolvedValueOnce(
      ok({ session, messages, nextCursor: null, turnOutcomes: outcomes }),
    );
    await expect(api.snapshot(session.id, new AbortController().signal)).rejects.toThrow();
  }
});

it('checks the precise stop scope and drops all cached content when the account changes', async () => {
  const view = await open();
  fireEvent.click(button('停止本轮'));
  expect(await screen.findByText('设备已执行停止请求。')).toBeInTheDocument();
  expect(requests.at(-1)).toMatchObject({
    sessionId: session.id,
    expectedRuntimeId: 'instance',
    action: { kind: 'stop', expectedTurnId: 't1' },
  });
  const stream = streamSignal;
  endpoints = [];
  mockAuth.user = { ...testUser, id: 'other' };
  view.rerender(<RemotePage />);
  expect(stream.aborted).toBe(true);
  expect(screen.queryByText('进度')).toBeNull();
  await screen.findByText('配对设备');
});

it('renders permitted one-shot decisions and removes stale approvals when the computer resolves first', async () => {
  session = {
    ...session,
    phase: 'approval',
    approvals: [
      {
        title: '运行测试',
        detail: 'pnpm test',
        requestId: 'id1',
        turnId: 't1',
        decisions: ['accept', 'decline'],
      },
    ],
  };
  await open();
  expect(button('拒绝')).toBeEnabled();
  expect(screen.queryByLabelText('消息')).toBeNull();
  execute = () => {
    session = original;
    return { ok: false, status: 409, json: async () => ({ code: 409 }) };
  };
  fireEvent.click(button('批准一次'));
  await waitFor(() => expect(screen.queryByText('批准一次')).toBeNull());
  expect(requests[1].action).toEqual({
    kind: 'approve',
    expectedTurnId: 't1',
    requestId: 'id1',
    decision: 'accept',
  });
});

it('labels a native cancel as stopping the turn and never substitutes decline', async () => {
  session = {
    ...session,
    phase: 'approval',
    approvals: [
      {
        title: '运行测试',
        detail: 'pnpm test',
        requestId: 'id2',
        turnId: 't1',
        decisions: ['accept', 'cancel'],
      },
    ],
  };
  await open();
  expect(screen.queryByRole('button', { name: '拒绝' })).toBeNull();
  fireEvent.click(button('拒绝并停止本轮'));
  await waitFor(() =>
    expect(requests.at(-1)?.action).toEqual({
      kind: 'approve',
      expectedTurnId: 't1',
      requestId: 'id2',
      decision: 'cancel',
    }),
  );
});

it('keeps offline history read-only, hides it on access loss and does not issue open on refresh', async () => {
  endpoints = [{ ...device, online: false }];
  await open();
  expect(screen.getByText(/设备离线/)).toBeInTheDocument();
  expect(screen.queryByLabelText('消息')).toBeNull();
  expect(screen.queryByText('停止本轮')).toBeNull();
  readStatus = 404;
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(screen.queryByText('进度')).toBeNull());
  expect(requests).toHaveLength(0);
});

it('keeps a draft read-only for sending until a fresh directory arrives after reconnect', async () => {
  await open();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '网络恢复后继续' } });
  const reads: ((reply: unknown) => void)[] = [];
  intercept((path) =>
    path === '/endpoints' ? new Promise((resolve) => reads.push(resolve)) : undefined,
  );
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(reads).toHaveLength(1));
  fireEvent(window, new Event('offline'));
  await act(async () => reads[0](ok(endpoints)));
  expect(screen.getByText(/网络已断开/)).toBeVisible();
  expect(screen.queryByText('本轮插话')).toBeNull();
  fireEvent(window, new Event('online'));
  await waitFor(() => expect(reads).toHaveLength(2));
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(requests).toHaveLength(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => reads[1](ok(endpoints)));
  expect(button('本轮插话')).toBeEnabled();
  expect(input).toHaveValue('网络恢复后继续');
  expect(requests).toHaveLength(1);
});

it('does not unlock a reconnected browser with a snapshot requested before going offline', async () => {
  await open();
  const stale = deferred<unknown>();
  const fresh = deferred<unknown>();
  let queries = 0;
  intercept((path) => {
    if (path.endsWith('/snapshot?recovery=1'))
      return ++queries === 1 ? stale.promise : fresh.promise;
  });
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(queries).toBe(1));
  fireEvent(window, new Event('offline'));
  fireEvent(window, new Event('online'));
  await screen.findByText(/正在同步会话状态/);
  await act(async () => stale.resolve(ok({ session, messages, nextCursor: null })));
  expect(queries).toBe(2);
  expect(screen.queryByText(/停止本轮|本轮插话|连接原会话/)).toBeNull();
  await act(async () => fresh.resolve(ok({ session, messages, nextCursor: null })));
  expect(button('停止本轮')).toBeEnabled();
  expect(requests).toHaveLength(1);
});

it('marks the last draft and clears filters without automatically reopening the original chat', async () => {
  await open();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '尚未发送' } });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, isComposing: true });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(button('返回会话列表'));
  expect(button(/原会话/)).toHaveTextContent('草稿');
  fireEvent.change(screen.getByLabelText('查找会话、工作区或设备'), { target: { value: '其他' } });
  fireEvent.click(button('清除筛选'));
  expect(requests).toHaveLength(1);
  fireEvent.click(button(/原会话/));
  await screen.findByText('进度');
  expect(screen.getByLabelText('消息')).toHaveValue('尚未发送');
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'open']);
});

it('lets a reader jump back to the bottom before more content arrives', async () => {
  await open();
  const timeline = screen.getByRole('region', { name: '会话消息' });
  Object.defineProperties(timeline, { scrollHeight: { value: 650 }, clientHeight: { value: 200 } });
  fireEvent.scroll(timeline);
  fireEvent.click(button('回到底部'));
  expect(timeline.scrollTop).toBe(650);
  expect(screen.queryByText('回到底部')).toBeNull();
});

it('creates only with an explicit workspace and follows the returned session ID', async () => {
  endpoints = [
    {
      ...device,
      workspaces: [
        {
          ...workspace,
          installationId: 'kimi',
          workspaceId: 'kimi-work',
          harness: 'Kimi Code Web',
          create: false,
        },
        workspace,
      ],
    },
  ];
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '新建' }));
  expect(button('创建会话')).toBeDisabled();
  const select = screen.getByRole('combobox', { name: /设备与工作区/ }) as HTMLSelectElement;
  expect(select.options).toHaveLength(2);
  expect(select.options[1]).toHaveTextContent('Codex');
  fireEvent.change(select, { target: { value: select.options[1].value } });
  expect(screen.getByText(/新建 Codex 会话从只读开始/)).toBeVisible();
  expect(screen.queryByLabelText('初始权限')).toBeNull();
  fireEvent.click(button('创建会话'));
  expect(await screen.findByText('进度')).toBeInTheDocument();
  expect(requests).toEqual([
    {
      commandId: expect.any(String),
      action: { kind: 'create', installationId: 'codex', workspaceId: 'work' },
    },
  ]);
});

async function chooseCreateWorkspace() {
  setKimiFixture('manual', 'native');
  const kimi = endpoints[0].workspaces[1];
  endpoints = [
    {
      ...device,
      workspaces: [
        { ...workspace, createAccessModes: ['readOnly', 'workspaceWrite', 'dangerFullAccess'] },
        { ...kimi, create: true, createAccessModes: ['manual', 'auto', 'yolo'] },
      ],
    },
  ];
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '新建' }));
  const select = screen.getByLabelText('设备与工作区') as HTMLSelectElement;
  return (index: number) => {
    fireEvent.change(select, { target: { value: select.options[index].value } });
    return screen.getByLabelText('初始权限') as HTMLSelectElement;
  };
}

it.each([
  [1, 'native'],
  [1, 'workspaceWrite'],
  [2, 'native'],
  [2, 'yolo'],
] as const)(
  'creates on workspace %s with %s and displays the actual access',
  async (index, access) => {
    const choose = await chooseCreateWorkspace();
    const select = choose(index);
    const target = endpoints[0].workspaces[index - 1];
    expect(select).toHaveValue('native');
    expect(Array.from(select.options, (o) => o.value)).toEqual([
      'native',
      ...target.createAccessModes!,
    ]);
    if (access !== 'native') fireEvent.change(select, { target: { value: access } });
    if (access === 'yolo') expect(screen.getByText(/操作可能跳过审批/)).toBeVisible();
    if (index === 1) {
      session = original;
      setAccess({ sandbox: 'readOnly', approval: 'on-request' });
    }
    fireEvent.click(button('创建会话'));
    // 回执只证明建成。请求 yolo 或工作区可写时也要展示快照回读的实际模式。
    const actual = index === 1 ? '只读 · 按需审批' : 'Kimi · 手动审批（manual）';
    expect(await screen.findByText('原生权限 · ' + actual)).toBeVisible();
    expect(requests.map((r) => r.action)).toEqual([
      {
        kind: 'create',
        installationId: target.installationId,
        workspaceId: target.workspaceId,
        access,
      },
    ]);
  },
);

it('drops a privileged selection when switching workspaces or refreshing its advertised modes', async () => {
  const choose = await chooseCreateWorkspace();
  fireEvent.change(choose(1), { target: { value: 'dangerFullAccess' } });
  expect(screen.getByText(/无需逐次审批/)).toBeVisible();
  expect(choose(2)).toHaveValue('native');
  expect(screen.queryByText(/无需逐次审批/)).toBeNull();
  expect(choose(1)).toHaveValue('native');
  fireEvent.change(choose(2), { target: { value: 'yolo' } });
  const [codex, kimi] = endpoints[0].workspaces;
  endpoints = [
    { ...device, workspaces: [codex, { ...kimi, createAccessModes: ['manual', 'yolo'] }] },
  ];
  fireEvent(window, new Event('online'));
  await waitFor(() => expect(screen.getByLabelText('初始权限')).toHaveValue('native'));
  expect(screen.queryByText(/操作可能跳过审批/)).toBeNull();
  expect(requests).toHaveLength(0);
});

describe('device display name', () => {
  const path = '/endpoints/' + device.id + '/name';
  const edit = async () => {
    fireEvent.click(await screen.findByRole('button', { name: '管理设备 主机' }));
    fireEvent.click(button(/^重命名设备 主机/));
    return screen.getByLabelText('设备名称');
  };

  it('renames the offline device by ID and restores its own settings and both views', async () => {
    endpoints = [
      { ...device, online: false },
      { ...device, id: linkId, name: '书房电脑' },
    ];
    const writes: unknown[] = [];
    intercept((url, init) => {
      if (url !== path) return;
      writes.push([init.method, JSON.parse(String(init.body))]);
      endpoints = endpoints.map((d) => ({ ...d, name: '书房电脑' }));
      return ok({ id: device.id, name: '书房电脑' });
    });
    render(<RemotePage />);
    const input = await edit();
    expect(input).toHaveValue('主机');
    expect(input).toHaveFocus();
    expect(button('保存')).toBeDisabled();
    for (const value of ['   ', '  主机 ', 'a'.repeat(97), 'a\u202eb', '\u200b']) {
      fireEvent.change(input, { target: { value } });
      expect(button('保存')).toBeDisabled();
    }
    expect(writes).toEqual([]);
    fireEvent.change(input, { target: { value: '  书房电脑  ' } });
    fireEvent.click(button('保存'));
    await screen.findByText('设备已重命名。');
    expect(writes).toEqual([['PUT', { name: '书房电脑', expectedName: '主机' }]]);
    expect(within(screen.getByRole('dialog')).getAllByText('书房电脑')).toHaveLength(1);
    fireEvent.click(button('关闭对话框'));
    expect(button('管理设备 书房电脑 #854aa051')).toBeVisible();
    expect(screen.getByRole('region', { name: '书房电脑 #854aa051' })).toBeVisible();
    expect(requests).toEqual([]);
  });

  it('keeps the open session and draft, and blocks duplicate submissions and late reads', async () => {
    const write = deferred<unknown>();
    const old = deferred<unknown>();
    let writes = 0;
    await open();
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '待发送草稿' } });
    const input = await edit();
    let reads = 0;
    intercept((url) => {
      if (url === '/endpoints' && ++reads === 1) return old.promise;
      if (url === path) {
        writes++;
        return write.promise;
      }
    });
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.change(input, { target: { value: '家里' } });
    fireEvent.click(button('保存'));
    fireEvent.submit(input.closest('form')!);
    expect(writes).toBe(1);
    endpoints = [{ ...device, name: '家里' }];
    await act(async () => write.resolve(ok({ id: device.id, name: '家里' })));
    await screen.findByText('设备已重命名。');
    expect(within(screen.getByRole('dialog')).getByText('家里')).toBeVisible();
    await act(async () => old.resolve(ok([device])));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    fireEvent.click(button('关闭对话框'));
    expect(button('管理设备 家里')).toBeVisible();
    expect(screen.getByLabelText('消息')).toHaveValue('待发送草稿');
    expect(screen.getByText('进度')).toBeVisible();
    expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }]);
  });

  it('never overwrites a concurrent edit or submits on cancel', async () => {
    let writes = 0;
    intercept((url) => {
      if (url !== path) return;
      writes++;
      endpoints = [{ ...device, name: '另一端' }];
      return { ok: false, status: 409, json: async () => ({ code: 409 }) };
    });
    render(<RemotePage />);
    const input = await edit();
    fireEvent.change(input, { target: { value: '我的草稿' } });
    fireEvent.click(button('保存'));
    await screen.findByText(/设备名称已更新为「另一端」/);
    expect(input).toHaveValue('我的草稿');
    expect(button('保存')).toBeDisabled();
    fireEvent.click(button('取消'));
    fireEvent.click(button(/^重命名设备 另一端/));
    expect(screen.getByLabelText('设备名称')).toHaveValue('另一端');
    fireEvent.click(button('取消'));
    expect(await within(screen.getByRole('dialog')).findByText('状态未知')).toBeVisible();
    expect(writes).toBe(1);
  });

  it('rejects a wrong-device receipt, re-reads the directory and never replays the write', async () => {
    let writes = 0;
    let reads = 0;
    intercept((url) => {
      if (url === '/endpoints') reads++;
      if (url !== path) return;
      writes++;
      return ok({ id: linkId, name: '工作室' });
    });
    render(<RemotePage />);
    const input = await edit();
    fireEvent.change(input, { target: { value: '工作室' } });
    fireEvent.click(button('保存'));
    await screen.findByText(/未能确认保存结果/);
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    expect(input).toHaveValue('工作室');
    expect(writes).toBe(1);
    expect(screen.queryByText('设备已重命名。')).toBeNull();
  });
});

describe('on-demand device status', () => {
  const path = '/endpoints/' + device.id + '/status';
  const gib = 1024 ** 3;
  const sample = {
    endpointId: device.id,
    name: device.name,
    status: 'online',
    os: 'macOS',
    arch: 'arm64',
    cpu: { model: 'Apple M1', cores: 8, usage: 0, temperature: 46 },
    memory: { totalBytes: 16 * gib, availableBytes: 6 * gib, usage: 62.5 },
    disk: { totalBytes: 512 * gib, availableBytes: 128 * gib, usage: 75 },
    uptimeSeconds: 90000,
    latencyMs: 23,
    sampledAt: at,
  } satisfies RemoteDeviceStatus;

  it('only samples the open, online device and leaves no metrics when it goes offline', async () => {
    const reads: RequestInit[] = [];
    intercept((url, init) => {
      if (url !== path) return;
      reads.push(init);
      return ok(sample);
    });
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '设备 · 1' }));
    expect(reads).toHaveLength(0);
    fireEvent.click(button('管理设备 主机 #854aa051'));
    const region = within(await screen.findByRole('region', { name: '设备运行状态' }));
    expect(reads).toEqual([expect.objectContaining({ method: 'GET', cache: 'no-store' })]);
    expect(region.getByText('Apple M1')).toBeVisible();
    expect(region.getByText('macOS · arm64')).toBeVisible();
    expect(region.getByText('8 核 · 46 °C')).toBeVisible();
    expect(region.getByRole('progressbar', { name: 'CPU' })).toHaveAttribute('aria-valuenow', '0');
    expect(region.getByText('10 / 16 GiB')).toBeVisible();
    expect(region.getByRole('progressbar', { name: '内存' })).toHaveAttribute(
      'aria-valuenow',
      '62.5',
    );
    expect(region.getByRole('progressbar', { name: '系统盘' })).toHaveAttribute(
      'aria-valuenow',
      '75',
    );
    expect(region.getByText('1 天 1 小时')).toBeVisible();
    expect(region.getByText('23 ms')).toBeVisible();
    endpoints = [{ ...device, online: false }];
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(screen.queryByText('Apple M1')).toBeNull());
    expect(button('智能体协作')).toBeVisible();
    expect(requests).toEqual([]);
  });

  it('never overlaps reads, aborts on hide or close and ignores late responses', async () => {
    const api = remoteApi(mockAuth);
    const first = deferred<RemoteDeviceStatus>();
    const stale = deferred<RemoteDeviceStatus>();
    const read = jest
      .spyOn(api, 'deviceStatus')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ ...sample, cpu: { model: 'New CPU', cores: 2 }, disk: undefined });
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    jest.useFakeTimers();
    try {
      const view = render(<DeviceRuntime api={api} id={device.id} />);
      await act(() => jest.advanceTimersByTimeAsync(5000));
      expect(read).toHaveBeenCalledTimes(1);
      await act(async () => {
        first.resolve(sample);
      });
      expect(screen.getByText('Apple M1')).toBeVisible();
      await act(() => jest.advanceTimersByTimeAsync(3000));
      expect(read).toHaveBeenCalledTimes(2);
      hidden.mockReturnValue(true);
      fireEvent(document, new Event('visibilitychange'));
      expect(read.mock.calls[1][1].aborted).toBe(true);
      await act(() => jest.advanceTimersByTimeAsync(6000));
      expect(read).toHaveBeenCalledTimes(2);
      hidden.mockReturnValue(false);
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => {
        stale.resolve(sample);
      });
      expect(screen.getByText('New CPU')).toBeVisible();
      expect(screen.getAllByRole('progressbar')).toHaveLength(1);
      expect(screen.queryByText(/°C/)).toBeNull();
      view.unmount();
      await act(() => jest.advanceTimersByTimeAsync(6000));
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      hidden.mockRestore();
      jest.useRealTimers();
    }
  });

  it('stops polling unsupported devices', async () => {
    const api = remoteApi(mockAuth);
    const read = jest.spyOn(api, 'deviceStatus').mockResolvedValue({
      endpointId: device.id,
      name: device.name,
      status: 'unsupported',
    });
    jest.useFakeTimers();
    try {
      render(<DeviceRuntime api={api} id={device.id} />);
      await act(() => jest.advanceTimersByTimeAsync(10000));
      expect(screen.getByText('更新 Connector 后可查看设备状态')).toBeVisible();
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects status from a different device', async () => {
    intercept((url) => (url === path ? ok({ ...sample, endpointId: linkId }) : undefined));
    await expect(
      remoteApi(mockAuth).deviceStatus(device.id, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'invalid-response' });
  });
});

describe('device Agent collaboration', () => {
  const path = '/endpoints/' + device.id + '/collaboration';
  const directory = {
    directory: true,
    activity: false,
    messageLimit: 0,
    wake: false,
    steer: false,
  };
  const closed = { ...directory, directory: false };
  const shared = { directory: true, activity: true, messageLimit: 100, wake: true, steer: true };
  const initial: CollaborationPolicy = {
    version: requestId,
    paused: false,
    defaults: directory,
    projects: [],
  };
  const projectKey = 'project:' + linkId;
  const legacy = 'workspace:' + workspace.workspaceId;
  it('reads one device on demand and keeps the ID and destructive action behind More', async () => {
    const reads: string[] = [];
    intercept((url, init) => {
      if (!url.endsWith('/collaboration')) return;
      reads.push(init.method + ' ' + url);
      return ok({ ...initial, paused: true });
    });
    endpoints = [device, { ...device, id: linkId, name: '其他设备' }];
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '设备 · 2' }));
    expect(reads).toEqual([]);
    fireEvent.click(button('管理设备 主机 #854aa051'));
    const detail = within(screen.getByRole('dialog', { name: '设备详情' }));
    expect(await detail.findByText('已暂停')).toBeVisible();
    expect(reads).toEqual(['GET ' + path]);
    expect(detail.queryByText('断开并撤销')).toBeNull();
    expect(detail.queryByText('#854aa051')).toBeNull();
    fireEvent.click(button('更多设备操作'));
    expect(detail.getByText('#854aa051')).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(button('更多设备操作')).toHaveFocus();
    expect(detail.queryByText('断开并撤销')).toBeNull();
    fireEvent.click(button('查看已授权工作区'));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(within(screen.getByRole('dialog')).getByText('项目目录')).toBeVisible();
    fireEvent.click(button('返回设备'));
    expect(await screen.findByText('已暂停')).toBeVisible();
    fireEvent.click(button('更多设备操作'));
    fireEvent.click(button('断开并撤销'));
    fireEvent.click(button('取消'));
    expect(await screen.findByRole('dialog', { name: '设备详情' })).toBeVisible();
    expect(mockFetch.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(false);
  });

  it('does not report revoked access as enabled even if an obsolete exception remains', async () => {
    intercept((url) =>
      url === path
        ? ok({
            ...initial,
            defaults: closed,
            projects: [{ projectKey, access: shared }],
          })
        : undefined,
    );
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '管理设备 主机' }));
    expect(await within(screen.getByRole('dialog')).findByText('已关闭')).toBeVisible();
  });

  const change = (name: string, value: string) =>
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  const toggle = (name: string) => fireEvent.click(screen.getByRole('switch', { name }));
  const edit = async () => {
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '管理设备 主机' }));
    fireEvent.click(button('智能体协作'));
  };
  const writes = (policy: CollaborationPolicy) => {
    const saved: CollaborationPolicy[] = [];
    intercept((url, init) => {
      if (url !== path) return;
      if (init.method === 'GET') return ok(policy);
      if (init.method !== 'POST') return;
      const body = JSON.parse(String(init.body));
      saved.push(body);
      return ok({ ...body, version: linkId });
    });
    return saved;
  };

  it('applies recommendations only on save, keeping the version and project exceptions', async () => {
    const projects = [{ projectKey: legacy, access: closed }];
    const saved = writes({ ...initial, paused: true, projects });
    await edit();
    await screen.findByLabelText('可读最近正文条数');
    change('可读最近正文条数', '101');
    fireEvent.click(button('更多协作操作'));
    fireEvent.click(button('使用推荐设置'));
    expect(screen.getByLabelText('可读最近正文条数')).toHaveValue('100');
    expect(screen.getByRole('switch', { name: '查看工作进展' })).toBeChecked();
    expect(screen.getByRole('switch', { name: '允许空闲时唤醒' })).toBeChecked();
    expect(screen.getByRole('switch', { name: '忙时插话' })).not.toBeChecked();
    expect(button('暂停协作')).toBeEnabled();
    expect(saved).toEqual([]);
    fireEvent.click(button('保存设置'));
    await screen.findByText(/已保存「主机」的智能体协作设置/);
    expect(saved).toEqual([{ ...initial, defaults: { ...shared, steer: false }, projects }]);
  });

  it('protects drafts on exit, dismisses more actions first and restores the saved policy without writing', async () => {
    const saved = writes(initial);
    await edit();
    await screen.findByLabelText('设置范围');
    fireEvent.click(button('暂停协作'));
    fireEvent.click(button('更多协作操作'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(button('更多协作操作')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('放弃未保存的修改？')).toBeNull();
    fireEvent.click(button('返回设备'));
    fireEvent.click(button('继续编辑'));
    expect(button('恢复协作')).toBeEnabled();
    fireEvent.click(button('还原'));
    expect(button('保存设置')).toBeDisabled();
    change('可读最近正文条数', '');
    fireEvent.click(button('关闭对话框'));
    fireEvent.click(button('放弃并关闭'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(saved).toEqual([]);
  });

  it('reads only on demand, groups shared projects and saves per-device and workspace changes without opening a session', async () => {
    const project = { ...workspace, workspaceId: 'first', projectId: linkId };
    endpoints = [
      {
        ...device,
        online: false,
        workspaces: [
          workspace,
          project,
          { ...project, workspaceId: 'second', installationId: 'kimi', harness: 'kimi-web' },
        ],
      },
    ];
    const saved = writes(initial);
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '设备 · 1' }));
    expect(mockFetch.mock.calls.some(([url]) => url.endsWith(path))).toBe(false);
    fireEvent.click(button('管理设备 主机 #854aa051'));
    fireEvent.click(button('智能体协作'));
    const select = await screen.findByLabelText('设置范围');
    expect(within(select).getAllByRole('option')).toHaveLength(3);
    expect(screen.getByText(/可见 2 \/ 2 个项目/)).toBeVisible();
    expect(screen.getByText(/仅向你名下的活跃智能体/)).toBeVisible();
    expect(button('保存设置')).toBeDisabled();
    toggle('查看工作进展');
    for (const value of ['', '-1', '1.5', '101']) {
      change('可读最近正文条数', value);
      expect(button('保存设置')).toBeDisabled();
      expect(select).toBeDisabled();
      expect(screen.getByText(/请输入 0 至 100/)).toBeVisible();
    }
    change('可读最近正文条数', '100');
    toggle('允许空闲时唤醒');
    toggle('忙时插话');
    change('设置范围', projectKey);
    toggle('查看目录和状态');
    expect(screen.queryByLabelText('可读最近正文条数')).toBeNull();
    expect(screen.getByText(/可见 1 \/ 2 个项目/)).toBeVisible();
    change('设置范围', legacy);
    toggle('忙时插话');
    expect(saved).toEqual([]);
    fireEvent.click(button('保存设置'));
    expect(await screen.findByText(/已保存「主机」的智能体协作设置/)).toBeVisible();
    expect(saved).toEqual([
      {
        ...initial,
        defaults: shared,
        projects: [
          { projectKey, access: closed },
          { projectKey: legacy, access: { ...shared, steer: false } },
        ],
      },
    ]);
    expect(requests).toEqual([]);
  });

  it('preserves stale overrides until explicitly removed and lets a current project inherit again', async () => {
    const saved = writes({
      ...initial,
      projects: [
        { projectKey, access: shared },
        { projectKey: legacy, access: closed },
      ],
    });
    await edit();
    await screen.findByLabelText('设置范围');
    change('设置范围', legacy);
    fireEvent.click(button('恢复继承'));
    expect(screen.getByText(/可见 1 \/ 1 个项目/)).toBeVisible();
    change('设置范围', projectKey);
    expect(screen.getByText(/暂不在发现范围/)).toBeVisible();
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(button('移除旧设置'));
    fireEvent.click(button('保存设置'));
    await screen.findByText(/已保存「主机」的智能体协作设置/);
    expect(saved).toEqual([initial]);
  });

  it.each([true, false])('changes only the pause flag when paused=%s', async (paused) => {
    const policy = {
      ...initial,
      paused,
      defaults: shared,
      projects: [{ projectKey, access: closed }],
    };
    const saved = writes(policy);
    await edit();
    fireEvent.click(await screen.findByRole('button', { name: paused ? '恢复协作' : '暂停协作' }));
    expect(saved).toEqual([]);
    fireEvent.click(button('保存设置'));
    await screen.findByText(/已保存「主机」的智能体协作设置/);
    expect(saved).toEqual([{ ...policy, paused: !paused }]);
    expect(button('查看全部设备')).toBeVisible();
  });

  it.each([true, false])(
    'revokes extras without exposing hidden projects, keepDirectory=%s',
    async (keepDirectory) => {
      const policy = {
        ...initial,
        paused: true,
        defaults: shared,
        projects: [
          { projectKey, access: shared },
          { projectKey: legacy, access: closed },
        ],
      };
      const saved = writes(policy);
      await edit();
      await screen.findByLabelText('设置范围');
      change('设置范围', legacy);
      toggle('查看目录和状态');
      fireEvent.click(button('更多协作操作'));
      fireEvent.click(button('撤销协作授权'));
      fireEvent.click(button(keepDirectory ? '仅保留原目录' : '关闭全部协作权限'));
      expect(saved).toEqual([]);
      fireEvent.click(button('保存设置'));
      await screen.findByText(/已保存「主机」的智能体协作设置/);
      const access = keepDirectory ? directory : closed;
      expect(saved).toEqual([
        {
          ...policy,
          defaults: access,
          projects: [
            { projectKey, access },
            { projectKey: legacy, access: closed },
          ],
        },
      ]);
    },
  );

  it('requires a fresh read after conflict and rejects missing, unchanged or invalid policy receipts', async () => {
    // The summary may fail independently. Opening the editor must still fetch its own policy.
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '管理设备 主机' }));
    expect(await within(screen.getByRole('dialog')).findByText('状态未知')).toBeVisible();
    let reads = 0;
    const saved: CollaborationPolicy[] = [];
    intercept((url, init) => {
      if (url !== path) return;
      if (init.method === 'GET') {
        ++reads;
        if (reads === 1) return ok({ ...initial, defaults: { ...shared, directory: false } });
        return ok(reads === 2 ? initial : { ...initial, version: linkId, defaults: shared });
      }
      const body = JSON.parse(String(init.body));
      saved.push(body);
      return saved.length === 1
        ? { ok: false, status: 409, json: async () => ({ code: 409 }) }
        : ok(body);
    });
    fireEvent.click(button('智能体协作'));
    await screen.findByText(/无法读取协作设置/);
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(button('重新读取'));
    fireEvent.click(await screen.findByRole('button', { name: '暂停协作' }));
    fireEvent.click(button('保存设置'));
    await screen.findByText(/另一端已修改协作设置/);
    expect(screen.queryByText('保存设置')).toBeNull();
    expect(reads).toBe(2);
    fireEvent.click(button('重新读取'));
    expect(await screen.findByLabelText('可读最近正文条数')).toHaveValue('100');
    toggle('查看目录和状态');
    fireEvent.click(button('保存设置'));
    await screen.findByText(/未确认保存结果/);
    expect(saved).toEqual([
      { ...initial, paused: true },
      { ...initial, version: linkId, defaults: closed },
    ]);
    expect(requests).toEqual([]);
  });
});

describe('device discovery', () => {
  const path = '/endpoints/' + device.id + '/discovery?claude=1';
  const codex = { ...workspace, projectId: requestId, harness: 'codex' };
  const kimi = { ...codex, installationId: 'kimi', workspaceId: 'kimi', harness: 'kimi-web' };
  const other = { ...codex, workspaceId: 'other', projectId: linkId };
  const discovery: NonNullable<RemoteEndpoint['discovery']> = {
    revision: 2,
    mode: 'all',
    excludedHarnesses: [],
    excludedProjects: [],
    hasSelection: false,
    catalog: [codex, kimi, other],
  };
  const edit = async () => {
    fireEvent.click(await screen.findByRole('button', { name: '设备 · 1' }));
    fireEvent.click(button('管理设备 主机 #854aa051'));
    fireEvent.click(button('设置发现范围'));
  };

  it('keeps a legacy device on its original grant until upgrade', async () => {
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '设备 · 1' }));
    fireEvent.click(button('管理设备 主机 #854aa051'));
    expect(screen.queryByRole('button', { name: '设置发现范围' })).toBeNull();
    expect(screen.getByText(/升级 Connector/)).toBeVisible();
    expect(await within(screen.getByRole('dialog')).findByText('状态未知')).toBeVisible();
  });

  it('filters only the project list, keeps counts across tabs and warns only for new exclusions', async () => {
    endpoints = [{ ...device, discovery: { ...discovery, excludedProjects: [linkId] } }];
    const writes = jest.fn();
    intercept((url) => (url === path ? writes() : undefined));
    render(<RemotePage />);
    await edit();
    const projects = screen.getByRole('tab', { name: /项目 1 \/ 2/ });
    expect(projects).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('#17c16d4a')).toBeVisible();
    expect(screen.getByText('#0d171a22')).toBeVisible();
    expect(screen.queryByText(/排除会话会清除/)).toBeNull();
    fireEvent.click(button('仅已排除'));
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('查找项目'), { target: { value: '17c16d' } });
    expect(screen.queryByRole('switch')).toBeNull();
    expect(button('保存范围')).toBeDisabled();
    fireEvent.click(button('仅已排除'));
    fireEvent.click(screen.getByRole('switch', { name: '项目目录 #17c16d4a' }));
    expect(projects).toHaveTextContent(/0 \/ 2/);
    fireEvent.click(screen.getByRole('tab', { name: /客户端/ }));
    fireEvent.click(screen.getByRole('switch', { name: 'Codex' }));
    expect(screen.getByText(/排除会话会清除/)).toBeVisible();
    expect(screen.getByText(/2 项变更/)).toBeVisible();
    fireEvent.click(button('返回设备'));
    fireEvent.click(button('继续编辑'));
    fireEvent.click(projects);
    expect(screen.getByLabelText('查找项目')).toHaveValue('17c16d');
    fireEvent.click(button('还原'));
    expect(button('保存范围')).toBeDisabled();
    expect(screen.getByRole('switch', { name: '项目目录 #17c16d4a' })).toBeChecked();
    expect(screen.queryByText(/排除会话会清除/)).toBeNull();
    expect(writes).not.toHaveBeenCalled();
  });

  it('keeps selected mode until an explicit save and can return without carrying exclusions', async () => {
    endpoints = [
      {
        ...device,
        discovery: { ...discovery, mode: 'selected', hasSelection: true, catalog: [workspace] },
      },
    ];
    const writes: unknown[] = [];
    intercept((url, init) => {
      if (url !== path) return;
      const body = JSON.parse(String(init.body));
      writes.push({ method: init.method, body });
      const revision = body.revision + 1;
      endpoints = [
        { ...device, discovery: { ...discovery, ...body, hasSelection: true, revision } },
      ];
      return ok({ revision });
    });
    render(<RemotePage />);
    await edit();
    expect(screen.getByLabelText('发现方式')).toHaveValue('selected');
    expect(button('保存范围')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('发现方式'), { target: { value: 'all' } });
    expect(screen.getByText(/设备上报项目后/)).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: /客户端/ }));
    fireEvent.click(screen.getByRole('switch', { name: 'Kimi Code Web' }));
    expect(writes).toEqual([]);
    fireEvent.click(button('保存范围'));
    expect(await screen.findByText(/已保存「主机」/)).toBeVisible();
    expect(writes).toEqual([
      {
        method: 'PUT',
        body: { mode: 'all', revision: 2, excludedHarnesses: ['kimi-web'], excludedProjects: [] },
      },
    ]);
    fireEvent.click(await screen.findByRole('button', { name: '设置发现范围' }));
    expect(screen.getByLabelText('发现方式')).toHaveValue('all');
    fireEvent.change(screen.getByLabelText('发现方式'), { target: { value: 'selected' } });
    fireEvent.click(button('保存范围'));
    await screen.findByText(/已保存「主机」/);
    expect(writes[1]).toEqual({
      method: 'PUT',
      body: { mode: 'selected', revision: 3, excludedHarnesses: [], excludedProjects: [] },
    });
    expect(requests).toHaveLength(0);
  });

  it('edits an empty device, groups projects across clients and can exclude and restore everything', async () => {
    endpoints = [{ ...device, discovery, workspaces: [] }];
    const writes: unknown[] = [];
    intercept((url, init) => {
      if (url !== path) return;
      const body = JSON.parse(String(init.body));
      writes.push(body);
      const revision = body.revision + 1;
      endpoints = [{ ...device, workspaces: [], discovery: { ...discovery, ...body, revision } }];
      return ok({ revision });
    });
    render(<RemotePage />);
    await edit();
    expect(screen.queryByLabelText('发现方式')).toBeNull();
    expect(screen.getAllByRole('switch')).toHaveLength(2);
    screen.getAllByRole('switch').forEach((toggle) => fireEvent.click(toggle));
    fireEvent.click(screen.getByRole('tab', { name: /客户端/ }));
    expect(screen.getAllByRole('switch')).toHaveLength(6);
    screen.getAllByRole('switch').forEach((toggle) => fireEvent.click(toggle));
    expect(screen.getByText(/全部客户端已关闭/)).toBeVisible();
    fireEvent.click(button('保存范围'));
    await screen.findByText(/已排除 6 个客户端、2 个项目/);
    expect(writes).toEqual([
      {
        mode: 'all',
        revision: 2,
        excludedHarnesses: [
          'codex',
          'kimi-desktop',
          'kimi-web',
          'deepseek-harness',
          'claude-code',
          'antigravity',
        ],
        excludedProjects: [requestId, linkId],
      },
    ]);
    fireEvent.click(button('设置发现范围'));
    fireEvent.click(button('恢复全部客户端和项目'));
    fireEvent.click(button('保存范围'));
    await screen.findByText(/已保存「主机」/);
    expect(writes[1]).toEqual({
      mode: 'all',
      revision: 3,
      excludedHarnesses: [],
      excludedProjects: [],
    });
    expect(screen.queryByText('原会话')).toBeNull();
  });

  it('keeps a draft for a session still visible after changing another client', async () => {
    endpoints = [{ ...device, discovery }];
    intercept((url, init) => {
      if (url !== path) return;
      const body = JSON.parse(String(init.body));
      const revision = body.revision + 1;
      endpoints = [{ ...device, discovery: { ...discovery, ...body, revision } }];
      return ok({ revision });
    });
    await open();
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '保留未受影响的草稿' } });
    await edit();
    fireEvent.click(screen.getByRole('tab', { name: /客户端/ }));
    fireEvent.click(screen.getByRole('switch', { name: 'Kimi Code Desktop' }));
    fireEvent.click(button('保存范围'));
    await screen.findByText(/已保存.*发现范围/);
    fireEvent.click(button('关闭对话框'));
    fireEvent.click(await screen.findByRole('button', { name: /原会话/ }));
    expect(await screen.findByLabelText('消息')).toHaveValue('保留未受影响的草稿');
  });

  it('rechecks the directory on a conflict and never retries an old selection', async () => {
    endpoints = [{ ...device, discovery }];
    const write = jest.fn(() => {
      endpoints = [
        { ...device, discovery: { ...discovery, revision: 3, excludedHarnesses: ['kimi-web'] } },
      ];
      return { ok: false, status: 409, json: async () => ({ code: 409 }) };
    });
    intercept((url) => (url === path ? write() : undefined));
    render(<RemotePage />);
    await edit();
    fireEvent.click(screen.getByRole('tab', { name: /客户端/ }));
    fireEvent.click(screen.getByRole('switch', { name: 'Codex' }));
    fireEvent.click(button('保存范围'));
    await screen.findByText(/未覆盖其他修改/);
    await waitFor(() => expect(button('保存范围')).toBeDisabled());
    fireEvent.click(button('返回设备'));
    expect(await screen.findByText(/已排除 1 个客户端/)).toBeVisible();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('takes the intersection by endpoint, installation and workspace, ignoring the settings catalog', async () => {
    endpoints = [
      { ...device, discovery, workspaces: [{ ...codex, installationId: 'other' }, other] },
    ];
    const data = await remoteApi(mockAuth).directory(new AbortController().signal);
    expect(data.sessions).toEqual([]);
    expect(data.endpoints[0].discovery?.catalog).toHaveLength(3);
  });

  it('drops old content on a scope hint before refresh and ignores late reads from a previous lease', async () => {
    const frame = deferred<{ value: Uint8Array }>();
    const read = jest
      .fn()
      .mockReturnValueOnce(frame.promise)
      .mockReturnValue(new Promise(() => {}));
    intercept((url) =>
      url === '/events'
        ? {
            ok: true,
            headers: { get: () => 'text/event-stream' },
            body: { getReader: () => ({ read, cancel: async () => {} }) },
          }
        : undefined,
    );
    endpoints = [{ ...device, discovery }];
    await open();
    const old = deferred<unknown>();
    const fresh = deferred<unknown>();
    const late = deferred<unknown>();
    let queries = 0;
    intercept((url) => {
      if (url === '/endpoints') return ++queries === 1 ? old.promise : fresh.promise;
      if (url.endsWith('/snapshot?recovery=1')) return late.promise;
    });
    fireEvent.click(button('刷新会话'));
    await waitFor(() => expect(queries).toBe(1));
    const event = { type: 'refresh', endpointId: device.id, scopeChanged: true };
    await act(async () =>
      frame.resolve({ value: new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n') }),
    );
    expect(screen.queryByText('进度')).toBeNull();
    expect(screen.queryByText('原会话')).toBeNull();
    await waitFor(() => expect(queries).toBeGreaterThan(1));
    await act(async () => {
      old.resolve(ok([device]));
      late.resolve(ok({ session, messages, nextCursor: null }));
      fresh.resolve(ok([{ ...device, discovery: { ...discovery, revision: 3 }, workspaces: [] }]));
    });
    expect(screen.queryByText('进度')).toBeNull();
    expect(screen.queryByText('原会话')).toBeNull();
    expect(requests).toHaveLength(1);
  });
});

describe('read-only history before replacement', () => {
  const archived: RemoteSession = {
    ...original,
    phase: 'unknown',
    turnId: null,
    archivedWorkspace: { ...workspace, create: false, label: '旧项目' },
    capabilities: { send: false, busySend: 'none', stop: false, approve: false, resume: false },
  };

  it.each([{ workspaces: [] }, { workspaces: [workspace] }])(
    'reads archived cloud pages without opening a new device runtime, even with a reused workspace (%j)',
    async ({ workspaces }) => {
      endpoints = [{ ...device, workspaces }];
      session = archived;
      render(<RemotePage />);
      fireEvent.click(await screen.findByRole('button', { name: /历史归档/ }));
      fireEvent.click(button(/原会话/));
      await screen.findByText('进度');
      expect(button(/原会话/)).toHaveTextContent('旧项目');
      expect(screen.getAllByText('替换前 · 只读')).toHaveLength(2);
      expect(screen.queryByLabelText('消息')).toBeNull();
      expect(
        screen.queryByRole('button', {
          name: /更多会话操作|会话协作|重命名会话|清除云端会话|继续原会话/,
        }),
      ).toBeNull();
      fireEvent.click(button('更早的消息'));
      await screen.findByText('早期记录');
      expect(requests).toHaveLength(0);
      endpoints = [];
      fireEvent.click(button('刷新会话'));
      await waitFor(() => expect(screen.queryByText('进度')).toBeNull());
      expect(screen.queryByText('旧项目')).toBeNull();
    },
  );

  it('isolates archive previews from device history and restores each client after searching', async () => {
    const active = catalogue(4);
    const past = catalogue(6).map(({ id }, i) => ({
      ...archived,
      id: '11111111' + id.slice(8),
      title: '归档记录 ' + (i + 1),
      updatedAt: new Date(Date.parse(at) + (60 - i) * 1000).toISOString(),
    }));
    const deviceHistory = {
      ...active[0],
      title: '同名记录',
      phase: 'unknown',
      turnId: null,
      capabilities: { ...archived.capabilities, offline: 'history' },
    };
    const kimiPast = {
      ...archived,
      title: '另一组旧记录',
      archivedWorkspace: { ...archived.archivedWorkspace!, harness: 'kimi-desktop' },
    };
    intercept((p) =>
      p === '/sessions?recovery=1'
        ? ok([...past, kimiPast, deviceHistory, ...active.slice(1)])
        : undefined,
    );
    render(<RemotePage />);
    const codex = within(await screen.findByRole('region', { name: 'Codex' }));
    const kimi = within(screen.getByRole('region', { name: 'Kimi Code Desktop' }));
    const find = (value: string) =>
      fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
    expect(codex.getByText('同名记录')).toBeVisible();
    expect(codex.getByText('目录项 3')).toBeVisible();
    expect(codex.queryByText('归档记录 1')).toBeNull();
    expect(codex.getByRole('button', { name: /^Codex/ })).toHaveTextContent('Codex4');
    expect(kimi.getByRole('button', { name: /历史归档/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    fireEvent.click(codex.getByRole('button', { name: /历史归档/ }));
    expect(codex.getAllByText('替换前 · 只读')).toHaveLength(3);
    expect(codex.getAllByLabelText('更多会话操作')).toHaveLength(3);
    fireEvent.click(codex.getByRole('button', { name: '查看其余 3 条' }));
    expect(codex.getByText('归档记录 6')).toBeVisible();
    expect(codex.queryByText('目录项 4')).toBeNull();
    expect(kimi.queryByText('另一组旧记录')).toBeNull();
    find('kimi 旧项目');
    expect(screen.getByText('另一组旧记录')).toBeVisible();
    expect(screen.queryByText('归档记录 1')).toBeNull();
    find('');
    expect(screen.queryByText('另一组旧记录')).toBeNull();
    expect(screen.getByText('归档记录 6')).toBeVisible();
    expect(requests).toEqual([]);
  });

  it('closes the composer when either read sees a replacement and drops the old draft', async () => {
    await open();
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '旧设备草稿' } });
    session = archived;
    fireEvent.click(button('刷新会话'));
    fireEvent.click(await screen.findByRole('button', { name: /历史归档/ }));
    await screen.findByText('旧项目');
    expect(screen.queryByLabelText('消息')).toBeNull();
    expect(screen.queryByText('草稿')).toBeNull();
    expect(requests).toHaveLength(1);
    expect(
      mergeSnapshot(
        {
          session: original,
          messages: [msg],
          nextCursor: null,
          turnOutcomes: [{ turnId: 't1', status: 'completed' }],
        },
        { session: archived, messages: [], nextCursor: null },
      ).turnOutcomes,
    ).toBeUndefined();
  });

  it('rejects archived history with a different workspace or live permissions and hides removed devices', async () => {
    const api = remoteApi(mockAuth);
    const signal = new AbortController().signal;
    for (const malformed of [
      { ...archived, workspaceId: 'another' },
      { ...archived, capabilities: original.capabilities },
      { ...archived, archivedWorkspace: workspace },
    ]) {
      mockFetch.mockResolvedValueOnce(ok({ session: malformed, messages: [], nextCursor: null }));
      await expect(api.snapshot(original.id, signal)).rejects.toThrow();
    }
    session = { ...archived, endpointId: linkId };
    expect((await api.directory(signal)).sessions).toEqual([]);
  });
});

describe('remote device authorization', () => {
  beforeEach(() => {
    endpoints = [];
    window.history.replaceState({}, '', '/remote?keep=1#connect=' + linkId);
  });
  afterEach(() => window.history.replaceState({}, '', '/'));

  const target = {
    endpointId: device.id,
    name: '开发机',
    online: false,
    matched: false,
    restricted: false,
    lastSeenAt: at,
    revision: 'a'.repeat(64),
  };
  const radio = (name: string | RegExp) => screen.getByRole('radio', { name });

  it('waits for this claim and a fresh directory before offering the exact namesake', async () => {
    const fresh = deferred<unknown>();
    const policyRequests: string[] = [];
    endpoints = [device, { ...device, id: original.id }];
    previewResponse.mockReturnValueOnce(ok({ ...preview(), name: device.name }));
    statusResponse
      .mockReturnValueOnce(ok({ status: 'approved' }))
      .mockReturnValueOnce(ok({ status: 'claimed', endpointId: original.id }));
    intercept((path, init) => {
      if (path === '/endpoints' && statusResponse.mock.calls.length >= 2) return fresh.promise;
      if (path.endsWith('/collaboration')) {
        policyRequests.push(init.method + ' ' + path);
        return ok({
          version: requestId,
          paused: false,
          defaults: {
            directory: true,
            activity: true,
            messageLimit: 100,
            wake: true,
            steer: false,
          },
          projects: [],
        });
      }
    });
    render(<RemotePage />);
    const approve = await screen.findByRole('button', { name: '同意授权' });
    jest.useFakeTimers();
    try {
      fireEvent.click(approve);
      await act(() => jest.advanceTimersByTimeAsync(0));
      expect(statusResponse).toHaveBeenCalledWith({ requestId }, 'POST', expect.anything());
      expect(screen.queryByText('管理协作设置')).toBeNull();
      await act(() => jest.advanceTimersByTimeAsync(3000));
      expect(statusResponse).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('管理协作设置')).toBeNull();
      await act(async () => fresh.resolve(ok(endpoints)));
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.getByText('#' + original.id.slice(0, 8))).toBeVisible();
      expect(policyRequests).toEqual([]);
      fireEvent.click(button('管理协作设置'));
      await screen.findByLabelText('设置范围');
      expect(screen.getByRole('switch', { name: '允许空闲时唤醒' })).toBeChecked();
      expect(screen.getByLabelText('可读最近正文条数')).toHaveValue('100');
      expect(screen.queryByText('使用推荐设置')).toBeNull();
      expect(policyRequests).toEqual(['GET /endpoints/' + original.id + '/collaboration']);
      expect(requests).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([device.id, original.id])(
    'checks the restored ID before offering setup (%s)',
    async (id) => {
      endpoints = [device, { ...device, id: original.id }];
      previewResponse.mockReturnValueOnce(ok({ ...preview(), recovery: { targets: [target] } }));
      statusResponse.mockReturnValueOnce(ok({ status: 'claimed', endpointId: id }));
      render(<RemotePage />);
      fireEvent.click(await screen.findByRole('radio', { name: /#854aa051/ }));
      fireEvent.click(button('核对恢复'));
      fireEvent.click(button('确认恢复并授权'));
      if (id === device.id) {
        expect(await screen.findByText('管理协作设置')).toBeVisible();
        expect(screen.getByText(/已为这台设备启用智能体协作/)).toBeVisible();
      } else {
        await screen.findByText(/电脑终端显示配对成功后/);
        expect(screen.queryByText('管理协作设置')).toBeNull();
      }
      fireEvent.click(button('完成'));
      expect(mockFetch.mock.calls.some(([url]) => url.endsWith('/collaboration'))).toBe(false);
    },
  );

  it.each([
    { ok: false, status: 404, json: async () => ({ code: 404 }) },
    ok({ status: 'approved', endpointId: device.id }),
    ok({ status: 'claimed', endpointId: original.id }),
  ])('leaves no shortcut on unavailable, malformed or missing devices (%#)', async (reply) => {
    endpoints = [device];
    statusResponse.mockReturnValueOnce(reply);
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '同意授权' }));
    await screen.findByText(/电脑终端显示配对成功后/);
    expect(screen.queryByText('管理协作设置')).toBeNull();
    expect(button('完成')).toBeEnabled();
    expect(decisionResponse).toHaveBeenCalledTimes(1);
  });

  it.each(['dismiss', 'account', 'expiry'])(
    'abandons an outstanding claim on %s',
    async (reason) => {
      const pending = deferred<unknown>();
      statusResponse.mockReturnValueOnce(pending.promise);
      const page = render(<RemotePage />);
      fireEvent.click(await screen.findByRole('button', { name: '同意授权' }));
      await waitFor(() => expect(statusResponse).toHaveBeenCalledTimes(1));
      const signal = statusResponse.mock.calls[0][2];
      if (reason === 'dismiss') fireEvent.click(button('完成'));
      if (reason === 'account') {
        mockAuth.user = { ...testUser, id: 'other' };
        page.rerender(<RemotePage />);
      }
      if (reason === 'expiry') {
        const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
        try {
          await act(async () => pending.resolve(ok({ status: 'claimed', endpointId: device.id })));
          await screen.findByText(/电脑终端显示配对成功后/);
        } finally {
          now.mockRestore();
        }
      } else {
        expect(signal.aborted).toBe(true);
        await act(async () => pending.resolve(ok({ status: 'claimed', endpointId: device.id })));
      }
      expect(screen.queryByText('管理协作设置')).toBeNull();
      expect(statusResponse).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps one-click approval for a new name without claiming another device', async () => {
    previewResponse.mockReturnValueOnce(
      ok({ ...preview(), recovery: { targets: [{ ...target, name: '家中电脑' }] } }),
    );
    render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/不支持恢复/)).toBeNull();
    expect(button('找回其他名称的设备')).toBeVisible();
    const collaboration = screen.getByRole('checkbox', { name: '启用智能体协作' });
    expect(collaboration).toBeChecked();
    expect(collaboration).toHaveAccessibleDescription(/按需读取最近 100 条对话.*忙时不插话/);
    fireEvent.click(button('同意授权'));
    await screen.findByText(/等待设备完成配对/);
    expect(decisionResponse).toHaveBeenCalledWith(
      { requestId, decision: 'approve', linkId, enableCollaboration: true },
      'POST',
    );
  });

  it('shows a declined collaboration choice only once the requested device is paired', async () => {
    endpoints = [device];
    statusResponse.mockReturnValueOnce(ok({ status: 'claimed', endpointId: device.id }));
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '启用智能体协作' }));
    fireEvent.click(button('同意授权'));
    expect(await screen.findByText(/这台设备的智能体协作已暂停/)).toBeVisible();
    expect(button('管理协作设置')).toBeVisible();
    expect(decisionResponse).toHaveBeenCalledWith(
      { requestId, decision: 'approve', linkId, enableCollaboration: false },
      'POST',
    );
  });

  it('keeps first pairing available when the connector cannot offer recovery', async () => {
    render(<RemotePage />);
    expect(await screen.findByText(/不支持恢复原设备/)).toBeVisible();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(button('同意授权')).toBeEnabled();
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it('never infers a replacement or another device from a normalized name match', async () => {
    previewResponse.mockReturnValueOnce(
      ok({
        ...preview(),
        name: 'MacBook Pro',
        recovery: { targets: [{ ...target, name: 'ＭＡＣＢＯＯＫ   pro' }] },
      }),
    );
    render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    expect(screen.getByText('发现同名设备')).toBeVisible();
    expect(radio(/#854aa051/)).not.toBeChecked();
    expect(radio(/这是另一台设备/)).not.toBeChecked();
    expect(screen.queryByRole('button', { name: '同意授权' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新增设备并授权' })).toBeNull();
    expect(button('核对恢复')).toBeDisabled();
    fireEvent.click(radio(/#854aa051/));
    fireEvent.click(radio(/这是另一台设备/));
    expect(radio(/#854aa051/)).not.toBeChecked();
    expect(decisionResponse).not.toHaveBeenCalled();
    fireEvent.click(button('新增设备并授权'));
    await screen.findByText(/等待设备完成配对/);
    expect(decisionResponse).toHaveBeenCalledWith(
      { requestId, decision: 'approve', linkId, createAnother: true, enableCollaboration: true },
      'POST',
    );
  });

  it.each([false, true])('can recover a renamed device even with a namesake (%s)', async (same) => {
    const renamed = { ...target, name: '家中电脑' };
    const targets = same ? [{ ...target, endpointId: original.id }, renamed] : [renamed];
    previewResponse.mockReturnValueOnce(ok({ ...preview(), recovery: { targets } }));
    render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    expect(screen.queryByText('家中电脑')).toBeNull();
    fireEvent.click(button('找回其他名称的设备'));
    expect(screen.queryByRole('button', { name: '同意授权' })).toBeNull();
    fireEvent.click(radio(/家中电脑/));
    fireEvent.click(button(same ? '只看同名设备' : '返回新设备授权'));
    fireEvent.click(button('找回其他名称的设备'));
    expect(button('核对恢复')).toBeDisabled();
    fireEvent.click(radio(/家中电脑/));
    fireEvent.click(button('核对恢复'));
    expect(screen.getByText('家中电脑')).toBeVisible();
    expect(decisionResponse).not.toHaveBeenCalled();
    fireEvent.click(button('确认恢复并授权'));
    await screen.findByText(/等待设备完成配对/);
    expect(decisionResponse).toHaveBeenCalledWith(
      {
        requestId,
        decision: 'approve',
        enableCollaboration: true,
        linkId,
        replace: { endpointId: device.id, revision: target.revision },
      },
      'POST',
    );
  });

  it('drops explicit creation on refresh and does not send it on denial', async () => {
    previewResponse.mockImplementation(() =>
      ok({ ...preview(), recovery: { targets: [{ ...target, online: true }] } }),
    );
    decisionResponse.mockReturnValueOnce(ok({ status: 'denied', confirmOnDevice: false }));
    render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    expect(radio(/#854aa051/)).toBeDisabled();
    fireEvent.click(radio(/这是另一台设备/));
    expect(button('新增设备并授权')).toBeEnabled();
    fireEvent.click(button('刷新设备状态'));
    await screen.findByLabelText('配对核对码');
    expect(radio(/这是另一台设备/)).not.toBeChecked();
    expect(button('核对恢复')).toBeDisabled();
    fireEvent.click(radio(/这是另一台设备/));
    fireEvent.click(button('拒绝'));
    await screen.findByText(/已拒绝这次配对请求/);
    expect(statusResponse).not.toHaveBeenCalled();
    expect(decisionResponse).toHaveBeenCalledWith({ requestId, decision: 'deny', linkId }, 'POST');
  });

  it.each([
    [target, { ...target, online: true }],
    [
      { ...target, matched: true },
      { ...target, endpointId: original.id, matched: true },
    ],
  ])('rejects an ambiguous recovery preview (%j, %j)', async (first, second) => {
    previewResponse.mockReturnValueOnce(
      ok({ ...preview(), recovery: { targets: [first, second] } }),
    );
    render(<RemotePage />);
    expect(await screen.findByText(/无法读取配对请求/)).toBeVisible();
    expect(screen.queryByLabelText('配对核对码')).toBeNull();
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it('requires a target, a separate scope acknowledgement and one final approval on a pairing link', async () => {
    const result = deferred<ReturnType<typeof ok>>();
    decisionResponse.mockReturnValueOnce(result.promise);
    previewResponse.mockReturnValueOnce(
      ok({
        ...preview(),
        workspaces: [],
        discovery: { excludedHarnesses: ['kimi-web'] },
        recovery: {
          targets: [
            { ...target, endpointId: original.id, online: true, lastSeenAt: null },
            { ...target, restricted: true },
          ],
        },
      }),
    );
    render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    expect(radio(/#854aa051/)).not.toBeChecked();
    expect(radio(/这是另一台设备/)).not.toBeChecked();
    expect(radio(/#aa8aad37/)).toBeDisabled();
    expect(screen.getByText(/暂无连接记录/)).toBeVisible();
    expect(screen.getByText(/离线 · 最近连接/)).toBeVisible();
    expect(button('核对恢复')).toBeDisabled();
    fireEvent.click(radio(/这是另一台设备/));
    fireEvent.click(radio(/#854aa051/));
    expect(radio(/这是另一台设备/)).not.toBeChecked();
    fireEvent.click(button('核对恢复'));
    const confirmation = within(screen.getByRole('dialog', { name: '恢复原设备' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '同意授权' })).toBeNull();
    expect(confirmation.getByText('#854aa051')).toBeVisible();
    expect(confirmation.getByText(/旧授权失效/)).toHaveTextContent(
      /旧会话绑定和项目单独设置将清除/,
    );
    expect(confirmation.getByRole('checkbox', { name: '启用智能体协作' })).toBeChecked();
    expect(confirmation.getByText('此设备上所有现有和新增项目')).toBeVisible();
    expect(confirmation.queryByText(/Kimi Code Web/)).toBeNull();
    expect(confirmation.getByText(testUser.email)).toBeVisible();
    expect(button('确认恢复并授权')).toBeDisabled();
    fireEvent.click(confirmation.getByRole('checkbox', { name: /我同意用以上范围/ }));
    fireEvent.click(confirmation.getByRole('button', { name: '返回' }));
    fireEvent.click(button('核对恢复'));
    expect(button('确认恢复并授权')).toBeDisabled();
    expect(decisionResponse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: '启用智能体协作' }));
    expect(button('确认恢复并授权')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /我同意用以上范围/ }));
    const approve = button('确认恢复并授权');
    fireEvent.click(approve);
    fireEvent.click(approve);
    expect(decisionResponse).toHaveBeenCalledTimes(1);
    expect(decisionResponse).toHaveBeenCalledWith(
      {
        requestId,
        linkId,
        decision: 'approve',
        enableCollaboration: false,
        replace: { endpointId: device.id, revision: target.revision, confirmScopeChange: true },
      },
      'POST',
    );
    result.resolve(ok({ status: 'approved', confirmOnDevice: false }));
    await screen.findByText(/等待设备完成配对/);
    expect(screen.queryByText(/这台设备的智能体协作已暂停/)).toBeNull();
  });

  it('discards the entire replacement flow when the signed-in account changes', async () => {
    previewResponse.mockReturnValueOnce(
      ok({ ...preview(), recovery: { targets: [{ ...target, matched: true, restricted: true }] } }),
    );
    const view = render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(button('确认恢复并授权')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /我同意用以上范围/ }));
    expect(button('确认恢复并授权')).toBeEnabled();
    mockAuth.user = { ...testUser, id: 'other', email: 'other@example.test' };
    view.rerender(<RemotePage />);
    await screen.findByText('配对设备');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('#854aa051')).toBeNull();
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it('limits a recovered identity to its offline match and preserves manual-code confirmation', async () => {
    window.history.replaceState({}, '', '/remote');
    const targets = [
      { ...target, name: '原电脑', matched: true, online: true },
      { ...target, endpointId: original.id },
    ];
    previewResponse
      .mockReturnValueOnce(ok({ ...preview(), recovery: { targets } }))
      .mockReturnValueOnce(
        ok({ ...preview(), recovery: { targets: [{ ...target, name: '原电脑', matched: true }] } }),
      );
    decisionResponse.mockReturnValueOnce(ok({ status: 'approved', confirmOnDevice: true }));
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '配对设备' }));
    await screen.findByText(/本站暂时没有可用的安装包/);
    fireEvent.change(screen.getByLabelText('六位码'), { target: { value: 'ABC234' } });
    fireEvent.click(button('查看请求'));
    await screen.findByLabelText('配对核对码');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: '同意授权' })).toBeNull();
    expect(screen.getByText('原电脑')).toBeVisible();
    expect(screen.queryByText('#aa8aad37')).toBeNull();
    expect(screen.getByText(/在线，暂不能恢复/)).toBeVisible();
    expect(button('确认恢复并授权')).toBeDisabled();
    fireEvent.click(button('刷新设备状态'));
    await screen.findByLabelText('配对核对码');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('#854aa051')).toBeVisible();
    expect(screen.queryByRole('checkbox', { name: /我同意用以上范围/ })).toBeNull();
    expect(screen.getByRole('checkbox', { name: '启用智能体协作' })).toBeChecked();
    expect(decisionResponse).not.toHaveBeenCalled();
    fireEvent.click(button('确认恢复并授权'));
    await screen.findByText(/核对账号并确认/);
    expect(decisionResponse).toHaveBeenCalledWith(
      {
        requestId,
        decision: 'approve',
        enableCollaboration: true,
        replace: { endpointId: device.id, revision: target.revision },
      },
      'POST',
    );
  });

  it('discards the stale selection on conflict and never includes a replacement in denial', async () => {
    previewResponse.mockImplementation(() => ok({ ...preview(), recovery: { targets: [target] } }));
    decisionResponse
      .mockReturnValueOnce({ ok: false, status: 409, json: async () => ({ code: 409 }) })
      .mockReturnValueOnce(ok({ status: 'denied', confirmOnDevice: false }));
    render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    fireEvent.click(radio(/#854aa051/));
    fireEvent.click(button('核对恢复'));
    fireEvent.click(button('确认恢复并授权'));
    await screen.findByText(/设备状态有变/);
    expect(screen.queryByRole('button', { name: '确认恢复并授权' })).toBeNull();
    fireEvent.click(button('重新查看请求'));
    await screen.findByLabelText('配对核对码');
    expect(radio(/#854aa051/)).not.toBeChecked();
    expect(decisionResponse).toHaveBeenCalledTimes(1);
    fireEvent.click(radio(/#854aa051/));
    fireEvent.click(button('拒绝'));
    await screen.findByText(/已拒绝这次配对请求/);
    expect(statusResponse).not.toHaveBeenCalled();
    expect(decisionResponse).toHaveBeenLastCalledWith(
      { requestId, decision: 'deny', linkId },
      'POST',
    );
  });

  it('rechecks expiry in the replacement confirmation after sleep', async () => {
    const pair = preview();
    previewResponse.mockReturnValueOnce(
      ok({ ...pair, recovery: { targets: [{ ...target, matched: true }] } }),
    );
    render(<RemotePage />);
    await screen.findByLabelText('配对核对码');
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(pair.expiresAt) + 1);
    try {
      fireEvent.click(button('确认恢复并授权'));
      expect(screen.getByText(/请求已过期/)).toBeVisible();
      expect(decisionResponse).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('shows the whole device scope and only the proposed clients before approval', async () => {
    previewResponse.mockReturnValueOnce(
      ok({ ...preview(), workspaces: [], discovery: { excludedHarnesses: ['kimi-web'] } }),
    );
    render(<RemotePage />);
    expect(await screen.findByText('此设备上所有现有和新增项目')).toBeVisible();
    expect(
      screen.getByText('Codex · Kimi Code Desktop · DeepSeek Harness · Claude Code · Antigravity'),
    ).toBeVisible();
    expect(screen.getByText(/一次性配置 Claude Code hooks/)).toBeVisible();
    expect(screen.queryByText(/Kimi Code Web/)).toBeNull();
    expect(decisionResponse).not.toHaveBeenCalled();
    fireEvent.click(button('同意授权'));
    expect(await screen.findByText(/DeepSeek Harness Desktop 一次，让插件生效/)).toBeVisible();
  });

  it('reviews both installations on the same pairing link without requesting approval implicitly', async () => {
    const pair = preview();
    pair.workspaces.push({
      ...pair.workspaces[0],
      installationId: '5072e299-3bd9-411d-94b1-c1c74eda17c7',
      workspaceId: '19954b10-4c2b-4e10-a287-c78c22cc8bbd',
      harness: 'Kimi Code Web',
      create: false,
    });
    previewResponse.mockReturnValueOnce(ok(pair));
    render(<RemotePage />);
    expect(await screen.findByLabelText('配对核对码')).toHaveTextContent('ABC234');
    expect(screen.getAllByText('本地项目')).toHaveLength(2);
    expect(screen.getByText('Codex').closest('li')).toHaveTextContent('可新建会话');
    expect(screen.getByText('Kimi Code Web').closest('li')).not.toHaveTextContent('可新建会话');
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it('opens an incoming pairing link once when the browser reuses an active remote tab', async () => {
    window.history.replaceState({}, '', '/remote');
    render(<RemotePage />);
    await screen.findByText('配对设备');
    window.history.replaceState({}, '', '/remote#connect=' + linkId);
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(await screen.findByLabelText('配对核对码')).toHaveTextContent('ABC234');
    expect(window.location.hash).toBe('');
    fireEvent.click(button('关闭对话框'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(previewResponse).toHaveBeenCalledTimes(1);
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it('previews only, then binds one user approval to the request and original link', async () => {
    const result = deferred<ReturnType<typeof ok>>();
    decisionResponse.mockReturnValueOnce(result.promise);
    render(<RemotePage />);
    expect(await screen.findByLabelText('配对核对码')).toHaveTextContent('ABC234');
    expect(screen.getByText('开发机')).toBeVisible();
    expect(screen.getByText('本地项目')).toBeVisible();
    expect(screen.getByText(testUser.email)).toBeVisible();
    expect(window.location.search + window.location.hash).toBe('?keep=1');
    expect(document.body.textContent).not.toContain(linkId);
    expect(document.body.textContent).not.toContain(requestId);
    expect(previewResponse).toHaveBeenCalledWith({ linkId }, 'POST');
    expect(decisionResponse).not.toHaveBeenCalled();
    fireEvent.click(button('同意授权'));
    expect(button('拒绝')).toBeDisabled();
    fireEvent.click(button('关闭对话框'));
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(decisionResponse).toHaveBeenCalledTimes(1);
    expect(decisionResponse).toHaveBeenCalledWith(
      { requestId, decision: 'approve', linkId, enableCollaboration: true },
      'POST',
    );
    result.resolve(ok({ status: 'approved', confirmOnDevice: false }));
    await screen.findByText(/等待设备完成配对/);
    expect(screen.queryByText(/让插件生效/)).toBeNull();
    expect(screen.queryByText(/核对账号并确认/)).toBeNull();
    fireEvent.click(button('完成'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('normalizes pasted codes, never derives a link from them and asks for terminal confirmation', async () => {
    window.history.replaceState({}, '', '/remote');
    decisionResponse.mockReturnValueOnce(ok({ status: 'approved', confirmOnDevice: true }));
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '配对设备' }));
    await screen.findByText(/本站暂时没有可用的安装包/);
    const input = screen.getByLabelText('六位码');
    fireEvent.change(input, { target: { value: 'ABC001' } });
    fireEvent.click(button('查看请求'));
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(previewResponse).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: ' aBc-234 ' } });
    fireEvent.click(button('查看请求'));
    await screen.findByLabelText('配对核对码');
    expect(previewResponse).toHaveBeenCalledWith({ userCode: 'ABC234' }, 'POST');
    fireEvent.click(screen.getByRole('checkbox', { name: '启用智能体协作' }));
    expect(decisionResponse).not.toHaveBeenCalled();
    fireEvent.click(button('同意授权'));
    expect(await screen.findByText(/核对账号并确认/)).toHaveTextContent(
      '#' + testUser.id.slice(0, 8),
    );
    expect(decisionResponse).toHaveBeenCalledWith(
      { requestId, decision: 'approve', enableCollaboration: false },
      'POST',
    );
    expect(statusResponse).toHaveBeenCalledWith({ requestId }, 'POST', expect.anything());
    expect(screen.queryByText('管理协作设置')).toBeNull();
  });

  it('submits denial only on an explicit click', async () => {
    decisionResponse.mockReturnValueOnce(ok({ status: 'denied', confirmOnDevice: false }));
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '拒绝' }));
    await screen.findByText(/已拒绝这次配对请求/);
    expect(statusResponse).not.toHaveBeenCalled();
    expect(decisionResponse).toHaveBeenCalledWith({ requestId, decision: 'deny', linkId }, 'POST');
  });

  it('discards the request when the verified account changes', async () => {
    const view = render(<RemotePage />);
    await screen.findByText('开发机');
    mockAuth.user = { ...testUser, id: 'other', email: 'other@example.test' };
    view.rerender(<RemotePage />);
    await screen.findByText('配对设备');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(previewResponse).toHaveBeenCalledTimes(1);
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it('refuses an expired preview and never posts a decision', async () => {
    previewResponse.mockReturnValueOnce(
      ok({ ...preview(), expiresAt: new Date(Date.now() - 1000).toISOString() }),
    );
    render(<RemotePage />);
    await screen.findByText(/请求已过期/);
    expect(screen.queryByRole('button', { name: '同意授权' })).toBeNull();
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it.each([404, 409])('clears stale approval controls after a %s decision', async (status) => {
    decisionResponse.mockReturnValueOnce({
      ok: false,
      status,
      json: async () => ({ code: status }),
    });
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '同意授权' }));
    await screen.findByText(/已过期或已处理/);
    expect(screen.queryByRole('button', { name: '同意授权' })).toBeNull();
    fireEvent.click(button('输入六位码'));
    await screen.findByText(/本站暂时没有可用的安装包/);
    expect(screen.getByLabelText('六位码')).toHaveValue('');
  });

  it('retries preview only after an unknown result', async () => {
    decisionResponse.mockRejectedValueOnce(new Error('offline'));
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '同意授权' }));
    await screen.findByText(/无法确认提交结果/);
    fireEvent.click(button('重新查看请求'));
    await screen.findByLabelText('配对核对码');
    expect(previewResponse).toHaveBeenCalledTimes(2);
    expect(decisionResponse).toHaveBeenCalledTimes(1);
  });

  it('rejects ambiguous pairing links before making an authorization request', async () => {
    window.history.replaceState({}, '', '/remote#connect=' + linkId + '&connect=extra');
    render(<RemotePage />);
    await screen.findByText(/配对信息无效/);
    expect(previewResponse).not.toHaveBeenCalled();
    expect(decisionResponse).not.toHaveBeenCalled();
  });

  it('discards a delayed preview after the dialog closes', async () => {
    const result = deferred<ReturnType<typeof ok>>();
    previewResponse.mockReturnValueOnce(result.promise);
    render(<RemotePage />);
    await waitFor(() => expect(previewResponse).toHaveBeenCalledTimes(1));
    fireEvent.click(button('关闭对话框'));
    await act(async () => {
      result.resolve(ok(preview()));
      await result.promise;
    });
    expect(screen.queryByText('开发机')).toBeNull();
    expect(decisionResponse).not.toHaveBeenCalled();
  });
});

it('confirms cloud removal and only accepts a device-initiated pairing', async () => {
  await open();
  fireEvent.click(button('清除云端会话'));
  expect(screen.getByText(/恢复同步需要重新配对/)).toBeInTheDocument();
  fireEvent.click(button('确认清除'));
  fireEvent.click(await screen.findByRole('button', { name: '配对设备' }));
  await screen.findByText(/本站暂时没有可用的安装包/);
  expect(screen.getByLabelText('六位码')).toBeVisible();
  expect(screen.queryByText(/旧版 Connector|生成配对码|--legacy/)).toBeNull();
  expect(mockFetch.mock.calls.some(([url]) => String(url).endsWith('/pairings'))).toBe(false);
  fireEvent.click(button('关闭对话框'));
});

const releaseUrl = window.location.origin + '/connector/windows-x64/rust-release.json';
const windowsBuild = {
  schema: 1,
  platform: 'win32-x64',
  version: '12.3.0',
  bytes: 120000000,
  sha256: 'a1'.repeat(32),
  signature: 'A'.repeat(86) + '==',
  url: 'https://unrelated.invalid/payload',
};

describe('Windows 安装包', () => {
  it('only checks when pairing and pins the Web build without credentials or pairing codes', async () => {
    endpoints = [];
    const writeText = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error());
    const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      render(<RemotePage />);
      const pair = await screen.findByRole('button', { name: '配对设备' });
      expect(mockFetch.mock.calls.some(([url]) => url === releaseUrl)).toBe(false);
      const next = mockFetch.getMockImplementation()!;
      const read = jest
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(JSON.stringify(windowsBuild)),
        })
        .mockResolvedValueOnce({ done: true });
      mockFetch.mockImplementation((url: string, init: RequestInit) =>
        url === releaseUrl ? { ok: true, body: { getReader: () => ({ read }) } } : next(url, init),
      );
      fireEvent.click(pair);
      expect(await screen.findByText('x64 · v12.3.0')).toBeVisible();
      expect(screen.getByText(/沿用本机保存的有效配对/)).toBeVisible();
      expect(screen.queryByText(/Node 版|先卸载旧版/)).toBeNull();
      const options = mockFetch.mock.calls.find(([url]) => url === releaseUrl)![1];
      expect(options).toMatchObject({
        mode: 'same-origin',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
      });
      expect(options.headers).toBeUndefined();
      fireEvent.click(button('复制安装命令'));
      await screen.findByText(/已复制安装命令/);
      const command: string = writeText.mock.calls[0][0];
      expect(command).toContain(
        window.location.origin + '/connector/windows-x64/chamber-connector-12.3.0.exe',
      );
      expect(command).toContain('AllowAutoRedirect=$false');
      expect(command).toContain('MaxResponseContentBufferSize=120000000');
      expect(command).toContain('$data.Length -ne 120000000');
      expect(command).toContain('AgentChamber\\downloads\\12.3.0');
      expect(command).toContain(
        "Get-FileHash -InputStream $file -Algorithm SHA256).Hash -ne '" + windowsBuild.sha256 + "'",
      );
      expect(command).toContain(
        "& $exe install --server '" + new URL(API_ROOT, window.location.origin).origin + "'",
      );
      expect(command.indexOf('SHA-256 校验失败')).toBeLessThan(command.indexOf('& $exe install'));
      expect(command).not.toMatch(
        /[\r\n]|--legacy|test-access|unrelated|--workspace|--harness|\biex\b|Invoke-Expression/i,
      );
      const preview = screen.getByText(/& \$exe install/, { selector: 'pre' });
      expect(preview).not.toBeVisible();
      expect(preview.textContent).toBe(command);
      fireEvent.click(screen.getByText(/高级设置 · 限制客户端/));
      fireEvent.click(screen.getByRole('switch', { name: '仅授权指定目录' }));
      fireEvent.change(screen.getByRole('combobox', { name: /连接的客户端/ }), {
        target: { value: 'codex,kimi-web' },
      });
      fireEvent.click(button('复制安装命令'));
      await screen.findByText(/手动复制/);
      expect(preview).toBeVisible();
      expect(preview).toHaveTextContent(
        '--workspace (Read-Host \'项目绝对路径\') --harness "codex,kimi-web"',
      );
      expect(writeText).toHaveBeenLastCalledWith(preview.textContent);
      fireEvent.click(screen.getByText(/检查连接和升级/));
      const manage = screen.getByRole('combobox', { name: 'PowerShell 管理命令' });
      for (const action of ['status', 'update --check', 'update']) {
        fireEvent.change(manage, { target: { value: action } });
        fireEvent.click(button('复制管理命令'));
        await screen.findByText('已复制 ' + action + ' 命令。');
        expect(writeText).toHaveBeenLastCalledWith(
          '& "$env:LOCALAPPDATA\\AgentChamber\\remote-connector\\bin\\chamber-connector.exe" ' +
            action,
        );
      }
      expect(mockFetch.mock.calls.filter(([url]) => url === releaseUrl)).toHaveLength(1);
      expect(decisionResponse).not.toHaveBeenCalled();
    } finally {
      if (previous) Object.defineProperty(navigator, 'clipboard', previous);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('keeps code pairing available while loading and aborts when closed', async () => {
    endpoints = [];
    render(<RemotePage />);
    const pair = await screen.findByRole('button', { name: '配对设备' });
    mockFetch.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(pair);
    expect(screen.getByLabelText('六位码')).toBeVisible();
    expect(screen.queryByText('复制安装命令')).toBeNull();
    const signal = mockFetch.mock.calls.find(([url]) => url === releaseUrl)![1].signal;
    fireEvent.click(button('关闭对话框'));
    expect(signal.aborted).toBe(true);
  });

  it('rejects an oversized stream even without a content length and keeps the offline command', async () => {
    endpoints = [];
    render(<RemotePage />);
    const pair = await screen.findByRole('button', { name: '配对设备' });
    const cancel = jest.fn().mockResolvedValue(undefined);
    const read = jest.fn().mockResolvedValue({ done: false, value: new Uint8Array(10000) });
    mockFetch.mockResolvedValueOnce({ ok: true, body: { getReader: () => ({ read, cancel }) } });
    fireEvent.click(pair);
    expect(await screen.findByText(/本站暂时没有可用的安装包/)).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalled();
    expect(screen.getByText(/^\.\\chamber-connector.exe install/)).toBeVisible();
  });

  it('separates the API origin from Web download and omits redundant flags', () => {
    const web = 'https://web.example.org';
    const release = connectorRelease(windowsBuild, 'windows')!;
    const split = installerOrigins(web, 'http://[::1]:8080/api')!;
    const command = windowsInstallCommand(split, release, '');
    expect(command).toContain('https://web.example.org/connector/windows-x64/');
    expect(command).toContain(
      "--server 'http://[::1]:8080' --web-origin 'https://web.example.org'",
    );
    expect(windowsInstallCommand(installerOrigins(web, '/api')!, release, '')).not.toContain(
      '--web-origin',
    );
    for (const origin of [
      'http://remote.invalid',
      'https://user@host',
      "https://a';bad",
      'file:///c',
    ]) {
      expect(installerOrigins(origin, '/api')).toBeNull();
      expect(installerOrigins(web, origin)).toBeNull();
    }
  });

  it.each([
    { schema: 2 },
    { platform: 'win32-arm64' },
    { version: '1.0.0; bad' },
    { version: '0.02.1' },
    { version: '1.2.9007199254740992' },
    { sha256: 'A'.repeat(64) },
    { signature: 'invalid' },
    { bytes: 0 },
    { bytes: 1.5 },
    { bytes: 150 * 1024 * 1024 + 1 },
  ])('rejects malformed release fields %j', (fields) => {
    expect(connectorRelease({ ...windowsBuild, ...fields }, 'windows')).toBeNull();
  });
});

it('offers only supported installations and copies a single PowerShell harness argument', async () => {
  endpoints = [];
  const writeText = jest.fn().mockResolvedValue(undefined);
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '配对设备' }));
    expect(await screen.findByText(/本站暂时没有可用的安装包/)).toBeVisible();
    expect(screen.getByText(/无需预先打开客户端即可查看支持的本地历史/)).toHaveTextContent(
      /尝试复用或启动原生服务。旧版连接器/,
    );
    expect(screen.queryByText(/请保持 Desktop/)).toBeNull();
    fireEvent.click(screen.getByText(/高级设置 · 限制客户端/));
    const select = screen.getByRole('combobox', { name: /连接的客户端/ }) as HTMLSelectElement;
    expect(select).toHaveValue('all');
    fireEvent.change(select, { target: { value: 'kimi-web' } });
    expect(screen.getByText(/install --server/, { selector: 'pre' })).toHaveTextContent(
      /--harness "kimi-web"$/,
    );
    fireEvent.change(select, { target: { value: 'all' } });
    fireEvent.click(screen.getByRole('switch', { name: '仅授权指定目录' }));
    const choices = [
      'kimi-desktop',
      'kimi-web',
      'codex,kimi-desktop',
      'codex,kimi-web',
      'deepseek-harness',
      'claude-code',
      'antigravity',
    ];
    expect(select).toHaveValue('codex');
    expect(Array.from(select.options, (o) => o.value)).toEqual(['codex', ...choices]);
    for (const value of choices) {
      fireEvent.change(select, { target: { value } });
      expect(screen.queryByText(/已复制安装命令/)).toBeNull();
      if (value === 'deepseek-harness') {
        expect(screen.getByText(/DeepSeek Harness Desktop 一次，让插件生效/)).toBeVisible();
        expect(screen.queryByText(/无法接管终端 TUI/)).toBeNull();
      } else if (value === 'claude-code') {
        expect(screen.getByText(/一次性配置 Claude Code hooks/)).toBeVisible();
        expect(screen.queryByText(/无法接管终端 TUI/)).toBeNull();
      } else if (value === 'antigravity') {
        expect(screen.getByText(/Windows 和 macOS 上的 Antigravity Desktop/)).toBeVisible();
        expect(screen.getByText(/antigravity-manifest --allow-create/)).toBeVisible();
        expect(screen.queryByText(/一次性配置 Claude Code hooks/)).toBeNull();
      } else expect(screen.getByText(/无法接管终端 TUI/)).toBeVisible();
      if (!value.includes('codex'))
        expect(screen.queryByText(/CODEX_APP_SERVER_WS_URL/)).toBeNull();
      fireEvent.click(button('复制安装命令'));
      await screen.findByText(/已复制安装命令/);
      const command =
        '.\\chamber-connector.exe install --server ' +
        new URL(API_ROOT, window.location.origin).origin +
        ' --name "我的电脑" --workspace "D:\\项目目录" --harness "' +
        value +
        '"';
      expect(screen.getByText(command, { selector: 'pre' })).toBeVisible();
      expect(writeText).toHaveBeenLastCalledWith(command);
    }
    expect(previewResponse).not.toHaveBeenCalled();
    expect(decisionResponse).not.toHaveBeenCalled();
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('copies only the install command and does not treat unrelated devices as pairing confirmation', async () => {
  endpoints = [];
  const writeText = jest
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('denied'));
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '配对设备' }));
    fireEvent.click(await screen.findByRole('button', { name: '复制安装命令' }));
    await screen.findByText(/已复制安装命令/);
    expect(writeText).toHaveBeenCalledWith(
      '.\\chamber-connector.exe install --server ' +
        new URL(API_ROOT, window.location.origin).origin,
    );
    fireEvent.click(button('复制安装命令'));
    await screen.findByText(/手动复制/);
    endpoints = [device, { ...device, id: original.id }];
    fireEvent(window, new Event('online'));
    await screen.findByRole('button', { name: '设备 · 2', hidden: true });
    expect(screen.queryByText('管理协作设置')).toBeNull();
    expect(screen.queryByText(/配对完成|检测到新设备/)).toBeNull();
    fireEvent.click(button('关闭对话框'));
    fireEvent.click(await screen.findByRole('button', { name: '设备 · 2' }));
    const management = within(screen.getByRole('dialog'));
    expect(management.getByText('#' + device.id.slice(0, 8))).toBeVisible();
    expect(management.getByText('#' + original.id.slice(0, 8))).toBeVisible();
  } finally {
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it.each([
  ['断开并撤销', '/endpoints/' + device.id + '/revoke'],
  ['撤销全部授权', '/revoke-all'],
])('requires confirmation before %s', async (name, path) => {
  await open();
  fireEvent.click(button(/设备 · 1/));
  if (name === '断开并撤销') {
    fireEvent.click(button('管理设备 主机 #854aa051'));
    fireEvent.click(button('更多设备操作'));
  }
  fireEvent.click(button(name));
  expect(screen.getByText(/撤权不会清除云端记录/)).toBeVisible();
  fireEvent.click(button('确认撤销'));
  await screen.findByText('配对设备');
  expect(mockFetch).toHaveBeenCalledWith(
    API_ROOT + '/remote' + path,
    expect.objectContaining({ method: 'POST', body: '{}' }),
  );
  expect(screen.queryByText('进度')).toBeNull();
});

it('uses only declared delivery routes and requires matching evidence for steering', () => {
  expect(sendLabel({ ...original, phase: 'idle', turnId: null })).toBe('发送');
  expect(sendLabel({ ...original, phase: 'input' })).toBe('');
  expect(
    sendLabel({ ...original, capabilities: { ...original.capabilities, busySend: 'queue' } }),
  ).toBe('下一轮排队');
  expect(
    sendLabel({ ...original, capabilities: { ...original.capabilities, busySend: 'native' } }),
  ).toBe('原生发送');
  expect(
    sendLabel({ ...original, capabilities: { ...original.capabilities, busySend: 'none' } }),
  ).toBe('');
  expect(
    receiptLabel({
      endpointId: device.id,
      request: {
        commandId: 'c',
        sessionId: session.id,
        expectedRuntimeId: session.runtimeId,
        action: { kind: 'send', mode: 'steer', expectedTurnId: 't1', text: 'x' },
      },
      result: { commandId: 'c', state: 'applied', delivery: 'steer', turnId: 't2' },
    }),
  ).toContain('落点待确认');
  expect(
    receiptLabel({
      endpointId: device.id,
      request: {
        commandId: 'c',
        sessionId: session.id,
        expectedRuntimeId: session.runtimeId,
        action: { kind: 'send', mode: 'steer', expectedTurnId: 't1', text: 'x' },
      },
      result: { commandId: 'c', state: 'rejected', reason: 'stale_turn' },
    }),
  ).toContain('消息未发送');
  const page = { session, nextCursor: 'p', messages: [msg] };
  const newer = { ...msg, text: '完成' };
  expect(mergeSnapshot(page, { ...page, messages: [newer] }).messages).toEqual([newer]);
});

const controls = {
  model: 'codex-main',
  effort: 'medium',
  compact: true,
  usage: { used: 64000, limit: 128000, total: 219000, at },
  models: [
    { id: 'codex-main', efforts: ['medium', 'high'] },
    { id: 'mini', efforts: ['low'] },
  ],
};
const media = { images: true, files: true, fetch: true };
const picture = {
  id: '854aa051-0e3e-49d0-8abd-e642f0753573',
  kind: 'image' as const,
  name: '测试.png',
  mime: 'image/png',
  size: 1,
  status: 'ready' as const,
};
const uploadPath = '/sessions/' + original.id + '/attachments';
const screenshot = () => new File(['x'], picture.name, { type: picture.mime });
function enableControls() {
  session = {
    ...original,
    phase: 'idle',
    turnId: null,
    capabilities: {
      ...original.capabilities,
      controls: { ...controls, accessModes: ['readOnly', 'dangerFullAccess'] },
      media,
    },
  };
  setAccess({ sandbox: 'dangerFullAccess', approval: 'never' });
}
function intercept(read: (path: string, init: RequestInit) => unknown) {
  const originalFetch = mockFetch.getMockImplementation()!;
  mockFetch.mockImplementation(
    async (url: string, init: RequestInit) =>
      read(url.slice((API_ROOT + '/remote').length), init) ?? originalFetch(url, init),
  );
}

function catalogue(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...session,
    id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
    title: '目录项 ' + (i + 1),
    updatedAt: new Date(Date.parse(at) + (count - i) * 1000).toISOString(),
  }));
}

it('binds an owned Agent and shares only selected states without ever opening the session', async () => {
  const original = mockFetch.getMockImplementation()!;
  const writes: unknown[] = [];
  mockFetch.mockImplementation((url: string, init: RequestInit) => {
    if (url.includes('/agents?'))
      return ok({
        items: [
          { id: linkId, name: '目标', ownerId: testUser.id, status: 'active' },
          { id: requestId, name: '协作者', ownerId: testUser.id, status: 'active' },
          { id: device.id, name: '其他人名下', ownerId: 'other', status: 'active' },
        ],
        total: 3,
      });
    if (url.endsWith('/binding')) {
      if (!init.body) return ok({ version: null, agentId: null, primary: false, readerIds: [] });
      const change = JSON.parse(String(init.body));
      writes.push(change);
      return ok({ ...change, version: session.id });
    }
    return original(url, init);
  });
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '更多会话操作' }));
  fireEvent.click(button('会话协作'));
  const select = await screen.findByLabelText('绑定我的智能体');
  expect(screen.getByText(/解绑后将恢复继承/)).toBeVisible();
  expect(select).not.toHaveTextContent('其他人名下');
  fireEvent.change(select, { target: { value: linkId } });
  fireEvent.click(screen.getByLabelText('设为主会话'));
  const reader = await screen.findByRole('checkbox', { name: /协作者/ });
  expect(screen.queryByRole('checkbox', { name: /其他人名下|目标/ })).toBeNull();
  expect(screen.getByText(/仅可选择你名下/)).toBeVisible();
  expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/agents/directory'))).toBe(
    false,
  );
  expect(reader).not.toBeChecked();
  fireEvent.click(reader);
  fireEvent.click(button('保存设置'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toEqual([
    { version: null, agentId: linkId, primary: true, readerIds: [requestId] },
  ]);
  expect(requests).toEqual([]);
});

async function openBindingEditor(initial: SessionBinding) {
  const fetch = mockFetch.getMockImplementation()!;
  const writes: SessionBinding[] = [];
  mockFetch.mockImplementation((url: string, init: RequestInit) => {
    if (url.includes('/agents?'))
      return ok({
        items: [linkId, device.id, requestId].map((id) => ({
          id,
          name: id === requestId ? '协作者' : '我的 Agent',
          ownerId: testUser.id,
          status: 'active',
        })),
        total: 3,
      });
    if (url.endsWith('/binding')) {
      if (!init.body) return ok(initial);
      const change = JSON.parse(String(init.body));
      writes.push(change);
      return ok({ ...change, version: session.id });
    }
    return fetch(url, init);
  });
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '更多会话操作' }));
  fireEvent.click(button('会话协作'));
  await screen.findByLabelText('绑定我的智能体');
  return { writes };
}

it('allows a redacted binding to be explicitly cleared without inheriting device defaults on open', async () => {
  const stale = { version: original.id, agentId: null, primary: false, readerIds: [] };
  const { writes } = await openBindingEditor(stale);
  expect(screen.getByText(/原绑定已停止共享/)).toBeVisible();
  expect(writes).toEqual([]);
  fireEvent.click(button('解除绑定'));
  await waitFor(() => expect(writes).toEqual([stale]));
});

const sharedBinding: SessionBinding = {
  version: original.id,
  agentId: linkId,
  primary: false,
  readerIds: [requestId],
};

it('explains Kimi reminder routing without preselecting allowances or opening the session', async () => {
  setKimiFixture('yolo', 'queue');
  const { writes } = await openBindingEditor(sharedBinding);
  fireEvent.click(button(/设置协作权限 协作者/));
  fireEvent.click(screen.getByRole('switch', { name: '接收提醒和直发消息' }));
  expect(screen.getByRole('switch', { name: '允许忙时提醒' })).not.toBeChecked();
  expect(screen.queryByRole('switch', { name: '允许忙时插话' })).toBeNull();
  expect(screen.getByText(/忙时提醒将进入原生队列/)).toBeVisible();
  expect(screen.getByText(/Kimi yolo，操作可能跳过审批/)).toBeVisible();
  expect(button('应用权限')).toBeDisabled();
  expect(writes).toEqual([]);
  expect(requests).toEqual([]);
});

it('limits activity, messages and reminders per reader and sends only the chosen topic IDs on save', async () => {
  setAccess({ sandbox: 'dangerFullAccess', approval: 'never' });
  const { writes } = await openBindingEditor(sharedBinding);
  const toggle = (name: string) => screen.getByRole('switch', { name });
  fireEvent.click(button(/设置协作权限 协作者/));
  expect(toggle('查看活动摘要')).not.toBeChecked();
  expect(toggle('接收提醒和直发消息')).not.toBeChecked();
  expect(screen.queryByRole('switch', { name: '允许空闲唤醒' })).toBeNull();
  const limit = screen.getByLabelText('可读取最近消息条数');
  expect(limit).toHaveValue('0');
  for (const value of ['', '-1', '1.5', '101']) {
    fireEvent.change(limit, { target: { value } });
    expect(button('应用权限')).toBeDisabled();
  }
  fireEvent.change(limit, { target: { value: '100' } });
  fireEvent.click(toggle('查看活动摘要'));
  fireEvent.click(toggle('接收提醒和直发消息'));
  expect(screen.getByText(/上次同步为完全访问/)).toBeInTheDocument();
  fireEvent.click(toggle('允许空闲唤醒'));
  fireEvent.click(toggle('允许忙时插话'));
  fireEvent.click(toggle('接收提醒和直发消息'));
  fireEvent.click(toggle('接收提醒和直发消息'));
  expect(toggle('允许空闲唤醒')).not.toBeChecked();
  expect(toggle('允许忙时插话')).not.toBeChecked();
  fireEvent.click(toggle('允许空闲唤醒'));
  expect(screen.getByText(/直发消息会带正文/)).toBeVisible();
  expect(screen.getByText(/填写后仅允许指定话题提醒/)).toBeVisible();
  const topics = screen.getByLabelText('允许提醒的话题');
  for (const value of [
    ',',
    'https://example.test/users/' + linkId,
    catalogue(11)
      .map((x) => x.id)
      .join('\n'),
  ]) {
    fireEvent.change(topics, { target: { value } });
    expect(button('应用权限')).toBeDisabled();
  }
  const href = 'https://example.test/topics/' + device.id.toUpperCase() + '?message=' + requestId;
  fireEvent.change(topics, { target: { value: [href, device.id, linkId].join('\n') } });
  fireEvent.click(button('应用权限'));
  expect(writes).toEqual([]);
  fireEvent.click(toggle('暂停提醒和直发消息'));
  fireEvent.click(button('保存设置'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toEqual([
    {
      ...sharedBinding,
      paused: true,
      permissions: [
        {
          readerId: requestId,
          activity: true,
          messageLimit: 100,
          notify: true,
          wake: true,
          steer: false,
          topicIds: [device.id, linkId],
        },
      ],
    },
  ]);
  expect(requests).toEqual([]);
});

it.each(['directory', 'selected', 'rebind'])(
  'discards old permissions on %s changes',
  async (source) => {
    const { writes } = await openBindingEditor({
      ...sharedBinding,
      paused: true,
      primary: true,
      permissions: [
        {
          readerId: requestId,
          activity: true,
          messageLimit: 1,
          notify: true,
          wake: true,
          steer: true,
          topicIds: [device.id],
        },
      ],
    });
    if (source === 'rebind') {
      fireEvent.change(screen.getByLabelText('绑定我的智能体'), { target: { value: device.id } });
      expect(screen.getByRole('switch', { name: '暂停提醒和直发消息' })).not.toBeChecked();
    } else {
      const reader = screen.getByRole('checkbox', { name: /协作者/ });
      fireEvent.click(source === 'directory' ? reader : button(/移除共享对象/));
      fireEvent.click(reader);
      expect(screen.getByText('仅状态')).toBeInTheDocument();
    }
    fireEvent.click(button('保存设置'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes).toEqual([
      source === 'rebind'
        ? { version: original.id, agentId: device.id, primary: false, readerIds: [] }
        : { ...sharedBinding, paused: true, primary: true, permissions: [] },
    ]);
    expect(requests).toEqual([]);
  },
);

describe('device and Harness directory', () => {
  const kimi = {
    ...workspace,
    harness: 'kimi-desktop',
    installationId: 'k',
    workspaceId: 'kp',
    label: '知识整理',
  };
  const sameName = { ...device, id: linkId, online: false };
  const clientSessions = (n: number) =>
    catalogue(n).map((s, i) => ({
      ...s,
      id: '11111111' + s.id.slice(8),
      installationId: kimi.installationId,
      workspaceId: kimi.workspaceId,
      title: '笔记 ' + (i + 1),
    }));
  const search = (value: string) =>
    fireEvent.change(screen.getByLabelText('查找会话、工作区或设备'), { target: { value } });
  const list = () => within(screen.getByRole('region', { name: '会话列表' }));
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('folds the desktop directory without reopening the thread, persisting only layout per owner', async () => {
    const view = await open();
    const input = screen.getByLabelText('消息');
    const scroll = screen.getByRole('region', { name: '会话列表' });
    fireEvent.change(input, { target: { value: '仅本页草稿' } });
    search('原会话');
    scroll.scrollTop = 81;
    fireEvent.click(button('收起会话列表'));
    expect(button('展开会话列表')).toHaveAttribute('aria-expanded', 'false');
    expect(scroll).not.toBeVisible();
    expect(screen.getByLabelText('消息')).toBe(input);
    expect(input).toHaveValue('仅本页草稿');
    expect(localStorage.getItem('chamber.remote.sidebar.v1.' + testUser.id)).toBe('collapsed');
    expect(JSON.stringify(localStorage)).not.toMatch(/原会话|仅本页草稿/);
    fireEvent.click(button('展开会话列表'));
    expect(scroll).toBeVisible();
    expect(scroll.scrollTop).toBe(81);
    expect(screen.getByLabelText('查找会话、工作区或设备')).toHaveValue('原会话');
    expect(list().getByText('原会话')).toBeVisible();
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
    fireEvent.click(button('收起会话列表'));
    view.unmount();
    await open();
    expect(button('展开会话列表')).toBeVisible();
  });

  it('keeps the compact desktop editor safe during IME composition and native steering', async () => {
    session = { ...original, capabilities: { ...original.capabilities, media } };
    await open();
    const editor = screen.getByLabelText('消息');
    expect(editor).toHaveAttribute('rows', '1');
    for (const action of ['添加附件', '本轮插话', '停止本轮']) {
      expect(editor.parentElement).toContainElement(button(action));
    }
    fireEvent.change(editor, { target: { value: '输入法' } });
    for (const key of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true, ...key });
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests).toHaveLength(1);
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
    expect(screen.getByRole('dialog', { name: '无法确认原生权限' })).toBeVisible();
    expect(requests).toHaveLength(1);
  });

  it('creates DeepSeek sessions with native permissions only', async () => {
    const dsh = { ...workspace, harness: 'deepseek-harness', installationId: 'dsh' };
    endpoints = [{ ...device, workspaces: [dsh] }];
    session = { ...original, installationId: dsh.installationId };
    render(<RemotePage />);
    fireEvent.click(
      await screen.findByRole('button', { name: '在 主机 的 DeepSeek Harness 新建会话' }),
    );
    expect(screen.getByText(/跟随 DeepSeek Harness 的原生设置/)).toBeVisible();
    expect(screen.queryByLabelText('初始权限')).toBeNull();
    fireEvent.click(button('创建会话'));
    await screen.findByText('进度');
    expect(requests.map((r) => r.action)).toEqual([
      { kind: 'create', installationId: 'dsh', workspaceId: 'work' },
    ]);
  });

  it('finds a DeepSeek session and confirms a native busy send against its original runtime', async () => {
    const dsh = { ...workspace, harness: 'deepseek-harness', installationId: 'dsh' };
    endpoints = [{ ...device, workspaces: [dsh] }];
    session = {
      ...original,
      installationId: dsh.installationId,
      runtimeId: 'dsh-host',
      capabilities: {
        ...original.capabilities,
        busySend: 'native',
        access: { sandbox: 'unknown', approval: 'unknown' },
      },
    };
    render(<RemotePage />);
    expect(await screen.findByRole('button', { name: /^DeepSeek Harness/ })).toBeVisible();
    search('deepseek-harness 原会话');
    fireEvent.click(button(/原会话/));
    await screen.findByText('进度');
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '继续' } });
    fireEvent.click(button('原生发送'));
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
    fireEvent.click(button('确认发送'));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]).toMatchObject({
      sessionId: session.id,
      expectedRuntimeId: 'dsh-host',
      action: {
        kind: 'send',
        mode: 'auto',
        expectedTurnId: 't1',
        text: '继续',
        confirmUnknownAccess: true,
      },
    });
  });

  it('shows each client once per device, including folded counts, with independent incremental expansion', async () => {
    const extra = { ...workspace, harness: 'codex', workspaceId: 'second', label: '第二项目' };
    endpoints = [{ ...device, workspaces: [workspace, extra, kimi] }, sameName];
    const codex = catalogue(25);
    const data = [
      ...codex.slice(1),
      { ...codex[0], workspaceId: 'second', phase: 'approval' },
      ...clientSessions(7),
      { ...session, endpointId: linkId, title: '旧电脑的任务' },
    ];
    intercept((p) => (p === '/sessions?recovery=1' ? ok(data) : undefined));
    render(<RemotePage />);
    const host = await screen.findByRole('region', { name: '主机 #854aa051' });
    const other = within(screen.getByRole('region', { name: '主机 #0d171a22' }));
    expect(screen.queryByRole('button', { name: /设备视图|最近会话/ })).toBeNull();
    expect(within(host).getAllByRole('region')).toHaveLength(2);
    expect(within(host).getAllByLabelText('更多会话操作')).toHaveLength(6);
    expect(within(host).getByRole('button', { name: /目录项 1 / })).toHaveTextContent('第二项目');
    expect(other.getByRole('button', { name: /旧电脑的任务/ })).toHaveTextContent('离线');
    expect(other.queryByText(/执行中/)).toBeNull();
    expect(other.queryByRole('button', { name: /新建会话/ })).toBeNull();
    fireEvent.click(button(/再显示 20 条/));
    expect(within(host).getAllByLabelText('更多会话操作')).toHaveLength(26);
    fireEvent.click(button('查看其余 2 条'));
    expect(button(/目录项 25/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /笔记 4/ })).toBeNull();
    fireEvent.click(button('收起更多会话'));
    const group = within(host).getByRole('button', { name: /^Codex/ });
    fireEvent.click(group);
    expect(group).toHaveTextContent('24 执行中');
    expect(group).toHaveTextContent('1 待处理');
    const parent = within(host).getByRole('button', { name: /^主机/ });
    fireEvent.click(parent);
    expect(parent).toHaveTextContent('31 执行中');
    expect(parent).toHaveTextContent('1 待处理');
    expect(requests).toEqual([]);
  });

  it('keeps preview and search order while updating live rows and appending discoveries', async () => {
    const [one, two, three, four] = catalogue(4);
    const latest = '2026-10-30T04:00:00.000Z';
    session = { ...one, updatedAt: two.updatedAt };
    let rows = [two, three, session, { ...four, updatedAt: latest }];
    intercept((p) => (p === '/sessions?recovery=1' ? ok(rows) : undefined));
    render(<RemotePage />);
    const host = await screen.findByRole('region', { name: '会话列表' });
    const ids = () =>
      Array.from(host.querySelectorAll('[data-session-id]'), (el) =>
        el.getAttribute('data-session-id'),
      );
    expect(ids()).toEqual([four.id, one.id, two.id]);
    fireEvent.click(button(/目录项 1/));
    await screen.findByText('进度');

    session = { ...session, title: '目录项 1 已更新', phase: 'input', updatedAt: latest };
    const discovered = { ...original, updatedAt: latest };
    rows = [discovered, { ...three, updatedAt: latest }, session, two, four];
    fireEvent(window, new Event('online'));
    const selected = await within(host).findByRole('button', { name: /目录项 1 已更新/ });
    expect(selected).toHaveAttribute('aria-current', 'true');
    expect(selected).toHaveTextContent('待回答');
    expect(selected.querySelector('time')).toHaveAttribute('datetime', latest);
    expect(ids()).toEqual([four.id, one.id, two.id]);
    fireEvent.click(button('查看其余 2 条'));
    expect(ids()).toEqual([four.id, one.id, two.id, three.id, discovered.id]);

    search('目录项');
    rows = [{ ...two, updatedAt: '2026-10-30T05:00:00.000Z' }, session, three, discovered];
    fireEvent.click(button('刷新会话'));
    await waitFor(() => expect(ids()).toEqual([one.id, two.id, three.id]));
    search('');
    expect(ids()).toEqual([one.id, two.id, three.id, discovered.id]);
    expect(requests).toMatchObject([{ sessionId: one.id, action: { kind: 'open' } }]);
  });

  it('opens session actions independently of reading or starting a session', async () => {
    render(<RemotePage />);
    const more = await screen.findByRole('button', { name: '更多会话操作' });
    fireEvent.click(more);
    expect(button('会话协作')).toBeVisible();
    expect(screen.queryByRole('button', { name: '重命名会话' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(more).toHaveFocus();
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    fireEvent.pointerDown(screen.getByRole('searchbox'));
    expect(screen.queryByRole('button', { name: '会话协作' })).toBeNull();
    expect(requests).toEqual([]);
  });

  it('uses local app icons for known clients and keeps names usable if an icon fails', async () => {
    endpoints = [
      {
        ...device,
        workspaces: [
          workspace,
          kimi,
          { ...workspace, installationId: 'dsh', harness: 'deepseek-harness', workspaceId: 'dsh' },
          { ...workspace, installationId: 'claude', harness: 'Claude Code', workspaceId: 'claude' },
          { ...agWorkspace, installationId: 'agy', workspaceId: 'agy' },
          { ...workspace, installationId: 'future', harness: 'Other', workspaceId: 'future' },
        ],
      },
    ];
    intercept((p) =>
      p === '/sessions?recovery=1' ? ok([session, ...clientSessions(1)]) : undefined,
    );
    render(<RemotePage />);
    const host = await screen.findByRole('region', { name: '主机' });
    const marks = () => Array.from(host.querySelectorAll('img'), (el) => el.getAttribute('src'));
    const sources = [
      '/harness/codex.webp',
      '/harness/kimi-code.png',
      '/harness/deepseek-harness.svg',
      '/harness/claude-code.svg',
      '/harness/antigravity.svg',
    ];
    expect(marks()).toEqual(sources);
    for (const mark of Array.from(host.querySelectorAll('img'))) {
      expect(mark).toHaveAttribute('alt', '');
      fireEvent.error(mark);
    }
    expect(marks()).toEqual([]);
    const clients = [
      'Codex',
      'Kimi Code Desktop',
      'DeepSeek Harness',
      'Claude Code',
      'Antigravity',
      'Other',
    ];
    for (const client of clients)
      expect(button(new RegExp('^' + client))).toHaveAttribute('aria-expanded', 'true');
    expect(requests).toEqual([]);
  });

  it('keeps duplicate device names distinct during search and moves keyboard focus to new rows without opening', async () => {
    const name = '非常长的同名设备'.repeat(6);
    endpoints = [
      { ...device, name },
      { ...sameName, name },
    ];
    intercept((p) =>
      p === '/sessions?recovery=1'
        ? ok([...catalogue(5), { ...session, endpointId: linkId }])
        : undefined,
    );
    render(<RemotePage />);
    const more = await screen.findByRole('button', { name: '查看其余 2 条' });
    more.focus();
    const frames = jest.mocked(window.requestAnimationFrame).mock.calls;
    const start = frames.length;
    fireEvent.click(more, { detail: 0 });
    act(() => {
      for (const [callback] of frames.slice(start)) callback(performance.now());
    });
    expect(button(/目录项 4/)).toHaveFocus();
    expect(list().getByText('#854aa051')).toBeVisible();
    expect(list().getByText('#0d171a22')).toBeVisible();
    search('#0d171a22');
    expect(list().getByText('#0d171a22')).toBeVisible();
    expect(list().queryByText('#854aa051')).toBeNull();
    expect(requests).toEqual([]);
  });

  it('searches across hidden rows and restores folded groups across refresh and account switches', async () => {
    endpoints = [{ ...device, workspaces: [workspace, kimi] }];
    const all = [...catalogue(7), ...clientSessions(7)];
    intercept((p) => (p === '/sessions?recovery=1' ? ok(all) : undefined));
    const view = render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Kimi Code Desktop/ }));
    fireEvent.click(button(/^主机/));
    search('kimi-desktop 知识整理 笔记 7');
    expect(button(/笔记 7/)).toBeInTheDocument();
    expect(list().queryByText('Codex')).toBeNull();
    search('');
    expect(button(/^主机/)).toHaveAttribute('aria-expanded', 'false');
    view.unmount();
    const second = render(<RemotePage />);
    const saved = await screen.findByRole('button', { name: /^主机/ });
    expect(saved).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(saved);
    expect(button(/^Kimi Code Desktop/)).toHaveAttribute('aria-expanded', 'false');
    expect(JSON.stringify(localStorage)).not.toMatch(/笔记|知识整理|主机/);
    mockAuth.user = { ...testUser, id: linkId };
    second.rerender(<RemotePage />);
    expect(await screen.findByRole('button', { name: /笔记 1/ })).toBeInTheDocument();
    expect(requests).toHaveLength(0);
  });

  it('scopes the device action and the new-session picker to live authorized targets', async () => {
    endpoints = [
      {
        ...device,
        workspaces: [
          workspace,
          kimi,
          { ...kimi, workspaceId: 'old', label: '不可建', create: false },
        ],
      },
      { ...device, id: linkId, name: '其他设备', workspaces: [kimi] },
    ];
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '管理设备 主机' }));
    const settings = within(screen.getByRole('dialog'));
    expect(settings.getByText('主机')).toBeInTheDocument();
    expect(settings.queryByText('其他设备')).toBeNull();
    expect(settings.queryByText('撤销全部授权')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(button('在 主机 的 Kimi Code Desktop 新建会话'));
    const picker = screen.getByLabelText(/设备与工作区/) as HTMLSelectElement;
    expect(picker.options).toHaveLength(2);
    expect(picker.selectedOptions[0]).toHaveTextContent('知识整理');
    endpoints = [{ ...device, workspaces: [workspace] }, endpoints[1]];
    fireEvent(window, new Event('online'));
    expect(await screen.findByText(/暂无允许新建会话/)).toBeInTheDocument();
    expect(requests).toEqual([]);
  });

  it('creates only in the explicitly chosen project from a folded client, with native permissions', async () => {
    const managed = { ...kimi, createAccessModes: ['manual' as const] };
    const extra = { ...managed, workspaceId: 'second', label: '第二项目' };
    endpoints = [
      { ...device, workspaces: [workspace, managed, extra] },
      { ...sameName, name: '笔记本', online: true, workspaces: [managed] },
    ];
    session = { ...original, workspaceId: extra.workspaceId, installationId: extra.installationId };
    const previous = clientSessions(5);
    intercept((p) =>
      p === '/sessions?recovery=1'
        ? ok(requests.length ? [...previous, session] : previous)
        : undefined,
    );
    render(<RemotePage />);
    const node = await screen.findByRole('region', { name: '主机' });
    fireEvent.click(within(node).getByRole('button', { name: /^Kimi Code Desktop/ }));
    fireEvent.click(button('在 主机 的 Kimi Code Desktop 新建会话'));
    const picker = screen.getByLabelText(/设备与工作区/) as HTMLSelectElement;
    expect(picker.options).toHaveLength(3);
    expect(button('创建会话')).toBeDisabled();
    fireEvent.change(picker, { target: { value: picker.options[2].value } });
    expect(screen.getByLabelText('初始权限')).toHaveValue('native');
    expect(requests).toEqual([]);
    fireEvent.click(button('创建会话'));
    expect(await screen.findByText('进度')).toBeInTheDocument();
    expect(within(node).getByRole('button', { name: /^Kimi Code Desktop/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    const preview = node.querySelectorAll('[data-session-id]');
    expect(preview).toHaveLength(3);
    expect(preview[0]).toHaveAttribute('aria-current', 'true');
    expect(requests.map((r) => r.action)).toEqual([
      { kind: 'create', installationId: 'k', workspaceId: 'second', access: 'native' },
    ]);
  });

  it('can expand an empty device, ignores malformed saved state and never opens a session to browse', async () => {
    endpoints = [{ ...device, workspaces: [] }];
    localStorage.setItem('chamber.remote.collapsed.v1.' + testUser.id, '{}');
    intercept((p) => (p === '/sessions?recovery=1' ? ok([]) : undefined));
    render(<RemotePage />);
    const toggle = await screen.findByRole('button', { name: /^主机/ });
    expect(screen.getByText(/暂未同步工作区/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    search('无匹配');
    expect(screen.getByText('未找到匹配会话')).toBeVisible();
    fireEvent.click(button('清除筛选'));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(requests).toEqual([]);
  });
});

it('searches the whole directory across devices and clamps a shrinking result without opening chats', async () => {
  const other = {
    ...device,
    id: linkId,
    name: '笔记本',
    workspaces: [{ ...workspace, label: 'D:/Work/Atlas' }],
  };
  endpoints = [device, other];
  const all = [...catalogue(100), { ...session, endpointId: other.id }];
  let directory = all;
  intercept((path) => (path === '/sessions?recovery=1' ? ok(directory) : undefined));
  render(<RemotePage />);
  const list = await screen.findByRole('region', { name: '会话列表' });
  const visible = () => list.querySelectorAll('[data-session-id]').length;
  expect(visible()).toBe(4);
  list.scrollTop = 600;
  const search = screen.getByLabelText('查找会话、工作区或设备');
  fireEvent.change(search, { target: { value: '目录项' } });
  expect(list.scrollTop).toBe(0);
  expect(visible()).toBe(20);
  fireEvent.click(button(/再显示 20 条/));
  expect(visible()).toBe(40);
  expect(list).toHaveTextContent('目录项 21');
  directory = all.slice(0, 8);
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(visible()).toBe(8));
  directory = all;
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(visible()).toBe(40));
  fireEvent.change(search, { target: { value: ' 笔记本 atlas ' } });
  expect(list).toHaveTextContent('原会话');
  expect(visible()).toBe(1);
  fireEvent.change(search, { target: { value: '' } });
  expect(visible()).toBe(4);
  endpoints = [other];
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(visible()).toBe(1));
  expect(list).not.toHaveTextContent('目录项');
  expect(requests).toHaveLength(0);
});

it('ignores a delayed snapshot after switching sessions, including its settings and draft', async () => {
  enableControls();
  const first = session;
  const second = {
    ...first,
    id: requestId,
    title: '另一会话',
    capabilities: {
      ...first.capabilities,
      controls: { ...controls, model: 'mini', effort: 'low' },
    },
  };
  intercept((path) => (path === '/sessions?recovery=1' ? ok([first, second]) : undefined));
  await open();
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '原草稿' } });
  const stale = deferred<unknown>();
  let signal: AbortSignal | undefined;
  intercept((path, init) => {
    if (path === '/sessions/' + first.id + '/snapshot?recovery=1') {
      signal = init.signal!;
      return stale.promise;
    }
  });
  fireEvent.click(button('刷新会话'));
  await waitFor(() => expect(signal).toBeDefined());
  session = second;
  messages = [{ ...msg, text: '另一个进度' }];
  fireEvent.click(button(/另一会话/));
  await screen.findByText('另一个进度');
  expect(signal?.aborted).toBe(true);
  const editor = screen.getByLabelText('消息');
  expect(editor).toHaveValue('');
  fireEvent.change(editor, { target: { value: '新草稿' } });
  await act(async () =>
    stale.resolve(
      ok({ session: first, messages: [{ ...msg, text: '迟到的进度' }], nextCursor: null }),
    ),
  );
  expect(screen.getByLabelText('消息')).toHaveValue('新草稿');
  expect(screen.getByText('另一个进度')).toBeVisible();
  expect(screen.queryByText('迟到的进度')).toBeNull();
  expect(button(/会话设置.*mini/)).toBeVisible();
  expect(button(/原会话/)).toHaveTextContent('草稿');
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'open']);
});

function enableKimiControls() {
  setKimiFixture('manual', 'native');
  session = {
    ...session,
    phase: 'idle',
    turnId: null,
    capabilities: {
      ...session.capabilities,
      controls: {
        ...controls,
        model: 'kimi-main',
        models: [
          { id: 'kimi-main', efforts: ['medium', 'high'] },
          { id: 'kimi-other', efforts: ['low'] },
        ],
        accessModes: ['manual', 'auto', 'yolo'],
      },
      media,
    },
  };
}

const activeGoal: NativeGoal = {
  status: 'active',
  revision: 'revision-a',
  objective: '核对原生目标',
  operations: ['pause', 'cancel'],
  tokensUsed: 0,
  tokenBudget: 25000,
  turnsUsed: 2,
  timeUsedSeconds: 4,
};

function setNative(native: NativeSessionTools) {
  session = { ...session, capabilities: { ...session.capabilities, native } };
}

/** 列表只给派遣数和改名能力，实际目标必须从详情读取。 */
function omitDirectoryGoal() {
  intercept((path) => {
    if (path !== '/sessions?recovery=1') return;
    const { rename, subagents } = session.capabilities.native ?? {};
    return ok([
      { ...session, capabilities: { ...session.capabilities, native: { rename, subagents } } },
    ]);
  });
}

it.each([false, true])(
  'renames Claude history without restoring or sending (offline projection %s)',
  async (offline) => {
    setClaudeFixture('history');
    if (offline)
      session = { ...session, capabilities: { ...session.capabilities, offline: 'history' } };
    setNative({ rename: true });
    execute = (request) => {
      if (request.action.kind === 'rename') session = { ...session, title: request.action.title };
      return ok({ commandId: request.commandId, state: 'applied', sessionId: session.id });
    };
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '更多会话操作' }));
    fireEvent.click(button('重命名会话'));
    const input = await screen.findByLabelText('会话名称');
    expect(input).toHaveValue(original.title);
    expect(button('保存名称')).toBeDisabled();
    for (const value of ['   ', 'x'.repeat(201)]) {
      fireEvent.change(input, { target: { value } });
      expect(button('保存名称')).toBeDisabled();
    }
    fireEvent.change(input, { target: { value: '  修复进度  ' } });
    await waitFor(() => expect(button('保存名称')).toBeEnabled());
    fireEvent.click(button('保存名称'));
    expect(await screen.findByText('原生会话已改名。')).toBeVisible();
    expect(await screen.findByRole('heading', { name: '修复进度' })).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      sessionId: original.id,
      expectedRuntimeId: original.runtimeId,
      action: { kind: 'rename', title: '修复进度', expectedTitle: original.title },
    });
    for (const [url, init] of mockFetch.mock.calls) {
      if (
        url.endsWith(commandRoute) ||
        url.endsWith('/sessions?recovery=1') ||
        url.endsWith('/snapshot?recovery=1')
      )
        expect(new Headers(init.headers).get('X-Chamber-Session-Tools')).toBe('1');
    }
  },
);

it('keeps ordinary offline history without advertised tools read-only', async () => {
  offlineFixture('history', false);
  await open();
  fireEvent.click(button('查看会话信息'));
  expect(screen.getByText('当前会话未提供原生改名。')).toBeVisible();
  expect(
    screen.queryByRole('button', { name: /重命名会话|暂停目标|继续目标|取消目标/ }),
  ).toBeNull();
  expect(requests.map((request) => request.action.kind)).toEqual(['open']);
});

it('counts UTF-8 bytes after trimming and honors the session-specific native title limit', async () => {
  setNative({ rename: true, titleMaxBytes: 7 });
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '更多会话操作' }));
  fireEvent.click(button('重命名会话'));
  const input = await screen.findByLabelText('会话名称');
  fireEvent.change(input, { target: { value: '  新👍A  ' } });
  expect(screen.getByText(/已用 8 \/ 7 字节/)).toBeVisible();
  expect(screen.getByText(/超过原生标题上限/)).toBeVisible();
  expect(button('保存名称')).toBeDisabled();
  fireEvent.change(input, { target: { value: '  新👍  ' } });
  expect(screen.getByText(/已用 7 \/ 7 字节/)).toBeVisible();
  await waitFor(() => expect(button('保存名称')).toBeEnabled());
  fireEvent.click(button('保存名称'));
  await screen.findByText('原生会话已改名。');
  expect(requests.map((r) => r.action)).toEqual([
    { kind: 'rename', title: '新👍', expectedTitle: original.title },
  ]);
});

it.each([{ title: '电脑已改' }, { runtimeId: 'replaced' }])(
  'keeps the original edit baseline when another client changes %j',
  async (change) => {
    setNative({ rename: true });
    await open();
    fireEvent.click(button('查看会话信息'));
    const edit = within(screen.getByRole('dialog')).getByRole('button', { name: '重命名会话' });
    await waitFor(() => expect(edit).toBeEnabled());
    fireEvent.click(edit);
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '我的改动' } });
    session = { ...session, ...change };
    fireEvent(window, new Event('online'));
    expect(await screen.findByText(/会话或标题已变化/)).toBeVisible();
    expect(button('保存名称')).toBeDisabled();
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  },
);

it('fails closed on a native receipt for another session and never infers success from accepted', async () => {
  const request: CommandRequest = {
    action: { kind: 'goal', operation: 'pause', expectedRevision: 'revision-a' },
    sessionId: original.id,
    commandId: requestId,
    expectedRuntimeId: original.runtimeId,
  };
  execute = () => ok({ commandId: requestId, state: 'accepted' });
  intercept((path) =>
    path === '/commands/' + requestId
      ? ok({ commandId: requestId, state: 'applied', sessionId: linkId })
      : undefined,
  );
  const result = await executeOnce(
    remoteApi(mockAuth),
    device.id,
    request,
    new AbortController().signal,
  );
  expect(result.state).toBe('unknown');
  expect(requests).toEqual([request]);
  expect(
    mockFetch.mock.calls.filter(([url]) => url.endsWith('/commands/' + requestId)),
  ).toHaveLength(1);
});

it('keeps legacy controls usable when the endpoint exposes no native facts', async () => {
  await open();
  fireEvent.click(button('查看会话信息'));
  expect(screen.getByText('未同步到原生目标。')).toBeVisible();
  expect(screen.queryByRole('button', { name: /重命名会话|暂停目标|取消目标/ })).toBeNull();
  expect(screen.queryByText(/已派遣/)).toBeNull();
});

describe('phone session controls', () => {
  const match = window.matchMedia as jest.Mock;
  const originalMatch = match.getMockImplementation();
  beforeEach(() => {
    match.mockImplementation((query: string) => ({
      matches: query === '(width < 48rem)',
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }));
    enableControls();
  });
  afterEach(() => {
    match.mockImplementation(originalMatch!);
  });

  it('keeps the Antigravity permission hint separate from the touch target for session details', async () => {
    antigravityFixture('idle', 'phone');
    await open();
    const status = await screen.findByRole('button', { name: '权限未知' });
    expect(status.parentElement?.closest('button')).toBeNull();
    fireEvent.click(status);
    expect(screen.getByRole('tooltip')).toHaveTextContent(/由 Antigravity 决定/);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.pointerDown(screen.getByLabelText('消息'));
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(status);
    fireEvent.click(status);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  });

  it('opens the directory over the same chat, preserves search and draft, and restores focus', async () => {
    await open();
    const editor = screen.getByLabelText('消息');
    fireEvent.change(editor, { target: { value: '先不发' } });
    const trigger = button('切换会话');
    trigger.focus();
    fireEvent.click(trigger);
    const drawer = within(screen.getByRole('dialog', { name: '切换会话' }));
    fireEvent.change(drawer.getByLabelText('查找会话、工作区或设备'), {
      target: { value: '原会话' },
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    expect(screen.getByLabelText('查找会话、工作区或设备')).toHaveValue('原会话');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /原会话/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('消息')).toBe(editor);
    expect(editor).toHaveValue('先不发');
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  });

  it('only opens on an intentional single-finger horizontal gesture inside the message margin', async () => {
    await open();
    const timeline = screen.getByRole('region', { name: '会话消息' });
    const start = { clientX: 42, clientY: 110 };
    const finish = { clientX: 160, clientY: 120 };
    const swipe = (node: Element, points: (typeof start)[], end = finish) => {
      fireEvent.touchStart(node, { touches: points });
      fireEvent.touchEnd(node, { touches: [], changedTouches: [end] });
    };
    swipe(timeline, [start, finish]);
    swipe(timeline, [{ ...start, clientX: 4 }]);
    swipe(timeline, [start], { ...finish, clientY: 240 });
    swipe(screen.getByLabelText('消息'), [start]);
    expect(screen.queryByRole('dialog')).toBeNull();
    swipe(timeline, [start]);
    const dialog = screen.getByRole('dialog', { name: '切换会话' });
    swipe(within(dialog).getByRole('region', { name: '会话列表' }), [finish], start);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  });

  it('shows observed child counts and controls only the advertised active goal during a turn', async () => {
    session = original;
    setNative({ goal: activeGoal, subagents: { dispatched: 4 } });
    omitDirectoryGoal();
    execute = (request) => {
      if (request.action.kind === 'goal') {
        const paused = request.action.operation === 'pause';
        setNative({
          goal: paused
            ? { ...activeGoal, status: 'paused', revision: 'revision-b', operations: ['resume'] }
            : activeGoal,
          subagents: { dispatched: 4, running: 0 },
        });
      }
      return ok({ commandId: request.commandId, state: 'applied', sessionId: session.id });
    };
    await open();
    fireEvent.click(button(/^查看会话信息/));
    expect(screen.getByText(/已派遣 4 个子智能体 · 运行状态未知/)).toBeVisible();
    expect(within(button(/^查看会话信息/)).getByLabelText('已派遣 4 个子智能体')).toHaveTextContent(
      '已派 4',
    );
    expect(screen.getByText(/已用 0 tokens.*2 轮/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '继续目标' })).toBeNull();
    await waitFor(() => expect(button('暂停目标')).toBeEnabled());
    fireEvent.click(button('暂停目标'));
    await screen.findByText('目标已暂停');
    fireEvent.click(button(/^查看会话信息/));
    expect(screen.getByText(/已派遣 4 个子智能体 · 0 个运行中/)).toBeVisible();
    expect(within(button(/^查看会话信息/)).getByLabelText('已派遣 4 个子智能体')).toHaveTextContent(
      '已派 4',
    );
    expect(screen.queryByRole('button', { name: '取消目标' })).toBeNull();
    fireEvent.click(button('继续目标'));
    await screen.findByText('已继续原生目标。');
    expect(requests.slice(1).map((r) => r.action)).toEqual([
      { kind: 'goal', operation: 'pause', expectedRevision: 'revision-a' },
      { kind: 'goal', operation: 'resume', expectedRevision: 'revision-b' },
    ]);
  });

  it('invalidates goal confirmation on replacement or offline and never sends stop', async () => {
    setNative({ goal: { ...activeGoal, truncated: true } });
    omitDirectoryGoal();
    await open();
    fireEvent.click(button(/^查看会话信息/));
    expect(screen.getByText(/仅显示部分目标/)).toBeVisible();
    await waitFor(() => expect(button('取消目标')).toBeEnabled());
    fireEvent.click(button('取消目标'));
    expect(screen.getByText(/当前轮次仍可能继续执行/)).toBeVisible();
    setNative({ goal: { ...activeGoal, objective: '另一个目标', revision: 'revision-c' } });
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText('另一个目标');
    expect(screen.queryByRole('button', { name: '确认取消目标' })).toBeNull();
    fireEvent.click(button('取消目标'));
    fireEvent(window, new Event('offline'));
    expect(screen.queryByRole('button', { name: '确认取消目标' })).toBeNull();
    expect(button('取消目标')).toBeDisabled();
    expect(screen.getByText(/上次同步的记录/)).toBeVisible();
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(button('取消目标')).toBeEnabled());
    fireEvent.click(button('取消目标'));
    fireEvent.click(button('确认取消目标'));
    await screen.findByText(/已取消原生目标/);
    expect(requests.slice(1).map((r) => r.action)).toEqual([
      { kind: 'goal', operation: 'cancel', expectedRevision: 'revision-c' },
    ]);
  });

  it('keeps the current conversation in preview and restores focus after more sessions arrive', async () => {
    let rows = [session];
    intercept((p) => (p === '/sessions?recovery=1' ? ok(rows) : undefined));
    await open();
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '未发送的消息' } });
    rows = [...catalogue(6), session];
    fireEvent(window, new Event('online'));
    await screen.findByText('目录项 1');
    const frames = jest.mocked(window.requestAnimationFrame).mock.calls;
    const start = frames.length;
    fireEvent.click(button('返回会话列表'));
    act(() => {
      for (const [callback] of frames.slice(start)) callback(performance.now());
    });
    expect(button(/原会话/)).toHaveFocus();
    expect(button(/原会话/)).toHaveTextContent('草稿');
    expect(button('查看其余 4 条')).toBeVisible();
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  });

  it('keeps an updated session in place and preserves its draft across collapsed previews', async () => {
    const newer = catalogue(20);
    intercept((path) => (path === '/sessions?recovery=1' ? ok([...newer, session]) : undefined));
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '查看其余 18 条' }));
    const current = button(/原会话/);
    fireEvent.click(current);
    await screen.findByText('进度');
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '保留草稿' } });
    session = { ...session, updatedAt: '2026-10-30T04:00:00.000Z' };
    fireEvent(window, new Event('online'));
    await waitFor(() =>
      expect(current.querySelector('time')).toHaveAttribute('datetime', session.updatedAt),
    );
    // setup.ts 默认冻结动画帧。只推进这次返回导航安排的回调。
    const frames = jest.mocked(window.requestAnimationFrame).mock.calls;
    const start = frames.length;
    fireEvent.click(button('返回会话列表'));
    act(() => {
      for (const [callback] of frames.slice(start)) callback(performance.now());
    });
    expect(button(/原会话/)).toHaveFocus();
    fireEvent.click(button('收起更多会话'));
    expect(screen.queryByRole('button', { name: /原会话/ })).toBeNull();
    fireEvent.click(button('查看其余 18 条'));
    expect(button(/原会话/)).toHaveTextContent('草稿');
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  });

  it('tracks keyboard viewport resize and pan, yielding to zoom and cleaning up on return', async () => {
    const previous = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    try {
      await open();
      const detail = screen.getByLabelText('消息').closest<HTMLElement>('[data-remote-detail]')!;
      expect(detail.style.height).toBe('844px');
      viewport.height = 430;
      viewport.dispatchEvent(new Event('resize'));
      viewport.offsetTop = 42;
      viewport.dispatchEvent(new Event('scroll'));
      expect(detail.style.height).toBe('430px');
      expect(detail.style.top).toBe('42px');
      viewport.scale = 2;
      viewport.dispatchEvent(new Event('resize'));
      expect(detail.style.height).toBe('');
      expect(detail.style.top).toBe('');
      viewport.scale = 1;
      viewport.dispatchEvent(new Event('resize'));
      fireEvent.click(button('返回会话列表'));
      viewport.dispatchEvent(new Event('resize'));
      viewport.dispatchEvent(new Event('scroll'));
      expect(detail.style.height).toBe('');
      expect(detail.style.top).toBe('');
    } finally {
      if (previous) Object.defineProperty(window, 'visualViewport', previous);
      else Reflect.deleteProperty(window, 'visualViewport');
    }
  });

  it('floats the jump button over history and flags only new content until activated', async () => {
    await open();
    const timeline = screen.getByRole('region', { name: '会话消息' });
    Object.defineProperties(timeline, {
      scrollHeight: { value: 650 },
      clientHeight: { value: 200 },
    });
    expect(screen.queryByRole('button', { name: '回到底部' })).toBeNull();
    timeline.scrollTop = 100;
    fireEvent.scroll(timeline);
    const jump = button('回到底部');
    expect(jump).toHaveClass('absolute');
    expect(jump.textContent).toBe('');
    fireEvent.click(button('更早的消息'));
    await screen.findByText('早期记录');
    expect(button('回到底部')).toBe(jump);

    messages = [msg, { ...msg, messageId: 'm2', text: '新进度' }];
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText('新进度');
    expect(button('查看最新内容')).toBe(jump);
    expect(timeline.scrollTop).toBe(100);
    jump.focus();
    fireEvent.click(jump);
    expect(timeline).toHaveFocus();
    expect(timeline.scrollTop).toBe(650);
    expect(jump).toBeDisabled();
    expect(jump).toHaveAttribute('aria-hidden', 'true');
    expect(button('更多会话操作')).toBeEnabled();
  });

  it('clears the new-content hint when the reader scrolls back manually', async () => {
    await open();
    const timeline = screen.getByRole('region', { name: '会话消息' });
    Object.defineProperties(timeline, {
      scrollHeight: { value: 650 },
      clientHeight: { value: 200 },
    });
    fireEvent.scroll(timeline);
    messages = [{ ...msg, text: '继续输出' }];
    fireEvent(document, new Event('visibilitychange'));
    const jump = await screen.findByRole('button', { name: '查看最新内容' });
    timeline.scrollTop = 450;
    fireEvent.scroll(timeline);
    expect(jump).toBeDisabled();
    timeline.scrollTop = 150;
    fireEvent.scroll(timeline);
    expect(button('回到底部')).toBe(jump);
  });

  it('keeps the Kimi risk and native route visible after typing on a phone', async () => {
    setKimiFixture('yolo', 'native');
    await open();
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '补充' } });
    expect(screen.getByText('Kimi · 全自动（yolo） · 操作可能跳过审批')).toBeVisible();
    expect(screen.getByText(/原生插话由客户端决定发送时机，可能排队到下一轮/)).toBeVisible();
    expect(button('原生发送')).toBeEnabled();
    expect(button('停止本轮')).toBeEnabled();
  });

  it.each([
    ['切换模型', '模型', 'kimi-other', 'model'],
    ['思考等级', '思考等级', 'high', 'effort'],
    ['权限模式', '权限模式', 'yolo', 'access'],
  ] as const)(
    'uses Kimi options for %s without applying them optimistically',
    async (title, field, value, type) => {
      enableKimiControls();
      await open();
      fireEvent.click(button('更多会话操作'));
      fireEvent.click(button(title));
      const select = screen.getByRole('combobox', { name: field });
      fireEvent.change(select, { target: { value } });
      if (type === 'access') {
        expect(select).toHaveDisplayValue('全自动（yolo）');
        expect(screen.queryByRole('option', { name: /只读/ })).toBeNull();
        expect(screen.getByText(/操作可能跳过审批/)).toBeVisible();
      }
      fireEvent.click(button('应用更改'));
      await screen.findByText(/设置请求已执行/);
      expect(requests[1].action).toEqual({ kind: 'settings', change: { type, value } });
      expect(screen.getByText(/Kimi · 手动审批（manual）/)).toBeVisible();
      if (type === 'access') {
        setAccess({ sandbox: 'unknown', approval: 'unknown', nativeMode: 'yolo' });
        fireEvent(window, new Event('online'));
        expect(await screen.findByText('Kimi · 全自动（yolo） · 操作可能跳过审批')).toBeVisible();
      }
    },
  );

  it('offers Kimi media and runs native compression without sending a prompt', async () => {
    enableKimiControls();
    await open();
    fireEvent.click(button('添加附件'));
    expect(button('相册或拍照')).toBeEnabled();
    expect(button('选择文件')).toBeEnabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(button('更多会话操作'));
    fireEvent.click(button('压缩上下文'));
    fireEvent.click(button('立即压缩'));
    expect(await screen.findByText(/上下文压缩完成/)).toBeVisible();
    expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }, { kind: 'compact' }]);
  });

  it('keeps a single draft and independent stop and steer actions across navigation', async () => {
    session = { ...session, phase: 'active', turnId: 't1' };
    await open();
    const input = screen.getByLabelText('消息');
    expect(input.closest('[data-remote-detail]')).toBeTruthy();
    expect(input).toHaveAttribute('rows', '1');
    expect(button('停止本轮')).toBeEnabled();
    expect(button('本轮插话')).toBeDisabled();
    fireEvent.change(input, { target: { value: '继续检查' } });
    fireEvent.click(button('返回会话列表'));
    expect(document.querySelector('[data-remote-detail]')).toBeNull();
    fireEvent.click(button(/原会话/));
    await screen.findByText('进度');
    expect(screen.getByLabelText('消息')).toHaveValue('继续检查');
    fireEvent.keyDown(screen.getByLabelText('消息'), { key: 'Enter', ctrlKey: true, keyCode: 229 });
    expect(requests.every((r) => r.action.kind === 'open')).toBe(true);
    fireEvent.click(button('本轮插话'));
    await waitFor(() =>
      expect(requests.at(-1)?.action).toMatchObject({
        kind: 'send',
        mode: 'steer',
        text: '继续检查',
        expectedTurnId: 't1',
      }),
    );
  });

  it('opens tools in place and closes by outside press or Escape without dispatching actions', async () => {
    await open();
    const more = button('更多会话操作');
    expect(screen.queryByText('权限模式')).toBeNull();
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(button('切换模型')).toBeVisible();
    expect(button('思考等级')).toBeVisible();
    expect(button('权限模式')).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(more).toHaveFocus();
    fireEvent.click(more);
    fireEvent.pointerDown(screen.getByLabelText('消息'));
    expect(screen.queryByText('权限模式')).toBeNull();
    fireEvent.click(more);
    fireEvent.click(button('压缩上下文'));
    expect(screen.getByRole('dialog')).toHaveTextContent('64k / 128k');
    expect(button('立即压缩')).toBeEnabled();
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  });

  it.each([
    ['切换模型', '模型', 'mini', { type: 'model', value: 'mini' }],
    ['思考等级', '思考等级', 'high', { type: 'effort', value: 'high' }],
    ['权限模式', '权限模式', 'readOnly', { type: 'access', value: 'readOnly' }],
  ] as const)(
    'selects %s via the original settings command',
    async (title, field, value, change) => {
      await open();
      fireEvent.click(button('更多会话操作'));
      fireEvent.click(button(title));
      fireEvent.change(screen.getByRole('combobox', { name: field }), { target: { value } });
      fireEvent.click(button('应用更改'));
      await waitFor(() => expect(requests.at(-1)?.action).toEqual({ kind: 'settings', change }));
    },
  );

  it('distinguishes same-name DSH models and applies the native effort in one change', async () => {
    const model = 'ollama-cloud/deepseek-v4.1-flash';
    const other = 'ollama-alt/deepseek-v4.1-flash';
    session = {
      ...session,
      capabilities: {
        ...session.capabilities,
        controls: {
          model,
          effort: 'high',
          models: [
            { id: model, efforts: ['high'] },
            { id: other, efforts: ['off', 'high', 'max', 'adaptive'] },
          ],
        },
      },
    };
    await open();
    fireEvent.click(button('更多会话操作'));
    fireEvent.click(button('切换模型'));
    const select = screen.getByRole('combobox', { name: '模型' });
    expect(screen.getByRole('option', { name: model })).toBeVisible();
    fireEvent.change(select, { target: { value: other } });
    expect(screen.getByRole('option', { name: '使用模型默认值' })).toBeVisible();
    expect(screen.getByRole('option', { name: '最高 · max' })).toBeVisible();
    expect(screen.getByRole('option', { name: 'adaptive' })).toBeVisible();
    fireEvent.change(screen.getByRole('combobox', { name: '思考等级' }), {
      target: { value: 'max' },
    });
    fireEvent.click(button('应用更改'));
    await waitFor(() =>
      expect(requests.at(-1)?.action).toEqual({
        kind: 'settings',
        change: { type: 'model', value: other, effort: 'max' },
      }),
    );
  });

  it('labels Claude external delivery and only shows read-only controls without promising execution', async () => {
    setClaudeFixture('live');
    await open();
    expect(
      await screen.findByText(
        /外部消息 · Claude Code 决定插话时机，也可能拒绝请求 · 停止请在电脑按 Esc/,
      ),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: '停止本轮' })).toBeNull();
    fireEvent.click(button('更多会话操作'));
    expect(screen.queryByText('切换模型')).toBeNull();
    expect(button('上下文用量')).toBeEnabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    execute = (req) => ok({ commandId: req.commandId, state: 'accepted', delivery: 'native' });
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '继续' } });
    fireEvent.click(button('原生发送'));
    expect(await screen.findByText(/无法确认 Claude Code 何时读取或执行/)).toBeVisible();
    expect(requests[1].action).toEqual({
      kind: 'send',
      expectedTurnId: 't1',
      mode: 'auto',
      text: '继续',
    });
  });

  it('keeps the file chooser, native approval and unknown access checks available', async () => {
    setAccess(undefined);
    await open();
    fireEvent.click(button('添加附件'));
    expect(button('相册或拍照')).toBeEnabled();
    expect(button('选择文件')).toBeEnabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '请检查' } });
    fireEvent.click(button('发送'));
    expect(screen.getByRole('dialog')).toHaveTextContent('无法确认原生权限');
    expect(requests.map((r) => r.action.kind)).toEqual(['open']);
  });
});

it('uses the observed window, never the cumulative total or an invented zero', () => {
  expect(contextUsage()).toEqual({ label: '待同步' });
  expect(contextUsage({ at, total: 500 })).toEqual({ label: '待同步' });
  expect(contextUsage({ at, used: 15, limit: 0 })).toEqual({ label: '已用 0.015k tokens' });
  expect(contextUsage({ at, used: 15, limit: 120000 })).toMatchObject({
    display: '<1%',
    percent: 0.0125,
  });
  expect(contextUsage({ at, used: 0, limit: 120000 })).toMatchObject({ display: '0%', percent: 0 });
  expect(contextUsage({ ...controls.usage, total: 1200000 }).percent).toBe(50);
  expect(contextUsage({ ...controls.usage, limit: 256000 }).percent).toBe(25);
  expect(contextUsage({ ...controls.usage, limit: 1 })).toMatchObject({
    percent: 100,
    left: '剩余 0k tokens',
  });
});

it.each(['slash', 'ring'])(
  'sends one native compact through %s, waits for its own outcome and retains history',
  async (route) => {
    enableControls();
    await open();
    execute = ({ commandId }) => ok({ commandId, state: 'accepted' });
    const input = screen.getByLabelText('消息');
    fireEvent.change(input, { target: { value: route === 'slash' ? ' /compact ' : '下一条' } });
    if (route === 'slash') {
      fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
      fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, repeat: true });
    } else {
      fireEvent.click(button(/^上下文 · 已用 64k.*50%/));
      expect(screen.getByText('剩余 64k tokens')).toBeInTheDocument();
      fireEvent.click(button('立即压缩'));
    }
    await screen.findByText(/已受理压缩请求/);
    expect(requests.map((r) => r.action)).toEqual([{ kind: 'open' }, { kind: 'compact' }]);
    expect(input).toHaveValue(route === 'slash' ? '' : '下一条');
    fireEvent.click(button(/^上下文 ·/));
    expect(button('立即压缩')).toBeDisabled();
    fireEvent.click(button('关闭对话框'));
    session = {
      ...session,
      capabilities: {
        ...session.capabilities,
        controls: {
          ...controls,
          usage: { used: 15000, limit: 128000, at },
          compaction: { commandId: requests[1].commandId, status: 'completed' },
        },
      },
    };
    fireEvent.click(button('刷新会话'));
    expect(await screen.findByText('上下文压缩完成。')).toBeInTheDocument();
    expect(button(/^上下文 · 已用 15k/)).toBeEnabled();
    expect(screen.getByText('进度')).toBeInTheDocument();
  },
);

async function beginCompact() {
  await open();
  execute = ({ commandId, action }) =>
    ok({ commandId, state: action.kind === 'compact' ? 'accepted' : 'applied' });
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '下一条' } });
  fireEvent.click(button(/^上下文 ·/));
  fireEvent.click(button('立即压缩'));
  await screen.findByText(/已受理压缩请求/);
  expect(button('发送')).toBeDisabled();
  return requests[1].commandId;
}

function changeCompact(commandId: string, status: 'completed' | 'failed' | 'running') {
  session = {
    ...session,
    capabilities: {
      ...session.capabilities,
      controls: { ...controls, compaction: { commandId, status } },
    },
  };
}

it('remembers a matched native result even if another client replaces it and the instance restarts', async () => {
  enableControls();
  // 之前就存在的终态不能替新请求解锁。
  changeCompact(device.id, 'completed');
  intercept((path) => (path.startsWith('/commands/') ? new Promise(() => {}) : undefined));
  const id = await beginCompact();
  changeCompact(id, 'completed');
  fireEvent.click(button('刷新会话'));
  await screen.findByText('上下文压缩完成。');
  changeCompact(picture.id, 'failed');
  fireEvent.click(button('刷新会话'));
  await screen.findByText('之前的压缩');
  expect(screen.getByText('上下文压缩完成。')).toBeVisible();
  expect(button('发送')).toBeEnabled();
  session = {
    ...session,
    runtimeId: 'restarted',
    capabilities: { ...session.capabilities, controls },
  };
  messages = [{ ...msg, text: '已重连' }];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('已重连');
  expect(screen.getByText('上下文压缩完成。')).toBeVisible();
  expect(button('发送')).toBeEnabled();
  expect(requests).toHaveLength(2);
});

it.each(['newer', 'restart'])(
  'checks its original command when the outcome was missed (%s) without borrowing another success',
  async (scenario) => {
    enableControls();
    const reads: string[] = [];
    intercept((path) => {
      if (!path.startsWith('/commands/')) return;
      const commandId = path.split('/').pop()!;
      reads.push(commandId);
      return ok({ commandId, state: 'rejected', reason: 'COMPACTION_FAILED' });
    });
    const id = await beginCompact();
    if (scenario === 'restart') session = { ...session, runtimeId: 'restarted' };
    changeCompact(scenario === 'restart' ? id : device.id, 'completed');
    fireEvent.click(button('刷新会话'));
    await screen.findByText('之前的压缩');
    await waitFor(() => expect(button('发送')).toBeEnabled());
    expect(screen.queryByText('上下文压缩完成。')).toBeNull();
    await screen.findByText(/上下文压缩失败/);
    expect(reads).toEqual([id]);
    expect(requests).toHaveLength(2);
  },
);

it('limits reconciliation of legacy accepted-only compactions without locking further conversation', async () => {
  enableControls();
  await open();
  jest.useFakeTimers();
  try {
    const reads: string[] = [];
    execute = ({ commandId }) => ok({ commandId, state: 'accepted' });
    intercept((path) => {
      if (!path.startsWith('/commands/')) return;
      const commandId = path.split('/').pop()!;
      reads.push(commandId);
      return ok({ commandId, state: 'accepted' });
    });
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '下一条' } });
    fireEvent.click(button(/^上下文 ·/));
    fireEvent.click(button('立即压缩'));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(35000);
    });
    expect(new Set(reads)).toEqual(new Set([requests[1].commandId]));
    expect(requests).toHaveLength(2);
    expect(button('查询回执')).toBeEnabled();
    expect(button('发送')).toBeEnabled();
    const count = reads.length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10000);
    });
    expect(reads).toHaveLength(count);
  } finally {
    jest.useRealTimers();
  }
});

it('keeps an unknown compact queryable after another send and reconciles without a second compact', async () => {
  enableControls();
  const reads: string[] = [];
  intercept((path) => {
    if (!path.startsWith('/commands/')) return;
    const commandId = path.split('/').pop()!;
    reads.push(commandId);
    return ok({ commandId, state: reads.length === 1 ? 'unknown' : 'applied' });
  });
  const id = await beginCompact();
  await screen.findByText(/压缩结果未知/);
  fireEvent.click(button(/^上下文 ·/));
  expect(button('立即压缩')).toBeDisabled();
  fireEvent.click(button('关闭对话框'));
  fireEvent.click(button('发送'));
  await screen.findByText(/设备已接收/);
  fireEvent.click(button('查询回执'));
  await screen.findByText('上下文压缩完成。');
  expect(reads).toEqual([id, id]);
  expect(requests.map((r) => r.action.kind)).toEqual(['open', 'compact', 'send']);
});

it('blocks the standalone directive on both busy and legacy sessions without sending a prompt', async () => {
  await open();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '/compact' } });
  expect(button('压缩上下文')).toBeDisabled();
  expect(screen.getByText(/需等原会话空闲/)).toBeVisible();
  session = { ...session, phase: 'idle', turnId: null };
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/当前设备不支持原生压缩/);
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(requests).toHaveLength(1);
  expect(screen.queryByLabelText('选择附件')).toBeNull();
});

it('submits only advertised settings and never guesses the final access mode', async () => {
  enableControls();
  await open();
  fireEvent.click(button(/^会话设置 · codex-main/));
  expect(screen.getByRole('dialog')).toHaveTextContent(
    '主机 #' + device.id.slice(0, 8) + ' · 项目目录',
  );
  fireEvent.change(screen.getByLabelText('权限模式'), { target: { value: 'readOnly' } });
  fireEvent.click(button('应用更改'));
  await screen.findByText(/设置请求已执行/);
  expect(requests[1].action).toEqual({
    kind: 'settings',
    change: { type: 'access', value: 'readOnly' },
  });
  expect(screen.getByText('原生权限 · 完全访问 · 从不审批')).toBeInTheDocument();
  fireEvent.click(button(/^会话设置 ·/));
  fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'mini' } });
  fireEvent.change(screen.getByLabelText('思考等级'), { target: { value: 'low' } });
  fireEvent.click(button('应用更改'));
  await screen.findByText(/设置请求已执行/);
  expect(requests[2].action).toEqual({
    kind: 'settings',
    change: { type: 'model', value: 'mini', effort: 'low' },
  });
});

it('pastes a picture, uploads only on send and reuses the same copy after a rejected steer', async () => {
  setAccess({ sandbox: 'dangerFullAccess', approval: 'never' });
  session = { ...session, capabilities: { ...session.capabilities, media } };
  const upload = jest.fn(() => ok(picture));
  intercept((path) => (path === uploadPath ? upload() : undefined));
  await open();
  fireEvent.paste(screen.getByLabelText('消息'), { clipboardData: { files: [screenshot()] } });
  expect(upload).not.toHaveBeenCalled();
  execute = ({ commandId }) => ok({ commandId, state: 'rejected', reason: 'stale_turn' });
  fireEvent.click(button('本轮插话'));
  await screen.findByText(/原轮次已结束/);
  expect(requests[1].action).toEqual({
    kind: 'send',
    text: '',
    mode: 'steer',
    expectedTurnId: 't1',
    attachments: [picture],
  });
  execute = ({ commandId }) => ok({ commandId, state: 'applied', delivery: 'steer', turnId: 't1' });
  fireEvent.click(button('本轮插话'));
  await screen.findByText('已插入指定轮次。');
  expect(upload).toHaveBeenCalledTimes(1);
  const init = mockFetch.mock.calls.find(([url]) => url.endsWith(uploadPath))![1];
  expect(init.body.get('file').name).toBe(picture.name);
  expect(init.headers).toEqual(expect.objectContaining({ Authorization: 'Bearer test-access' }));
  expect(screen.queryByText(picture.name)).toBeNull();
});

it('never redirects a dropped attachment when the native turn changes during upload', async () => {
  enableControls();
  let resolve!: (response: unknown) => void;
  intercept((path) =>
    path === uploadPath
      ? new Promise((done) => {
          resolve = done;
        })
      : undefined,
  );
  await open();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '草稿' } });
  fireEvent.drop(input, { dataTransfer: { files: [screenshot()] } });
  fireEvent.click(button('发送'));
  expect(await screen.findByText(/正在上传至 Chamber/)).toBeInTheDocument();
  session = { ...session, turnId: 'fresh', phase: 'active' };
  fireEvent.click(button('刷新会话'));
  await screen.findByText(/轮次或连接已变化/);
  await act(async () => resolve(ok(picture)));
  expect(input).toHaveValue('草稿');
  expect(screen.getByText(picture.name)).toBeInTheDocument();
  expect(requests).toHaveLength(1);
});

it('keeps web links, blocks local navigation and never loads Markdown images as private files', async () => {
  messages = [
    msg,
    {
      ...msg,
      messageId: 'references',
      text: [
        '[本地](D:/src/a.ts#L14) [项目](./src/b.ts) [绝对路径](/other/c.ts) [网站](https://example.org)',
        '![网站图片](https://example.org/a.png) ![另一个附件](' +
          API_ROOT +
          '/attachments/' +
          picture.id +
          '/content)',
      ].join('\n\n'),
    },
  ];
  await open();
  expect(screen.getByRole('link', { name: '网站' })).toHaveAttribute('href', 'https://example.org');
  for (const label of ['本地', '项目', '绝对路径', '网站图片', '另一个附件']) {
    expect(screen.getByText(label).closest('a')).toBeNull();
  }
  expect(mockFetch.mock.calls.some(([url]) => url.includes('/attachments/'))).toBe(false);
  expect(document.querySelector('article img')).toBeNull();
});

it.each(['Codex', 'Antigravity'])(
  '%s reads only on explicit preview, preserves line numbers, and rereads each time',
  async (client) => {
    if (client === 'Antigravity') antigravityFixture('idle', 'bridge', true);
    else enableControls();
    messages = [
      { ...msg, attachments: [{ ...picture, kind: 'reference', name: 'a.ts', line: 12 }] },
    ];
    let count = 0;
    intercept((path) =>
      path.endsWith('/content')
        ? { ok: true, blob: async () => new Blob(['版本 ' + ++count]) }
        : undefined,
    );
    await open();
    expect(screen.getByText('a.ts · 第 12 行')).toBeInTheDocument();
    expect(requests).toHaveLength(1);
    expect(count).toBe(0);
    for (const n of [1, 2]) {
      fireEvent.click(button('预览 · a.ts'));
      await screen.findByText('版本 ' + n);
      expect(requests[n].action).toEqual({
        kind: 'fetch',
        messageId: msg.messageId,
        attachmentId: picture.id,
      });
      expect(
        mockFetch.mock.calls.some(([url]) =>
          url.endsWith(uploadPath + '/' + requests[n].commandId + '/content'),
        ),
      ).toBe(true);
      fireEvent.click(button('关闭对话框'));
    }
    expect(requests[1].commandId).not.toBe(requests[2].commandId);
  },
);

it('waits for visibility, permits offline copies only, and revokes object URLs on access loss', async () => {
  endpoints = [{ ...device, online: false }];
  messages = [
    {
      ...msg,
      attachments: [picture, { ...picture, id: device.id, name: 'source.png', kind: 'reference' }],
    },
  ];
  const paths: string[] = [];
  intercept((path) => {
    if (!path.startsWith(uploadPath)) return;
    paths.push(path);
    return { ok: true, blob: async () => screenshot() };
  });
  const originalObserver = global.IntersectionObserver;
  const originalUrls = {
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
  };
  let visible!: (entries: { isIntersecting: boolean }[]) => void;
  Object.assign(global, {
    IntersectionObserver: jest.fn((cb) => {
      visible = cb;
      return { observe: jest.fn(), disconnect: jest.fn() };
    }),
  });
  const revoke = jest.fn();
  Object.assign(URL, {
    createObjectURL: jest
      .fn()
      .mockReturnValueOnce('blob:thumbnail')
      .mockReturnValueOnce('blob:original'),
    revokeObjectURL: revoke,
  });
  try {
    await open();
    expect(screen.getByText('设备离线，无法读取实时文件。')).toBeVisible();
    expect(screen.queryByRole('button', { name: '预览 · source.png' })).toBeNull();
    act(() => visible([{ isIntersecting: false }]));
    expect(paths).toEqual([]);
    await act(async () => visible([{ isIntersecting: true }]));
    expect(paths).toEqual([uploadPath + '/' + picture.id + '/thumbnail']);
    expect(screen.getByAltText(picture.name)).toHaveAttribute('src', 'blob:thumbnail');
    fireEvent.click(button('查看原图 · ' + picture.name));
    await screen.findByText('附件预览');
    expect(paths[1]).toBe(uploadPath + '/' + picture.id + '/content');
    expect(requests).toHaveLength(0);
    readStatus = 403;
    fireEvent.click(button('刷新会话'));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:original'));
    expect(revoke).toHaveBeenCalledWith('blob:thumbnail');
    expect(screen.queryByText('附件预览')).toBeNull();
  } finally {
    Object.assign(global, { IntersectionObserver: originalObserver });
    Object.assign(URL, originalUrls);
  }
});

it('does not submit any part of a mixed draft until all same-name files finish uploading', async () => {
  enableControls();
  setAccess(undefined);
  const basic = { ...picture, name: '计划.txt', mime: 'text/plain', kind: 'file' };
  const other = { ...basic, id: device.id };
  const responses = [ok(basic), { ok: false, status: 413, json: async () => ({}) }, ok(other)];
  intercept((path) => (path === uploadPath ? responses.shift() : undefined));
  await open();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: '对比这两个文件' } });
  fireEvent.change(screen.getByLabelText('选择附件'), {
    target: {
      files: ['a', 'b'].map((value) => new File([value], basic.name, { type: basic.mime })),
    },
  });
  fireEvent.click(button('发送'));
  expect(responses).toHaveLength(3);
  fireEvent.click(button('确认发送'));
  await screen.findByText(/超过服务端大小限制/);
  expect(input).toHaveValue('对比这两个文件');
  expect(requests).toHaveLength(1);
  fireEvent.click(button('发送'));
  fireEvent.click(button('确认发送'));
  await waitFor(() => expect(input).toHaveValue(''));
  expect(requests[1].action).toMatchObject({
    kind: 'send',
    text: '对比这两个文件',
    confirmUnknownAccess: true,
    attachments: [basic, other],
  });
  expect(responses).toHaveLength(0);
});

const tool = (messageId: string, changes: Partial<RemoteMessage> = {}): RemoteMessage => ({
  ...msg,
  messageId,
  role: 'tool',
  text: 'Command · completed',
  status: 'completed',
  ...changes,
});
const output = { id: picture.id, name: 'output.txt', kind: 'output' as const };
const reads = () => requests.filter((r) => r.action.kind === 'fetch');

it('RH-33 separates adjacent tool groups with the original thinking blocks and leaves the answer visible', async () => {
  const long = '问题😊'.repeat(1300);
  const text = long + '\n再核对\n**回答**';
  messages = [
    tool('a'),
    {
      ...msg,
      role: 'assistant',
      text,
      reasoningRanges: [
        [0, long.length],
        [long.length + 1, long.length + 4],
      ],
    },
    tool('b'),
  ];
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: /原会话/ }));
  expect(await screen.findByText('回答')).toBeVisible();
  const thoughts = screen.getAllByText('思考');
  expect(thoughts).toHaveLength(2);
  expect(screen.getByText(long)).toBeVisible();
  expect(screen.getByText('再核对')).toBeVisible();
  expect(screen.getAllByRole('button', { name: '执行了 1 次工具调用' })).toHaveLength(2);
  fireEvent.click(thoughts[0]);
  expect(screen.getByText('回答')).toBeVisible();
  expect(screen.getByText('再核对')).toBeVisible();
});

it('RH-33 reloads the overlapping cloud window after a native page inserts reasoning between old tools', async () => {
  const a = tool('a'),
    b = tool('b'),
    c = tool('c');
  const thought = { ...msg, text: '原文', reasoningRanges: [[0, 2]] };
  const base = { session: original, nextCursor: null, messages: [a, b, c] };
  const snapshot = jest
    .fn()
    .mockResolvedValueOnce({ ...base, messages: [b, c], nextCursor: 'c1' })
    .mockResolvedValueOnce({ ...base, messages: [a, thought] });
  const result = await refreshNativeWindow(
    { snapshot } as unknown as Parameters<typeof refreshNativeWindow>[0],
    original.id,
    new AbortController().signal,
    base,
    { ...base, messages: [tool('earlier')] },
  );
  expect(result.messages).toEqual([tool('earlier'), a, thought, b, c]);
  expect(snapshot).toHaveBeenCalledTimes(2);
});

it('folds only contiguous tools of a known turn and keeps errors, decisions and outcomes visible', async () => {
  session = {
    ...session,
    phase: 'approval',
    approvals: [
      {
        title: '运行测试',
        detail: 'pnpm test',
        requestId: 'id1',
        turnId: 't1',
        decisions: ['accept', 'decline'],
      },
    ],
  };
  messages = [
    tool('a', { status: 'failed', text: 'Command · declined' }),
    tool('b', { status: 'interrupted', text: 'File change · interrupted' }),
    tool('c'),
    msg,
    tool('d'),
    { ...msg, role: 'user', messageId: 'u', text: '继续看看' },
    tool('e'),
    { ...msg, role: 'system', messageId: 's', text: '需要补充信息' },
    tool('f'),
    tool('g', { turnId: 't2' }),
    tool('h', { turnId: 't2', status: 'streaming' }),
    tool('i', { turnId: null }),
    tool('j', { turnId: null }),
  ];
  turnOutcomes = [{ turnId: 't2', status: 'failed' }];
  await open();
  const summary = button(/工具调用 · 3 次.*1 次失败.*1 次中断/);
  expect(summary).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getAllByRole('button', { name: '执行了 1 次工具调用' })).toHaveLength(5);
  expect(button('执行了 2 次工具调用')).toBeVisible();
  expect(screen.getAllByText('轮次失败')).toHaveLength(1);
  expect(screen.getByText('需要补充信息')).toBeVisible();
  expect(screen.getByText('继续看看')).toBeVisible();
  expect(button('批准一次')).toBeEnabled();
  fireEvent.click(summary);
  expect(button(/执行命令.*已拒绝/)).toBeVisible();
  expect(button(/修改文件.*已中断/)).toBeVisible();
  expect(button('拒绝')).toBeEnabled();
  expect(reads()).toHaveLength(0);
});

it('reads only the selected tool and preserves it through prepends, live updates and completion', async () => {
  enableControls();
  const first = tool('a', { attachments: [{ ...output, size: 6 }] });
  messages = [first, tool('b', { text: 'File change · inProgress', status: 'streaming' }), msg];
  const bytes = new TextEncoder().encode('片段');
  const parts = [bytes.slice(0, 4), bytes.slice(4)];
  intercept((path) => {
    if (path.endsWith('cursor=a%2Bb'))
      return ok({ session, messages: [tool('older'), first], nextCursor: null });
    if (path.endsWith('/content'))
      return {
        ok: true,
        blob: async () => {
          const part = parts.shift()!;
          return { size: part.length, arrayBuffer: async () => part.buffer };
        },
      };
  });
  await open();
  const summary = button('正在使用工具 · 2 次');
  expect(screen.queryByText('执行命令')).toBeNull();
  fireEvent.click(summary);
  const item = button(/执行命令/);
  expect(item).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByText(first.text)).toBeNull();
  expect(reads()).toHaveLength(0);
  fireEvent.click(item);
  await screen.findByText('片');
  expect(reads().map((r) => r.action)).toEqual([
    { kind: 'fetch', messageId: 'a', attachmentId: output.id, offset: 0 },
  ]);
  fireEvent.click(button('更早的消息'));
  await screen.findByText('正在使用工具 · 3 次');
  messages = [first, tool('b', { text: 'File change · completed' }), tool('c'), msg];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('执行了 4 次工具调用');
  expect(summary).toHaveAttribute('aria-expanded', 'true');
  expect(item).toHaveAttribute('aria-expanded', 'true');
  expect(reads()).toHaveLength(1);
  fireEvent.click(button('加载下一段'));
  await screen.findByText('片段');
  expect(reads()[1].action).toMatchObject({ offset: 4, messageId: 'a' });
  session = { ...session, runtimeId: 'other-instance' };
  fireEvent.click(button('刷新会话'));
  await screen.findByText('执行了 3 次工具调用');
  expect(screen.queryByText('片段')).toBeNull();
  expect(reads()).toHaveLength(2);
});

it('cancels a pending read on collapse, ignores late data and keeps mixed attachments available', async () => {
  enableControls();
  messages = [msg, tool('a', { attachments: [output, { ...picture, id: linkId, kind: 'file' }] })];
  let signal: AbortSignal | undefined;
  intercept((path, init) => {
    if (!path.endsWith('/content')) return;
    signal = init.signal!;
    return new Promise(() => {});
  });
  await open();
  const summary = button('执行了 1 次工具调用');
  fireEvent.click(summary);
  fireEvent.click(button(/执行命令/));
  await waitFor(() => expect(signal?.aborted).toBe(false));
  expect(button(/预览 · 测试.png/)).toBeEnabled();
  fireEvent.click(summary);
  expect(signal?.aborted).toBe(true);
  fireEvent.click(summary);
  expect(button(/执行命令/)).toHaveAttribute('aria-expanded', 'false');
  expect(reads()).toHaveLength(1);
});

it('pairs separate tool events by call id without discarding an unmatched result', async () => {
  enableControls();
  const event = (id: string, fields: object) =>
    tool(id, { text: 'Tool · completed\n' + JSON.stringify(fields) });
  messages = [
    msg,
    event('a', { phase: 'call', callId: 'read1', name: 'Read', input: 'a.txt' }),
    event('b', { phase: 'result', callId: 'other', output: 'already here' }),
    event('c', { phase: 'result', callId: 'read1', output: 'from a.txt' }),
  ];
  await open();
  fireEvent.click(button(/执行了 2 次工具调用/));
  fireEvent.click(button(/工具调用 · Read/));
  expect(screen.getByText('a.txt')).toBeVisible();
  expect(screen.getByText('from a.txt')).toBeVisible();
  expect(screen.queryByText('already here')).toBeNull();
  fireEvent.click(button(/工具结果/));
  expect(screen.getByText('already here')).toBeVisible();
});

it('shows original MCP fields and inline command output without a second device read', async () => {
  enableControls();
  const raw = 'secret=fixture /tmp/report <img src=x>\n结果🌍' + '🚀'.repeat(18000);
  const input = { path: 'D:\\project\\file', items: [1, 2] };
  messages = [
    msg,
    tool('m', {
      text:
        'MCP tool · completed\n' +
        JSON.stringify({ server: 'chamber', name: 'read_doc', input, output: raw }),
    }),
    tool('c', {
      text:
        'Command · completed\n' +
        JSON.stringify({ command: 'git status', output: 'nothing to commit', exitCode: 0 }),
      attachments: [output],
    }),
    tool('f', {
      text:
        'File change · failed\n' +
        JSON.stringify({ changes: [{ path: 'src/a.rs' }], error: 'write failed' }),
      status: 'failed',
    }),
  ];
  await open();
  fireEvent.click(button(/工具调用 · 3 次/));
  fireEvent.click(button(/read_doc/));
  expect(screen.getByText('输入参数').nextSibling?.textContent).toBe(
    JSON.stringify(input, null, 2),
  );
  expect(screen.getByText('输出').nextSibling?.textContent).toBe(raw);
  expect(document.querySelector('img[src="x"]')).toBeNull();
  fireEvent.click(button(/执行命令.*git status/));
  expect(screen.getByText('nothing to commit')).toBeVisible();
  fireEvent.click(button(/修改文件.*失败/));
  expect(screen.getByText('write failed')).toBeVisible();
  expect(screen.getByText('文件变更').nextSibling?.textContent).toContain('src/a.rs');
  expect(reads()).toHaveLength(0);
});

it('does not fetch an unavailable tool and keeps the original truncated text readable', async () => {
  enableControls();
  messages = [
    msg,
    tool('x', {
      text: '原始工具说明',
      truncated: true,
      attachments: [{ ...output, status: 'unavailable' }],
    }),
  ];
  await open();
  fireEvent.click(button('执行了 1 次工具调用'));
  fireEvent.click(button(/1 工具调用/));
  expect(screen.getByText('原始工具说明')).toBeVisible();
  expect(screen.getByText('已截断')).toBeVisible();
  expect(screen.getByText(/附件未同步/)).toBeVisible();
  expect(reads()).toHaveLength(0);
});

it('does not auto-read late or replaced output and retries only on explicit action', async () => {
  enableControls();
  messages = [msg, tool('x', { text: 'Command · inProgress', status: 'streaming' })];
  intercept((path) => {
    if (!path.endsWith('/content')) return;
    if (reads().length === 1) return { ok: false, status: 410, json: async () => ({ code: 410 }) };
    const bytes = new TextEncoder().encode('第二次读取');
    return {
      ok: true,
      blob: async () => ({ size: bytes.length, arrayBuffer: async () => bytes.buffer }),
    };
  });
  await open();
  fireEvent.click(button('正在使用工具 · 1 次'));
  fireEvent.click(button(/执行命令/));
  messages = [msg, tool('x', { attachments: [output] })];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('读取输出');
  expect(reads()).toHaveLength(0);
  fireEvent.click(button('读取输出'));
  await screen.findByText('重试读取');
  fireEvent.click(button('重试读取'));
  await screen.findByText('第二次读取');
  messages = [msg, tool('x', { attachments: [{ ...output, id: linkId }] })];
  fireEvent.click(button('刷新会话'));
  await screen.findByText('读取输出');
  expect(screen.queryByText('第二次读取')).toBeNull();
  expect(reads()).toHaveLength(2);
});

it('streams tool output with byte offsets and preserves UTF-8 split across chunks', async () => {
  enableControls();
  const bytes = new TextEncoder().encode('片段');
  messages = [{ ...msg, attachments: [{ ...picture, kind: 'output', size: bytes.length }] }];
  const parts = [bytes.slice(0, 4), bytes.slice(4)];
  intercept((path) =>
    path.endsWith('/content')
      ? {
          ok: true,
          blob: async () => {
            const part = parts.shift()!;
            return { size: part.length, arrayBuffer: async () => part.buffer };
          },
        }
      : undefined,
  );
  await open();
  expect(parts).toHaveLength(2);
  fireEvent.click(button('展开输出'));
  await screen.findByText('片');
  fireEvent.click(button('加载下一段'));
  await screen.findByText('片段');
  expect(requests[2].action).toMatchObject({ kind: 'fetch', offset: 4 });
  expect(screen.queryByText('加载下一段')).toBeNull();
});

it('streams with Bearer only in headers and frames split UTF-8 over CRLF and LF boundaries', async () => {
  const bytes = new TextEncoder().encode(': heartbeat\r\n\r\ndata: 同步\r\n\r\ndata: refresh\n\n');
  const chunks = [bytes.slice(0, 22), bytes.slice(22, 30), bytes.slice(30)];
  mockFetch.mockResolvedValueOnce({
    ok: true,
    headers: { get: () => 'text/event-stream; charset=utf-8' },
    body: {
      getReader: () => ({
        read: async () => (chunks.length ? { value: chunks.shift() } : { done: true }),
        cancel: async () => {},
      }),
    },
  });
  const data = jest.fn();
  await httpReadEvents(
    { path: '/remote/events', accessToken: 'test-access', signal: new AbortController().signal },
    data,
  );
  expect(data.mock.calls).toEqual([['同步'], ['refresh']]);
  expect(mockFetch).toHaveBeenCalledWith(
    API_ROOT + '/remote/events',
    expect.objectContaining({
      headers: { Accept: 'text/event-stream', Authorization: 'Bearer test-access' },
    }),
  );
});

it('Linux downloads only pins from the matching manifest and quotes runtime project input', () => {
  const build = { ...windowsBuild, platform: 'linux-x64' };
  expect(connectorRelease(build, 'windows')).toBeNull();
  expect(connectorRelease(windowsBuild, 'linux')).toBeNull();
  const cmd = unixInstallCommand(
    'linux',
    installerOrigins('https://web.test', 'https://api.test/api/v1')!,
    connectorRelease(build, 'linux'),
    ' --harness "kimi-web"',
    true,
  );
  expect(cmd).toContain("https://web.test/connector/linux-x64/chamber-connector-12.3.0'");
  expect(cmd).toContain("--server 'https://api.test' --web-origin 'https://web.test'");
  expect(cmd).toContain('--name "$device" --workspace "$workspace" --harness "kimi-web"');
  expect(cmd).toContain('sha256sum');
  expect(cmd).toContain(build.sha256);
  expect(cmd).toContain('--max-filesize ' + build.bytes);
  expect(cmd).not.toMatch(/\.exe|unrelated|PowerShell|--location|--insecure/);
});

it.each([
  { os: 'linux', channel: 'linux-x64', platform: 'linux-x64', arch: 'x64' },
  { os: 'macos', channel: 'macos-arm64', platform: 'darwin-arm64', arch: 'arm64' },
])(
  'changes target from a phone to $os without reusing the other channel or widening access',
  async ({ os, channel, platform, arch }) => {
    endpoints = [];
    const next = mockFetch.getMockImplementation()!;
    const path = releaseUrl.replace('windows-x64', channel);
    const getReader = () => ({
      read: jest
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(JSON.stringify({ ...windowsBuild, platform })),
        })
        .mockResolvedValueOnce({ done: true }),
    });
    mockFetch.mockImplementation((url: string, init: RequestInit) =>
      url === path ? { ok: true, body: { getReader } } : next(url, init),
    );
    render(<RemotePage />);
    fireEvent.click(await screen.findByRole('button', { name: '配对设备' }));
    await screen.findByText(/本站暂时没有可用的安装包/);
    fireEvent.click(screen.getByText(/高级设置 · 限制客户端/));
    fireEvent.click(screen.getByRole('switch', { name: '仅授权指定目录' }));
    fireEvent.change(screen.getByRole('combobox', { name: /连接的客户端/ }), {
      target: { value: 'kimi-desktop' },
    });
    const target = screen.getByRole('combobox', { name: /安装目标系统/ });
    expect(target).toHaveValue('windows');
    fireEvent.change(target, { target: { value: os } });
    const version = arch + ' · v12.3.0';
    expect(await screen.findByText(version)).toBeVisible();
    fireEvent.click(screen.getByText(/高级设置 · 限制客户端/));
    const clients = screen.getByRole('combobox', { name: /连接的客户端/ });
    expect(clients).toHaveValue('kimi-web');
    expect(within(clients).getByRole('option', { name: /Antigravity/ })).toBeEnabled();
    expect(within(clients).queryByRole('option', { name: /Kimi.*Desktop/ })).toBeNull();
    expect(screen.getByText(/加入正在执行的任务需要可共享的原生服务/)).toBeVisible();
    expect(screen.getByText(/无需预先打开客户端/)).toBeVisible();
    const command = screen.getByText(/install --server/, { selector: 'pre' }).textContent;
    expect(command).toContain('/connector/' + channel + '/');
    expect(command).toContain('--harness "kimi-web"');
    expect(command).toContain('--workspace "$workspace"');
    expect(command).not.toContain('PowerShell');
    fireEvent.change(target, { target: { value: 'windows' } });
    expect(screen.queryByText(version)).toBeNull();
    expect(await screen.findByText(/install --server/, { selector: 'pre' })).toHaveTextContent(
      'chamber-connector.exe',
    );
    fireEvent.click(screen.getByText(/高级设置 · 限制客户端/));
    const restored = screen.getByRole('combobox', { name: /连接的客户端/ });
    expect(restored).toHaveValue('kimi-desktop');
    fireEvent.change(restored, { target: { value: 'antigravity' } });
    fireEvent.change(target, { target: { value: os } });
    const install = await screen.findByText(/install --server/, { selector: 'pre' });
    expect(install).toHaveTextContent('--workspace "$workspace" --harness "antigravity"');
    expect(button('复制安装命令')).toBeEnabled();
    if (os === 'macos') {
      expect(screen.getByText(/Windows 和 macOS 上的 Antigravity Desktop/)).toBeVisible();
      expect(screen.getByText(/antigravity-manifest --allow-create/)).toBeVisible();
    } else {
      expect(screen.getByText(/Linux.*agy/)).toHaveTextContent(/非交互/);
      expect(screen.queryByText(/antigravity-manifest|Agent Chamber 辅助程序/)).toBeNull();
    }
    fireEvent.change(screen.getByRole('combobox', { name: /连接的客户端/ }), {
      target: { value: 'claude-code' },
    });
    expect(await screen.findByRole('button', { name: '复制安装命令' })).toBeVisible();
  },
);

it('pins macOS arm64, verifies the full download before execution and quotes project input', () => {
  const build = { ...windowsBuild, platform: 'darwin-arm64' };
  for (const platform of ['win32-x64', 'darwin-x64', 'macos-arm64', 'linux-x64'])
    expect(connectorRelease({ ...build, platform }, 'macos')).toBeNull();
  expect(connectorRelease(build, 'linux')).toBeNull();
  const cmd = unixInstallCommand(
    'macos',
    installerOrigins('https://web.test', 'https://api.test/api/v1')!,
    connectorRelease(build, 'macos'),
    ' --harness "kimi-web"',
    true,
  );
  expect(cmd).toContain("https://web.test/connector/macos-arm64/chamber-connector-12.3.0'");
  expect(cmd).toContain("--server 'https://api.test' --web-origin 'https://web.test'");
  expect(cmd).toContain('--name "$device" --workspace "$workspace" --harness "kimi-web"');
  expect(cmd).toContain('dir=$(mktemp -d)');
  expect(cmd).toContain('--max-filesize ' + build.bytes);
  expect(cmd).toContain('[ "$code" = 200 ]');
  expect(cmd).toContain('[ "$(wc -c < "$exe")" -eq ' + build.bytes + ' ]');
  expect(cmd).toContain('[ "${digest%% *}" = ' + build.sha256 + ' ] ||');
  const order = [
    'Darwin-arm64',
    'curl --disable',
    '/usr/bin/shasum -a 256 < "$exe"',
    '安装包校验失败',
    'chmod 700 "$exe"',
    '"$exe" install',
  ];
  let last = -1;
  for (const step of order) {
    expect(cmd.indexOf(step)).toBeGreaterThan(last);
    last = cmd.indexOf(step);
  }
  expect(cmd).not.toMatch(/\.exe|unrelated|sha256sum|--location|--insecure|xattr|sudo|spctl/);
});

it('keeps local macOS pairing and quoted management commands available without a package', async () => {
  endpoints = [];
  render(<RemotePage />);
  fireEvent.click(await screen.findByRole('button', { name: '配对设备' }));
  await screen.findByText(/本站暂时没有可用的安装包/);
  const target = screen.getByRole('combobox', { name: /安装目标系统/ });
  fireEvent.change(target, { target: { value: 'macos' } });
  expect(await screen.findByText(/本站暂无 macOS 安装包/)).toHaveTextContent('LaunchAgent');
  expect(screen.getByText(/DeepSeek Harness 优先连接桌面版/)).toHaveTextContent('dsh web');
  expect(screen.getByLabelText('六位码')).toBeVisible();
  const command = screen.getByText(/install --server/, { selector: 'pre' });
  expect(command).toHaveTextContent('exe=./chamber-connector');
  expect(command).not.toHaveTextContent(/curl|--harness|--workspace|\.exe/);
  fireEvent.click(screen.getByText(/检查连接和升级/));
  const manage = screen.getByRole('combobox', { name: 'macOS 管理命令' });
  const path =
    '"$HOME/Library/Application Support/Agent Chamber/remote-connector/bin/chamber-connector"';
  for (const action of ['status', 'update --check', 'update']) {
    fireEvent.change(manage, { target: { value: action } });
    expect(screen.getByText(path + ' ' + action, { selector: 'pre' })).toBeVisible();
  }
  fireEvent.change(target, { target: { value: 'windows' } });
  await screen.findByText(/本站暂时没有可用的安装包/);
  expect(screen.queryByText(/Library\/Application Support/)).toBeNull();
  fireEvent.click(screen.getByText(/检查连接和升级/));
  expect(screen.getByRole('combobox', { name: 'PowerShell 管理命令' })).toHaveValue('status');
});
