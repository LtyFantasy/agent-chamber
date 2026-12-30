import { EventEmitter } from 'node:events';
import { ConflictException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { Response } from 'express';
import {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type RemoteAction,
} from '@agent-chamber/remote-protocol';
import type { AuditService } from '../audit/audit.service';
import { RemoteBindingsService } from './remote-bindings.service';
import { RemoteAccessService } from './remote-access.service';
import { ensureAction } from './remote-commands.service';
import {
  changePolicy,
  effectivePolicy,
  effectiveWorkspaces,
  initialDiscovery,
} from './remote-discovery';
import { composeGateway, RemoteHumanGuard, secureTransport, validText } from './remote.controller';
import { decodeFrame } from './remote.gateway';
import { RemoteSignals, type Channel } from './remote.signals';
import { RemoteTransaction, type RemoteStore } from './remote.store';

const capabilities = {
  access: { sandbox: 'dangerFullAccess', approval: 'never' },
  send: true,
  busySend: 'steer',
  stop: true,
  approve: true,
  resume: true,
} as const;
const active = { phase: 'active', turnId: 'turn', capabilities } as const;
const send: RemoteAction = { kind: 'send', text: 'private', mode: 'steer', expectedTurnId: 'turn' };

describe('Remote authorization and device protocol', () => {
  it('rejects a disabled topic grant instead of broadening it to every topic', async () => {
    const rows = jest
      .fn()
      .mockResolvedValueOnce([{ endpoint: 'device' }])
      .mockResolvedValueOnce([{ endpoint: 'device' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'sender' }, { id: 'reader' }])
      .mockResolvedValueOnce([{ id: 'hidden' }]);
    const tx = { lockOwner: jest.fn(), lockEndpoint: jest.fn(), rows };
    const store = { transaction: (run: (scope: typeof tx) => unknown) => run(tx) };
    const service = new RemoteBindingsService(store as unknown as RemoteStore, {} as AuditService);
    await expect(
      service.replace('owner', 'session', {
        agentId: 'sender',
        version: null,
        primary: false,
        readerIds: ['reader'],
        permissions: [
          {
            readerId: 'reader',
            activity: false,
            messageLimit: 0,
            notify: true,
            wake: true,
            steer: false,
            topicIds: ['hidden'],
          },
        ],
      }),
    ).rejects.toThrow('Topic unavailable');
    expect(rows).toHaveBeenLastCalledWith(expect.stringContaining('FROM topics'), [
      ['hidden'],
      'roundtable',
    ]);
  });

  it('trusts exactly one Docker host only for a loopback-published Compose service', () => {
    const line = 'eth0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0';
    const route = jest.fn(() => line);
    expect(composeGateway(undefined, route)).toBeUndefined();
    expect(composeGateway('0.0.0.0', route)).toBeUndefined();
    expect(route).not.toHaveBeenCalled();
    const gateway = composeGateway('127.0.0.1', route);
    expect(gateway).toBe('172.17.0.1');
    for (const invalid of [
      '',
      line + '\n' + line,
      line.replace('010011AC', '010200C0'),
      line.replace('0003', '0001'),
    ])
      expect(composeGateway('127.0.0.1', () => invalid)).toBeUndefined();
    expect(
      composeGateway('127.0.0.1', () => {
        throw new Error('no proc');
      }),
    ).toBeUndefined();
    const transport = (peer: string, headers: Record<string, string>) =>
      secureTransport(
        { socket: { remoteAddress: peer }, headers } as Parameters<typeof secureTransport>[0],
        gateway,
      );
    const local = { host: 'localhost:8743' };
    expect(transport('::ffff:172.17.0.1', local)).toBe(true);
    expect(transport('172.17.0.1', { host: '127.0.0.1:8743' })).toBe(true);
    expect(transport('172.17.0.1', { 'x-forwarded-proto': 'https' })).toBe(true);
    expect(transport('172.17.0.2', { 'x-forwarded-proto': 'https' })).toBe(false);
    expect(transport('172.17.0.1', { host: 'localhost.example' })).toBe(false);
    expect(transport('172.17.0.1', { ...local, 'x-forwarded-for': '127.0.0.1' })).toBe(false);
    expect(transport('172.17.0.1', { ...local, 'x-forwarded-proto': 'http' })).toBe(false);
  });

  it('requires an authenticated human bearer, rejects mixed headers and untrusted cleartext', () => {
    const guard = new RemoteHumanGuard();
    const request = {
      user: { userId: 'human' },
      socket: { remoteAddress: '127.0.0.1' },
      headers: { authorization: 'Bearer signed' },
    };
    const check = (req: unknown) =>
      guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext);
    expect(check(request)).toBe(true);
    expect(() => check({ ...request, user: undefined })).toThrow(ForbiddenException);
    expect(() =>
      check({ ...request, headers: { ...request.headers, 'x-api-key': 'agent' } }),
    ).toThrow(ForbiddenException);
    expect(() =>
      check({
        ...request,
        socket: { remoteAddress: '192.0.2.4' },
        headers: { ...request.headers, 'x-forwarded-proto': 'https' },
      }),
    ).toThrow(ForbiddenException);
  });
  it('never publishes or audits a rename if the transaction cannot commit', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [{ name: 'old' }] });
    const transaction = async (run: (tx: RemoteTransaction) => Promise<unknown>) => {
      await run(new RemoteTransaction({ query }));
      throw new Error('commit failed');
    };
    const refresh = jest.fn();
    const log = jest.fn();
    const access = new RemoteAccessService(
      { transaction } as unknown as RemoteStore,
      { refresh } as unknown as RemoteSignals,
      { log } as unknown as AuditService,
    );
    await expect(
      access.rename('owner', 'id', { name: 'new', expectedName: 'old' }),
    ).rejects.toThrow('commit failed');
    expect(refresh).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
  it('enforces version, text and frame limits without accepting arbitrary RPCs', () => {
    const hello = { type: 'hello', version: PROTOCOL_VERSION, workspaces: [] };
    const decode = (value: unknown) => decodeFrame(Buffer.from(JSON.stringify(value)));
    expect(decode(hello)).toEqual(hello);
    expect(decode({ ...hello, version: 0 })).toBeNull();
    expect(decode({ ...hello, rpc: 'shell' })).toBeNull();
    const offer = { installationId: 'i', workspaceId: 'w', project: 'a'.repeat(64) };
    expect(
      decode({ type: 'ping', antigravityProjects: [offer, { ...offer, project: 'ambiguous' }] }),
    ).toBeNull();
    expect(decodeFrame(Buffer.alloc(MAX_FRAME_BYTES + 1))).toBeNull();
    expect(decodeFrame(Buffer.from('{'))).toBeNull();
    expect(validText({ data: ['\u0000'] })).toBe(false);
    expect(validText(['\ud800'])).toBe(false);
    expect(validText(['你好🚀'])).toBe(true);
  });
  it('distinguishes ordinary delivery from a turn-specific steer, including busy queues', () => {
    const native = { ...active, capabilities: { ...capabilities, busySend: 'native' as const } };
    expect(() => ensureAction(native, send)).toThrow(ConflictException);
    expect(() => ensureAction(native, { ...send, mode: 'auto' })).not.toThrow();
    const queued = { ...active, capabilities: { ...capabilities, busySend: 'queue' as const } };
    expect(() => ensureAction(active, send)).not.toThrow();
    expect(() => ensureAction(queued, send)).toThrow(ConflictException);
    expect(() => ensureAction(queued, { ...send, mode: 'auto' })).not.toThrow();
    expect(() => ensureAction({ ...active, phase: 'approval' }, send)).toThrow(ConflictException);
    expect(() => ensureAction(active, { ...send, expectedTurnId: null })).toThrow(
      ConflictException,
    );
    expect(() => ensureAction(active, { kind: 'stop', expectedTurnId: 'old' })).toThrow(
      ConflictException,
    );
    expect(() =>
      ensureAction(
        { ...active, phase: 'idle', turnId: null },
        { ...send, mode: 'auto', expectedTurnId: null },
      ),
    ).not.toThrow();
    expect(() =>
      ensureAction({ ...active, phase: 'idle', turnId: null }, { ...send, expectedTurnId: null }),
    ).toThrow(ConflictException);
  });
  it('keeps old restricted selections closed to DSH until the owner explicitly includes it', () => {
    const dsh = {
      installationId: 'desktop',
      workspaceId: 'project',
      label: 'Project',
      harness: 'deepseek-harness',
      create: true,
    };
    const legacy = {
      initial: [],
      catalog: [dsh],
      policy: initialDiscovery([], { excludedHarnesses: [] }).policy,
    };
    expect(effectiveWorkspaces(legacy)).toEqual([dsh]);
    const excluded = legacy.policy.excludedHarnesses;
    excluded.push('kimi-web', 'kimi-desktop');
    expect(effectiveWorkspaces(legacy)).toEqual([]);
    excluded.push('codex');
    expect(effectivePolicy(legacy).excludedHarnesses).toEqual([
      ...excluded,
      'deepseek-harness',
      'claude-code',
      'antigravity',
    ]);
    expect(effectiveWorkspaces(legacy)).toEqual([]);
    const enabled = changePolicy(legacy, legacy.policy);
    expect(effectiveWorkspaces(enabled)).toEqual([dsh]);
    expect(effectivePolicy(enabled).revision).toBe(2);
    expect(effectiveWorkspaces(legacy)).toEqual([]);
  });
  it('preserves full, fixed and partial device scopes through legacy browser saves', () => {
    const claude = {
      installationId: 'cli',
      workspaceId: 'project',
      label: 'Project',
      harness: 'claude-code',
      create: true,
    };
    const full = {
      ...initialDiscovery([], { excludedHarnesses: [] }),
      catalog: [claude],
      claudeAware: undefined,
    };
    const restricted = {
      ...full,
      policy: { ...full.policy, excludedHarnesses: ['kimi-web' as const] },
    };
    expect(effectiveWorkspaces(full)).toEqual([claude]);
    expect(effectiveWorkspaces(restricted)).toEqual([]);
    expect(effectivePolicy(restricted).excludedHarnesses).toEqual(['kimi-web', 'claude-code']);
    expect(effectiveWorkspaces(changePolicy(full, restricted.policy))).toEqual([]);
    expect(effectiveWorkspaces(changePolicy(restricted, full.policy))).toEqual([]);
    expect(effectiveWorkspaces(changePolicy(restricted, restricted.policy, true))).toEqual([
      claude,
    ]);
    const selected = { ...initialDiscovery([]), catalog: [claude] };
    expect(effectiveWorkspaces(selected)).toEqual([]);
    expect(effectiveWorkspaces(changePolicy(selected, full.policy))).toEqual([]);
  });
  it('only adds Antigravity to a legacy device after an explicit discovery change', () => {
    const desktop = {
      installationId: 'desktop',
      workspaceId: 'ag',
      label: 'work',
      harness: 'antigravity',
      create: false,
    };
    const full = { ...initialDiscovery([], { excludedHarnesses: [] }), catalog: [desktop] };
    const old = { ...full, antigravityAware: undefined };
    expect(effectiveWorkspaces(full)).toEqual([desktop]);
    expect(effectivePolicy(old).excludedHarnesses).toEqual(['antigravity']);
    expect(effectiveWorkspaces(changePolicy(old, old.policy, true))).toEqual([]);
    const enabled = changePolicy(old, old.policy, true, true);
    expect(effectiveWorkspaces(enabled)).toEqual([desktop]);
    expect(effectiveWorkspaces(changePolicy(enabled, enabled.policy, true))).toEqual([desktop]);
    expect(
      effectiveWorkspaces(
        changePolicy(
          enabled,
          {
            ...enabled.policy,
            excludedHarnesses: [
              'codex',
              'kimi-web',
              'kimi-desktop',
              'deepseek-harness',
              'claude-code',
            ],
          },
          true,
        ),
      ),
    ).toEqual([]);
    expect(
      effectivePolicy({ ...old, policy: { ...old.policy, mode: 'selected' } }).excludedHarnesses,
    ).toEqual([]);
  });

  it('opens an offline catalog without waking it and reserves recovery for eligible history', () => {
    const catalog = {
      phase: 'unloaded',
      turnId: null,
      capabilities: {
        offline: 'catalog',
        send: false,
        busySend: 'none',
        stop: false,
        approve: false,
        resume: true,
      },
    } as const;
    const resume = { kind: 'open', resume: true } as const;
    const history = {
      ...catalog,
      capabilities: { ...catalog.capabilities, offline: 'history' as const },
    };
    for (const s of [catalog, history]) {
      expect(() => ensureAction(s, { kind: 'open' })).not.toThrow();
      expect(() =>
        ensureAction(s, { kind: 'send', mode: 'auto', text: 'hello', expectedTurnId: null }),
      ).toThrow(ConflictException);
      expect(() => ensureAction(s, { kind: 'compact' })).toThrow(ConflictException);
    }
    expect(() => ensureAction(catalog, resume)).toThrow(ConflictException);
    expect(() => ensureAction(history, resume)).not.toThrow();
    for (const s of [
      { ...history, phase: 'active' as const },
      { ...history, turnId: 'still running' },
      { ...history, capabilities: { ...history.capabilities, resume: false } },
    ])
      expect(() => ensureAction(s, resume)).toThrow(ConflictException);
  });
  it('permits read-only Claude opens and pages, reserving recovery for inactive history', () => {
    const historyPage = 'f576996c-2791-4b09-8e24-1494208e069a';
    const history = {
      phase: 'unloaded',
      turnId: null,
      capabilities: {
        claude: 'history',
        historyPage,
        send: false,
        stop: false,
        approve: false,
        busySend: 'none',
        resume: true,
      },
    } as const;
    const resume = { kind: 'open', resume: true } as const;
    expect(() => ensureAction(history, resume)).not.toThrow();
    expect(() => ensureAction(history, { kind: 'open', historyPage })).not.toThrow();
    expect(() => ensureAction(history, { kind: 'open', historyPage, resume: true })).toThrow(
      ConflictException,
    );
    for (const changed of [
      { ...history, phase: 'active' as const },
      { ...history, turnId: 'in-progress' },
      { ...history, capabilities: { ...history.capabilities, resume: false } },
      ...(['catalog', 'waiting', 'live'] as const).map((claude) => ({
        ...history,
        capabilities: { ...history.capabilities, claude },
      })),
      active,
    ]) {
      expect(() => ensureAction(changed, { kind: 'open' })).not.toThrow();
      expect(() => ensureAction(changed, resume)).toThrow(ConflictException);
    }
  });
  it('permits opening a live session without resume, but not an unloaded one', () => {
    const session = { ...active, capabilities: { ...capabilities, resume: false } };
    expect(() => ensureAction(session, { kind: 'open' })).not.toThrow();
    const page = { kind: 'open' as const, historyPage: 'f576996c-2791-4b09-8e24-1494208e069a' };
    const attached = {
      ...session,
      capabilities: { ...capabilities, historyPage: page.historyPage },
    };
    expect(() => ensureAction(attached, page)).not.toThrow();
    expect(() => ensureAction(session, page)).toThrow(ConflictException);
    expect(() => ensureAction({ ...attached, phase: 'unloaded' }, page)).toThrow(ConflictException);
    expect(() => ensureAction({ ...session, phase: 'unloaded' }, { kind: 'open' })).toThrow(
      ConflictException,
    );
  });
  it('permits native writes during work only for the observed title and advertised Goal revision', () => {
    const goal = {
      revision: 'r1',
      status: 'active' as const,
      operations: ['pause' as const],
      objective: 'verify',
    };
    const capable = {
      ...active,
      title: 'old',
      capabilities: { ...capabilities, native: { rename: true as const, goal } },
    };
    const rename = { kind: 'rename', title: 'new', expectedTitle: 'old' } as const;
    const pause = { kind: 'goal', operation: 'pause', expectedRevision: 'r1' } as const;
    for (const action of [rename, pause]) {
      expect(() => ensureAction(capable, action)).not.toThrow();
      expect(() => ensureAction({ ...capable, capabilities }, action)).toThrow(ConflictException);
      for (const phase of ['input', 'approval', 'unknown', 'error'] as const)
        expect(() => ensureAction({ ...capable, phase }, action)).toThrow(ConflictException);
    }
    expect(() => ensureAction(capable, { ...rename, expectedTitle: 'older' })).toThrow(
      ConflictException,
    );
    expect(() => ensureAction(capable, { ...pause, expectedRevision: 'r0' })).toThrow(
      ConflictException,
    );
    expect(() => ensureAction(capable, { ...pause, operation: 'cancel' })).toThrow(
      ConflictException,
    );
    expect(() => ensureAction({ ...capable, phase: 'unloaded', turnId: null }, pause)).toThrow(
      ConflictException,
    );
  });
  it('limits controls to idle sessions and native choices without turning /compact into text', () => {
    const controls = {
      model: 'current',
      models: [{ id: 'current', efforts: ['high'] }],
      compact: true,
      accessModes: ['readOnly' as const],
    };
    const capable = { ...active, capabilities: { ...capabilities, controls } };
    const idle = { ...capable, phase: 'idle', turnId: null } as const;
    const actions: RemoteAction[] = [
      { kind: 'compact' },
      { kind: 'settings', change: { type: 'effort', value: 'high' } },
      { kind: 'settings', change: { type: 'access', value: 'readOnly' } },
      { kind: 'settings', change: { type: 'model', value: 'current', effort: 'high' } },
    ];
    for (const action of actions) {
      expect(() => ensureAction(idle, action)).not.toThrow();
      expect(() => ensureAction({ ...idle, capabilities }, action)).toThrow(ConflictException);
      for (const phase of ['active', 'approval', 'input', 'unknown', 'unloaded'] as const)
        expect(() => ensureAction({ ...capable, phase }, action)).toThrow(ConflictException);
    }
    expect(() =>
      ensureAction(idle, {
        kind: 'settings',
        change: { type: 'access', value: 'dangerFullAccess' },
      }),
    ).toThrow(ConflictException);
    expect(() =>
      ensureAction(idle, { kind: 'settings', change: { type: 'effort', value: 'unsupported' } }),
    ).toThrow(ConflictException);
    expect(() => ensureAction(capable, { ...send, text: ' /compact ' })).toThrow(ConflictException);
  });
  it('checks image, file and reference capabilities independently of native access', () => {
    const item = { kind: 'image' as const, id: 'image', name: 'preview.png' };
    const fetch: RemoteAction = { kind: 'fetch', messageId: '1', attachmentId: 'ref' };
    const media = { images: true, files: false, fetch: true };
    const capable = { ...active, capabilities: { ...capabilities, media } };
    const image = { ...send, text: '', attachments: [item] } as Extract<
      RemoteAction,
      { kind: 'send' }
    >;
    expect(() => ensureAction(active, fetch)).toThrow(ConflictException);
    expect(() => ensureAction(capable, fetch)).not.toThrow();
    expect(() => ensureAction(active, image)).toThrow(ConflictException);
    expect(() => ensureAction(capable, image)).not.toThrow();
    expect(() =>
      ensureAction(capable, { ...image, attachments: [item, { ...item, kind: 'file' }] }),
    ).toThrow(ConflictException);
  });
  it('binds native input to an idle Antigravity workspace even with known permissions elsewhere', () => {
    const idle = {
      ...active,
      phase: 'idle',
      turnId: null,
      capabilities: { ...capabilities, access: undefined },
    } as const;
    const input = {
      ...send,
      mode: 'auto',
      expectedTurnId: null,
      antigravityAccess: 'native',
    } as const;
    expect(() => ensureAction(idle, input, 'antigravity')).not.toThrow();
    expect(() => ensureAction(idle, input)).toThrow(ConflictException);
    expect(() => ensureAction({ ...idle, phase: 'input' }, input, 'antigravity')).toThrow(
      ConflictException,
    );
    expect(() => ensureAction(idle, { ...input, mode: 'steer' }, 'antigravity')).toThrow(
      ConflictException,
    );
    expect(() =>
      ensureAction(idle, { ...input, confirmUnknownAccess: true }, 'antigravity'),
    ).toThrow(ConflictException);
    for (const harness of [
      'codex',
      'kimi-desktop',
      'kimi-web',
      'claude-code',
      'deepseek-harness',
    ] as const)
      expect(() => ensureAction({ ...idle, capabilities }, input, harness)).toThrow(
        ConflictException,
      );
  });
  it.each([
    undefined,
    { sandbox: 'unknown', approval: 'never' } as const,
    { sandbox: 'readOnly', approval: 'unknown' } as const,
  ])('requires one explicit confirmation for unknown native permissions %j', (access) => {
    const live = { ...active, capabilities: { ...capabilities, access } };
    const idle = { ...live, phase: 'idle', turnId: null } as const;
    const start = { ...send, mode: 'auto', expectedTurnId: null } as const;
    expect(() => ensureAction(live, send)).toThrow(ConflictException);
    expect(() => ensureAction(idle, start)).toThrow(ConflictException);
    expect(() => ensureAction(live, { ...send, confirmUnknownAccess: true })).not.toThrow();
    expect(() => ensureAction(idle, { ...start, confirmUnknownAccess: true })).not.toThrow();
    expect(() =>
      ensureAction(live, { ...send, expectedTurnId: 'old', confirmUnknownAccess: true }),
    ).toThrow(ConflictException);
    expect(() => ensureAction(live, { kind: 'stop', expectedTurnId: 'turn' })).not.toThrow();
  });
  it.each([
    { live: false, leaseId: 'current' },
    { live: true, leaseId: 'replaced' },
  ])('rejects stale keepalive %j without writing', async (row) => {
    const connection = { query: jest.fn().mockResolvedValue({ rows: [row] }) };
    const tx = new RemoteTransaction(connection);
    await expect(
      tx.renew({ ownerId: 'owner', endpointId: 'id', leaseId: 'current' }),
    ).rejects.toThrow('Stale remote lease');
    expect(connection.query).toHaveBeenCalledTimes(1);
  });
});

describe('Remote private SSE lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function fixture() {
    const transaction = jest.fn().mockResolvedValue([{ id: 'owner' }]);
    const decode = jest.fn().mockReturnValue({ sub: 'owner', exp: 60 });
    const signals = new RemoteSignals(
      { transaction } as unknown as RemoteStore,
      { decode } as unknown as JwtService,
    );
    // Leave finish/close delivery under test control, including after end().
    const res = Object.assign(new EventEmitter(), {
      set: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      end: jest.fn(),
      destroy: jest.fn(),
    });
    const subscribe = () => signals.subscribe('owner', 'Bearer signed', res as unknown as Response);
    return { signals, res, subscribe, transaction, decode };
  }

  it('projects only current, authorized Antigravity targets and drops missing or superseded offers', () => {
    const { signals } = fixture();
    const channel: Channel = {
      ownerId: 'owner',
      endpointId: 'device',
      leaseId: 'first',
      socket: { readyState: 1, close: jest.fn() } as unknown as Channel['socket'],
      antigravityNativeInput: true,
      antigravityProjects: new Map(),
    };
    const scope = { installationId: 'desktop', workspaceId: 'work' };
    const ag = { ...scope, label: 'Project', harness: 'antigravity', create: false };
    const offer = { ...scope, project: 'a'.repeat(64) };
    const project = () => signals.projectWorkspace('device', 'first', ag, true);
    signals.register(channel);
    for (const workspace of [
      { ...ag, installationId: 'other' },
      { ...ag, workspaceId: 'other' },
      { ...ag, harness: 'codex' },
      { ...ag, create: true },
    ]) {
      expect(signals.replaceAntigravityProjects(channel, [workspace], [offer])).toBe(false);
      expect(project()).toEqual(ag);
    }
    expect(signals.replaceAntigravityProjects(channel, [ag], [offer])).toBe(true);
    expect(signals.replaceAntigravityProjects(channel, [ag], [{ ...offer }])).toBe(false);
    expect(project()).toEqual({ ...ag, antigravityProject: offer.project });
    expect(signals.projectWorkspace('device', 'first', ag)).toEqual(ag);
    expect(signals.replaceAntigravityProjects(channel, [ag], undefined)).toBe(true);
    expect(project()).toEqual(ag);
    signals.replaceAntigravityProjects(channel, [ag], [offer]);
    expect(signals.supportsAntigravityNativeInput('device', 'first')).toBe(true);
    const replacement = {
      ...channel,
      leaseId: 'second',
      antigravityProjects: undefined,
      antigravityNativeInput: false,
    };
    signals.register(replacement);
    expect(signals.supportsAntigravityNativeInput('device', 'first')).toBe(false);
    expect(signals.supportsAntigravityNativeInput('device', 'second')).toBe(false);
    expect(signals.replaceAntigravityProjects(channel, [ag], [offer])).toBe(false);
    expect(signals.replaceAntigravityProjects(replacement, [ag], [offer])).toBe(false);
    expect(project()).toEqual(ag);
    expect(signals.projectWorkspace('device', 'second', ag, true)).toEqual(ag);
  });

  it('sends owner hints and a heartbeat, then immediately detaches on revocation', async () => {
    const { signals, res, subscribe } = fixture();
    subscribe();
    expect(res.write).toHaveBeenCalledWith('data: {"type":"refresh"}\n\n');
    signals.refresh('other');
    await jest.advanceTimersByTimeAsync(15_000);
    expect(res.write).toHaveBeenNthCalledWith(2, ': heartbeat\n\n');
    signals.revoke('owner');
    expect(res.write).toHaveBeenNthCalledWith(3, 'data: {"type":"revoked"}\n\n');
    signals.refresh('owner');
    signals.onModuleDestroy();
    res.emit('finish');
    res.emit('close');
    expect(res.write).toHaveBeenCalledTimes(3);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    { destroyed: true },
    { closed: true },
    { socket: { destroyed: true } },
    { writableEnded: true },
    { headersSent: true },
  ])('ignores a response already unavailable after authentication %j', (state) => {
    const { signals, res, subscribe } = fixture();
    Object.assign(res, state);
    subscribe();
    signals.onModuleDestroy();
    expect(res.set).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['success', 'failure'])('ignores heartbeat %s after close', async (outcome) => {
    const { signals, res, subscribe, transaction } = fixture();
    if (outcome === 'failure') transaction.mockRejectedValueOnce(new Error('database offline'));
    subscribe();
    // Advance synchronously to stop at await before the transaction settles.
    jest.advanceTimersByTime(15_000);
    expect(transaction).toHaveBeenCalledTimes(1);
    res.emit('close');
    await Promise.resolve();
    signals.refresh('owner');
    signals.onModuleDestroy();
    expect(res.write).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ends once on JWT expiry despite a pending heartbeat and delayed close', async () => {
    const { signals, res, subscribe, decode, transaction } = fixture();
    decode.mockReturnValue({ sub: 'owner', exp: 16 });
    subscribe();
    jest.advanceTimersByTime(16_000);
    await Promise.resolve();
    signals.onModuleDestroy();
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(res.write).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['inactive', 'backpressure'])('stops a stream on %s', async (reason) => {
    const { res, subscribe, transaction } = fixture();
    if (reason === 'inactive') transaction.mockResolvedValueOnce([]);
    else res.write.mockReturnValueOnce(false);
    subscribe();
    await jest.advanceTimersByTimeAsync(15_000);
    expect(transaction).toHaveBeenCalledTimes(reason === 'inactive' ? 1 : 0);
    expect(res.write).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('cleans up a failed response before the first event', () => {
    const { res, subscribe } = fixture();
    res.flushHeaders.mockImplementation(() => res.emit('error', new Error('broken pipe')));
    subscribe();
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([false, true])('handles a flush failure with headersSent=%s', (headersSent) => {
    const { res, subscribe } = fixture();
    res.flushHeaders.mockImplementation(() => {
      Object.assign(res, { headersSent });
      throw new Error('flush failed');
    });
    if (headersSent) expect(subscribe).not.toThrow();
    else expect(subscribe).toThrow('flush failed');
    expect(res.destroy).toHaveBeenCalledTimes(headersSent ? 1 : 0);
    expect(res.write).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});
