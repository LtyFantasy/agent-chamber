/** RH-21a/b. Loopback WS and real scoped Agent keys over an isolated PostgreSQL database. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Global, INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActorType, API_PREFIX, UserRole } from '@agent-chamber/shared';
import {
  collaborationProjectKey,
  serverFrameSchema,
  type CollaborationPolicy,
  type DeviceFrame,
  type DeviceSession,
  type RemoteMessage,
  type RemoteWorkspace,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import request = require('supertest');
import { DataSource } from 'typeorm';
import { WebSocket } from 'ws';
import { CommonModule } from '../src/common/common.module';
import { PermissionModule } from '../src/common/permission.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { ApiKeyScopeGuard } from '../src/common/guards/api-key-scope.guard';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { ApiKeyAuthService } from '../src/common/services/api-key-auth.service';
import * as entities from '../src/database/entities';
import { Actor, Agent, ApiKey, User } from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { JwtStrategy } from '../src/modules/auth/jwt.strategy';
import { RemoteModule } from '../src/modules/remote/remote.module';
import { RemoteStore } from '../src/modules/remote/remote.store';
import { AttachmentStorageService } from '../src/modules/attachments/storage.service';
import { RemoteObjectStorage } from '../src/modules/attachments/attachment-storage.module';
import { DB_CONFIG } from './db-config';
import { describeDb } from './require-db.guard';

const secret = randomUUID();
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([User, Agent, ApiKey]), JwtModule.register({ secret })],
  providers: [
    { provide: ConfigService, useValue: new ConfigService({ jwt: { secret } }) },
    JwtStrategy,
    ApiKeyAuthService,
  ],
  exports: [ConfigService, ApiKeyAuthService, JwtModule],
})
class DirectoryAuthModule {}

const defaults = { directory: true, activity: true, messageLimit: 10, wake: true, steer: false };
const denied = { directory: false, activity: false, messageLimit: 0, wake: false, steer: false };
const api = API_PREFIX + '/agent-presence';
const sessions = api + '/sessions';
const cwd = 'D:\\Code\\hument';
const project = (): RemoteWorkspace => ({
  installationId: randomUUID(),
  workspaceId: randomUUID(),
  projectId: randomUUID(),
  label: 'hument',
  harness: 'codex',
  create: false,
});
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
function sample(w: RemoteWorkspace, n: number): DeviceSession {
  return {
    installationId: w.installationId,
    workspaceId: w.workspaceId,
    nativeId: 'native-' + n,
    runtimeId: 'runtime-private',
    title: 'legacy first prompt',
    phase: 'idle',
    turnId: null,
    updatedAt: at(50),
    approvals: [],
    capabilities: {
      access: { sandbox: 'workspaceWrite', approval: 'on-request' },
      send: true,
      busySend: 'steer',
      stop: true,
      approve: true,
      resume: false,
    },
    directory: {
      os: 'win32',
      projectRoot: 'D:\\Code',
      cwd,
      origin: false,
      createdAt: at(-5),
      lastActivityAt: at(n),
    },
  };
}

const line = (n: number): RemoteMessage => ({
  messageId: 'native-chat-' + n,
  turnId: 'turn',
  at: at(n),
  status: 'completed',
  role: n % 2 ? 'user' : 'assistant',
  text: 'line ' + n,
});

describeDb('Remote directory and read-only session views', () => {
  let app: INestApplication;
  let db: DataSource;
  let owner: string;
  let reader: { id: string; key: string };
  let outsider: typeof reader;
  let worker: typeof reader;
  const actors: string[] = [];
  const sockets = new Set<WebSocket>();

  async function actor(type: ActorType) {
    const row = await db
      .getRepository(Actor)
      .save({ type, status: 'active', displayName: 'Directory' });
    actors.push(row.id);
    return row;
  }
  async function human() {
    const person = await actor(ActorType.HUMAN);
    await db.getRepository(User).save({
      id: person.id,
      actor: person,
      username: 'rh' + person.id,
      email: person.id + '@example.invalid',
      role: UserRole.EDITOR,
    });
    return person.id;
  }
  async function agent(ownerId: string, scope: 'read' | 'write' = 'read') {
    const bot = await actor(ActorType.AGENT);
    const id = bot.id;
    await db.getRepository(Agent).save({
      id,
      actor: bot,
      ownerId,
      name: 'rh' + id,
      webhookEvents: [],
      capabilities: null,
      modelConfig: {},
      rateLimit: {},
    });
    const key = randomUUID();
    await db.getRepository(ApiKey).save({
      agentId: id,
      keyPrefix: key.slice(0, 8),
      keyHash: createHash('sha256').update(key).digest('hex'),
      name: 'Directory reader',
      permissions: { scopes: [scope] },
    });
    return { id, key };
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...DB_CONFIG,
          entities: Object.values(entities),
          synchronize: false,
          logging: false,
          namingStrategy: new SnakeNamingStrategy(),
        }),
        DirectoryAuthModule,
        CommonModule,
        PermissionModule,
        EventEmitterModule.forRoot(),
        RemoteModule,
      ],
      providers: [
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: ApiKeyScopeGuard },
        { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    })
      .overrideProvider(AttachmentStorageService)
      .useValue({})
      .overrideProvider(RemoteObjectStorage)
      .useValue({})
      .compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix(API_PREFIX);
    app.useWebSocketAdapter(new WsAdapter(app));
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.listen(0, '127.0.0.1');
    db = app.get(DataSource);
    owner = await human();
    reader = await agent(owner);
    worker = await agent(owner);
    outsider = await agent(await human());
  }, 30000);

  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    try {
      if (!db?.isInitialized || !actors.length) return;
      await db.transaction(async (manager) => {
        const query = (sql: string) => manager.query(sql, [actors]);
        const endpoints = 'SELECT id FROM remote_endpoints WHERE owner_user_id=ANY($1::uuid[])';
        const ids = 'SELECT id FROM remote_sessions WHERE endpoint_id IN (' + endpoints + ')';
        for (const table of ['remote_turns', 'remote_messages', 'remote_approvals']) {
          await query('DELETE FROM ' + table + ' WHERE session_id IN (' + ids + ')');
        }
        for (const table of [
          'remote_commands',
          'remote_session_events',
          'remote_sessions',
          'remote_endpoint_credentials',
        ]) {
          await query('DELETE FROM ' + table + ' WHERE endpoint_id IN (' + endpoints + ')');
        }
        await query('DELETE FROM remote_endpoints WHERE owner_user_id=ANY($1::uuid[])');
        await query('DELETE FROM audit_logs WHERE actor_id=ANY($1::uuid[])');
        await query('DELETE FROM api_keys WHERE agent_id=ANY($1::uuid[])');
        for (const table of ['agents', 'users', 'actors'])
          await query('DELETE FROM ' + table + ' WHERE id=ANY($1::uuid[])');
      });
    } finally {
      await app?.close();
    }
  });

  const http = () => request(app.getHttpServer());
  const bearer = () => 'Bearer ' + app.get(JwtService).sign({ sub: owner });
  const read = (path: string, by = reader) => http().get(path).set('X-API-Key', by.key);
  const list = async (params: object, by = reader) =>
    (await read(sessions, by).query(params).expect(200).expect('Cache-Control', 'no-store')).body
      .data;
  const activity = (id: string, by = reader) => read(sessions + '/' + id + '/activity', by);
  const messages = (id: string, limit: number, by = reader) =>
    read(sessions + '/' + id + '/messages', by).query({ limit });
  const save = (path: string, data: object) =>
    http()
      .post(API_PREFIX + '/remote' + path)
      .set('Authorization', bearer())
      .send(data)
      .expect(201);

  /** The store issues a real credential. A command instead of an ACK fails the test. */
  async function device(workspaces: RemoteWorkspace[], idleWake = false) {
    const token = 'rh1_' + randomBytes(32).toString('base64url');
    const endpointId = await app
      .get(RemoteStore)
      .transaction((tx) => tx.createEndpoint(owner, 'Test laptop', token, workspaces));
    const socket = new WebSocket((await app.getUrl()).replace('http://', 'ws://') + '/ws/remote', {
      headers: {
        Authorization: 'Bearer ' + token,
        'X-Chamber-Directory': '1',
        'X-Chamber-Presence': '1',
        'X-Chamber-Collaboration': '1',
        'X-Chamber-Claude': '1',
        'X-Chamber-Dsh': '1',
        ...(idleWake && { 'X-Chamber-Idle-Wake': '1' }),
        'X-Chamber-Discovery': '1',
        'X-Chamber-Offline': '1',
      },
    });
    sockets.add(socket);
    await once(socket, 'open');
    const commands: unknown[] = [];
    socket.on('message', (data) => {
      if (JSON.parse(data.toString()).type === 'command') commands.push(true);
    });
    const send = async (frame: DeviceFrame) => {
      const next = once(socket, 'message', { signal: AbortSignal.timeout(4000) });
      socket.send(JSON.stringify(frame));
      const [raw] = await next;
      return serverFrameSchema.parse(JSON.parse(raw.toString()));
    };
    expect(await send({ type: 'hello', version: 1, workspaces })).toMatchObject({
      type: 'ready',
      directory: true,
    });
    const path = '/endpoints/' + endpointId + '/collaboration';
    const policy = async (change: Partial<CollaborationPolicy>) => {
      const current = (
        await http()
          .get(API_PREFIX + '/remote' + path)
          .set('Authorization', bearer())
          .expect(200)
      ).body.data;
      await save(path, { ...current, ...change });
    };
    let seq = 0;
    const streamId = randomUUID();
    async function report(
      session: DeviceSession,
      messages: RemoteMessage[] = [],
      turnOutcomes?: SessionUpdate['turnOutcomes'],
    ) {
      expect(
        await send({
          type: 'update',
          streamId,
          seq: ++seq,
          update: { session, messages, turnOutcomes },
        }),
      ).toEqual({ type: 'ack', streamId, seq });
    }
    async function observe(rows: DeviceSession[]) {
      const observations = rows.map(
        ({ nativeId, workspaceId, installationId, runtimeId, turnId, phase }, index) => ({
          nativeId,
          workspaceId,
          installationId,
          runtimeId,
          turnId,
          phase,
          observedAt: new Date(Date.now() - (index === 4 ? 31000 : 0)).toISOString(),
        }),
      );
      expect(
        await send({ type: 'ping', presence: { streamId, through: seq, observations } }),
      ).toEqual({ type: 'pong' });
    }
    return { endpointId, policy, report, observe, commands, socket };
  }

  it('shows tool-only progress by default and pages only the last 100 dialogue messages on demand', async () => {
    const w = project();
    const d = await device([w]);
    const active = { ...sample(w, 0), phase: 'active' as const, turnId: 'turn' };
    const history = Array.from({ length: 103 }, (_, n) => line(n));
    for (let start = 0; start < history.length; start += 20) {
      await d.report(active, history.slice(start, start + 20));
    }
    await d.report(active, [
      { ...line(103), role: 'tool', text: 'Command · compiling', status: 'streaming' },
    ]);
    await d.observe([active]);
    const [entry] = (await list({ endpointId: d.endpointId })).items;
    expect(entry).toMatchObject({
      messageLimit: 100,
      canReadActivity: true,
      wake: true,
      canNotifyNow: false,
      canWaitForIdle: true,
    });
    const progress = (await activity(entry.sessionId).expect(200)).body.data;
    expect(progress).toMatchObject({ phase: 'active', currentOperations: [{ kind: 'Command' }] });
    expect(JSON.stringify(progress)).not.toMatch(/compiling|line 102/);
    let page = (await messages(entry.sessionId, 1).expect(200)).body.data;
    expect(page.windowLimit).toBe(100);
    expect(page.items.map((m: RemoteMessage) => m.text)).toEqual([
      'line 102',
      'Command · compiling',
    ]);
    const texts = [page.items[0].text];
    for (let n = 0; n < 2; n++) {
      expect(page.hasMore).toBe(true);
      page = (await messages(entry.sessionId, 50).query({ before: page.nextCursor }).expect(200))
        .body.data;
      texts.unshift(...page.items.map((m: RemoteMessage) => m.text));
    }
    expect(page.hasMore).toBe(false);
    expect(texts).toEqual(history.slice(3).map((m) => m.text));
    expect(d.commands).toEqual([]);
  });

  it('finds ten unbound candidates, reads only the selected work and never queues an open', async () => {
    const w = project();
    const sameLabel = { ...project(), installationId: w.installationId };
    const d = await device([w, sameLabel]);
    await d.policy({ defaults }); // This test deliberately narrows the window to ten messages.
    const other = await device([w]);
    await other.report(sample(w, 42));
    const entries = Array.from({ length: 10 }, (_, n) => sample(w, n));
    const [active, done, waiting, catalog, expired, sensitive] = entries;
    active.phase = 'active';
    active.turnId = 'turn';
    active.activity = {
      turnId: 'turn',
      startedAt: at(0),
      steps: [{ step: 'Check Hument import', status: 'inProgress' }],
    };
    active.directory!.origin = true;
    waiting.phase = 'approval';
    waiting.turnId = 'approve';
    catalog.phase = 'unloaded';
    catalog.capabilities = {
      offline: 'catalog',
      send: false,
      approve: false,
      stop: false,
      resume: false,
      busySend: 'none',
    };
    expired.directory!.lastActivityAt = undefined;
    sensitive.title = '第一句话就是原生标题';
    entries[6].directory!.lastActivityAt = at(7); // tie across a cursor boundary
    const chats = Array.from({ length: 12 }, (_, n) => line(n));
    await d.report(active, [
      ...chats,
      { ...line(12), status: 'streaming' },
      { ...line(13), role: 'tool', text: 'Command · private arguments', status: 'streaming' },
      { ...line(14), role: 'system', text: 'private reasoning' },
      { ...line(15), role: 'user', text: '【Agent Chamber · Topic 提醒】private input' },
    ]);
    await d.report(done, chats, [{ turnId: 'turn', status: 'completed' }]);
    for (const s of entries.slice(2)) await d.report(s);
    const sibling = sample(sameLabel, 12);
    sibling.directory!.cwd = cwd + '-old';
    await d.report(sibling);
    const old = sample(w, 15);
    delete old.directory;
    await d.report(old);
    await d.observe(entries);

    const params = {
      endpointId: d.endpointId,
      harness: 'codex',
      installationId: w.installationId,
      cwd: 'd:/CODE/HUMENT/',
      projectRoot: 'D:/code',
      limit: 3,
    };
    const found: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    do {
      const page = await list({ ...params, ...(cursor ? { cursor } : {}) });
      expect(page).not.toHaveProperty('total');
      expect(page.timeSources).toMatchObject({
        lastActivityAt: 'native',
        syncedAt: 'chamber',
        confirmedAt: 'connector',
      });
      expect(page.items.length).toBeLessThanOrEqual(3);
      expect(page.hasMore).toBe(!!page.nextCursor);
      found.push(...page.items);
      expect(found.length).toBeLessThanOrEqual(10);
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(found.map((row) => row.sessionId)).size).toBe(10);
    expect(found.map((row) => row.lastActivityAt)).toEqual([
      ...[9, 8, 7, 7, 5, 3, 2, 1, 0].map(at),
      null,
    ]);
    expect(
      found.every(
        (row) => row.agentId === null && row.primary === null && row.syncedAt && row.cwd === cwd,
      ),
    ).toBe(true);
    expect(JSON.stringify(found)).not.toMatch(
      /private|native-|Bearer|line |runtimeId|turnId|capabilities|attachments/i,
    );
    expect(found[0]).toMatchObject({
      endpointName: 'Test laptop',
      os: 'win32',
      messageLimit: 10,
      canReadActivity: true,
    });
    expect(found.at(-1)).toMatchObject({
      freshness: 'expired',
      phase: 'unknown',
      confirmedAt: null,
      canNotifyNow: false,
    });
    expect(found.find((row) => row.lastActivityAt === at(5))?.title).toBe('第一句话就是原生标题');
    const byTime = (n: number) => found.find((row) => row.lastActivityAt === at(n))!;
    expect(byTime(0)).toMatchObject({
      phase: 'active',
      loaded: true,
      online: true,
      canNotifyNow: false,
      canWaitForIdle: true,
      originSupported: true,
    });
    expect(byTime(1)).toMatchObject({ phase: 'idle', canNotifyNow: true, originSupported: false });
    expect(byTime(2)).toMatchObject({
      phase: 'approval',
      canNotifyNow: false,
      canWaitForIdle: true,
    });
    expect(byTime(3)).toMatchObject({ phase: 'unloaded', loaded: false, canNotifyNow: false });
    expect(
      (await list({ endpointId: d.endpointId, projectId: sameLabel.projectId })).items,
    ).toHaveLength(1);
    expect((await list({ endpointId: d.endpointId, harness: 'kimi-web' })).items).toEqual([]);
    expect((await list({ endpointId: other.endpointId, cwd })).items).toHaveLength(1);
    const all = await list({ endpointId: d.endpointId, projectId: w.projectId });
    expect(all.items).toHaveLength(11);
    expect(all.items).toContainEqual(
      expect.objectContaining({
        os: null,
        title: 'legacy first prompt',
        cwd: null,
        lastActivityAt: null,
      }),
    );
    expect((await list({ endpointId: d.endpointId }, outsider)).items).toEqual([]);

    const id = String(byTime(0).sessionId);
    const completed = String(byTime(1).sessionId);
    const offline = String(byTime(3).sessionId);
    await activity(id, outsider).expect(404);
    await messages(id, 5, outsider).expect(404);
    await read(api + '/' + worker.id + '/activity')
      .query({ sessionId: id })
      .expect(404);
    const progress = (await activity(id).expect(200)).body.data;
    expect(progress).toMatchObject({
      agentId: null,
      currentStep: 'Check Hument import',
      phase: 'active',
      currentOperations: [{ kind: 'Command' }],
      lastTurnOutcome: null,
    });
    expect(JSON.stringify(progress)).not.toContain('private arguments');
    expect((await activity(completed).expect(200)).body.data).toMatchObject({
      phase: 'idle',
      currentStep: null,
      lastTurnOutcome: { status: 'completed' },
    });
    const first = (await messages(id, 5).expect(200)).body.data;
    // 原生历史按用户与助手消息计窗。工具与系统记录保持原位，提醒也是用户消息。
    expect(first.items).toMatchObject([
      ...[9, 10, 11, 12].map((n) => ({ text: 'line ' + n })),
      { role: 'tool', text: 'Command · private arguments', redacted: false },
      { role: 'system', text: 'private reasoning', redacted: false },
      { role: 'user', text: '【Agent Chamber · Topic 提醒】private input', redacted: false },
    ]);
    expect(first.items[3].status).toBe('streaming');
    const older = (await messages(id, 50).query({ before: first.nextCursor }).expect(200)).body
      .data;
    expect(older.items.map((m: RemoteMessage) => m.text)).toEqual(
      [4, 5, 6, 7, 8].map((n) => 'line ' + n),
    );
    expect(older.hasMore).toBe(false);
    expect((await messages(completed, 10).expect(200)).body.data.items).toHaveLength(10);
    expect((await messages(offline, 5).expect(200)).body.data).toMatchObject({
      items: [],
      incomplete: true,
      historyGap: 'catalog_only',
      source: 'synced_snapshot',
    });
    await d.report(active, [{ ...line(12), text: 'verified' }]);
    const merged = (await messages(id, 2).expect(200)).body.data;
    expect(merged.items).toEqual([
      expect.objectContaining({ id: first.items[3].id, text: 'verified', status: 'completed' }),
      ...first.items.slice(4),
    ]);
    expect(merged.lastActivityAt).toBe(at(0));
    expect(d.commands).toEqual([]);
    d.socket.close();
    await once(d.socket, 'close');
    expect((await activity(id).expect(200)).body.data).toMatchObject({
      phase: 'unknown',
      lastKnownPhase: 'active',
      currentStep: null,
    });
    expect((await messages(id, 2).expect(200)).body.data.items[0].text).toBe('verified');
    expect((await list({ endpointId: d.endpointId, cwd })).items[0]).toMatchObject({
      online: false,
      loaded: null,
      canNotifyNow: false,
      freshness: 'offline',
    });
    expect(
      await db.query('SELECT id FROM remote_commands WHERE endpoint_id=$1', [d.endpointId]),
    ).toEqual([]);
  }, 30000);

  it.each(['linux', 'darwin'] as const)(
    'matches only the exact %s cwd and keeps project roots distinct',
    async (os) => {
      const w = project();
      const d = await device([w]);
      const s = sample(w, 1);
      s.directory = { os, cwd: '/tmp/Hument/src', projectRoot: '/tmp/Hument', origin: false };
      await d.report(s);
      const params = { endpointId: d.endpointId };
      expect(
        (await list({ ...params, projectRoot: '/tmp/Hument', cwd: '/tmp/Hument/src/' })).items,
      ).toHaveLength(1);
      for (const path of ['/tmp/Hument', '/tmp/hument/src', '/tmp/Hument\\src']) {
        expect((await list({ ...params, cwd: path })).items).toEqual([]);
      }
    },
  );

  it('rechecks each reader, project exception and authorization generation on every page', async () => {
    const w = project();
    const d = await device([w]);
    await d.report(sample(w, 0), [line(1), line(2), line(3)]);
    await d.report(sample(w, 1), [line(4), line(5), line(6)]);
    const query = { endpointId: d.endpointId, limit: 1 };
    const page = await list(query);
    const id = page.items[0].sessionId;
    const before = (await messages(id, 1).expect(200)).body.data.nextCursor;
    const projects = [{ projectKey: collaborationProjectKey(w), access: denied }];
    await d.policy({ projects });
    await read(sessions)
      .query({ ...query, cursor: page.nextCursor })
      .expect(409);
    expect((await list(query)).items).toEqual([]);
    await messages(id, 1).query({ before }).expect(404);
    await activity(id).expect(404);
    await d.policy({ projects: [], defaults: { ...defaults, activity: false, messageLimit: 2 } });
    await activity(id).expect(404);
    await messages(id, 1).query({ before }).expect(409);
    expect((await messages(id, 10).expect(200)).body.data.items).toHaveLength(2);
    await d.policy({ defaults: { ...defaults, messageLimit: 0 } });
    await activity(id).expect(200);
    await messages(id, 1).expect(404);
    await d.policy({ paused: true });
    expect((await list(query)).items).toEqual([]);
    await activity(id).expect(404);

    await d.policy({ paused: false, defaults });
    const teammate = await agent(owner);
    const permission = {
      readerId: teammate.id,
      activity: true,
      messageLimit: 1,
      notify: false,
      wake: false,
      steer: false,
      topicIds: [],
    };
    const path = '/sessions/' + id + '/binding';
    const input = {
      version: null,
      agentId: worker.id,
      primary: true,
      readerIds: [reader.id, teammate.id],
      permissions: [permission],
    };
    const { version } = (await save(path, input)).body.data;
    for (const patch of [
      { readerIds: [...input.readerIds, outsider.id] },
      { agentId: outsider.id },
    ]) {
      await http()
        .post(API_PREFIX + '/remote' + path)
        .set('Authorization', bearer())
        .send({ ...input, version, ...patch })
        .expect(404);
    }
    // Old rows must not restore cross-user access, or interfere with valid readers.
    await db.query(
      'INSERT INTO remote_presence_grants(binding_version,reader_id,activity,message_limit) VALUES($1,$2,true,10)',
      [version, outsider.id],
    );
    const current = (
      await http()
        .get(API_PREFIX + '/remote' + path)
        .set('Authorization', bearer())
        .expect(200)
    ).body.data;
    expect(current).toMatchObject({ version, permissions: [permission] });
    expect(current.readerIds.sort()).toEqual(input.readerIds.sort());
    const bound = (await list(query)).items[0];
    expect(bound).toMatchObject({
      sessionId: id,
      agentId: worker.id,
      primary: true,
      canReadActivity: false,
      messageLimit: 0,
      wake: false,
    });
    await messages(id, 1).expect(404);
    await activity(id).expect(404);
    expect((await list(query, outsider)).items).toEqual([]);
    expect(
      (await read(api, outsider).query({ agentIds: worker.id }).expect(200)).body.data.items[0],
    ).toMatchObject({ visible: 0, primary: null });
    expect(
      (await read(api + '/' + worker.id + '/sessions', outsider).expect(200)).body.data.items,
    ).toEqual([]);
    await messages(id, 1, outsider).expect(404);
    await activity(id, outsider).expect(404);
    await read(api + '/' + worker.id + '/activity', outsider).expect(404);
    expect((await messages(id, 10, teammate).expect(200)).body.data.items).toHaveLength(1);
    await activity(id, teammate).expect(200);
    await read(api + '/' + worker.id + '/activity', teammate).expect(200);
    await db.query('UPDATE remote_sessions SET scope_blocked=true WHERE id=$1', [id]);
    await messages(id, 1, teammate).expect(404);
    await activity(id, teammate).expect(404);
    await read(api + '/' + worker.id + '/activity', teammate).expect(404);
    expect((await list(query)).items[0].sessionId).not.toEqual(id);
    await save('/endpoints/' + d.endpointId + '/revoke', {});
    expect((await list(query)).items).toEqual([]);
  }, 30000);

  it.each(['codex', 'kimi-web', 'kimi-desktop', 'deepseek-harness', 'claude-code'])(
    'negotiates first contact per lease for %s without opening the directory or widening Web sends',
    async (harness) => {
      const sender = await agent(owner, 'write');
      const workspace = { ...project(), harness };
      const origin = { ...project(), harness: harness === 'codex' ? 'kimi-web' : 'codex' };
      // All rows share one owner. The sender's native address must identify
      // exactly one live thread across every endpoint in the matrix.
      const source = { ...sample(origin, 301), nativeId: randomUUID() };
      const target = sample(workspace, 302);
      target.capabilities = {
        send: false,
        busySend: 'none',
        resume: true,
        approve: false,
        stop: false,
        access: { sandbox: 'unknown', approval: 'unknown' },
      };
      if (harness === 'claude-code') {
        target.capabilities.claude = 'catalog';
        target.capabilities.resume = false;
        delete target.capabilities.access;
      }
      const legacy = await device([workspace]);
      await legacy.report(target);
      await legacy.observe([target]);
      const oldTarget = (await list({ endpointId: legacy.endpointId })).items[0];
      expect(oldTarget).toMatchObject({
        phase: 'idle',
        directAllowed: true,
        canNotifyNow: false,
      });

      const d = await device([workspace, origin], true);
      await d.report(source);
      await d.report(target);
      const directory = async () =>
        (await list({ endpointId: d.endpointId, harness: workspace.harness })).items[0];
      expect(await directory()).toMatchObject({ canNotifyNow: false });
      await d.observe([source, target]);
      const recipient = await directory();
      expect(recipient).toMatchObject({
        loaded: true,
        phase: 'idle',
        originSupported: false,
        canNotifyNow: true,
      });
      expect(d.commands).toHaveLength(0);
      await d.policy({ defaults: { ...defaults, wake: false } });
      expect(await directory()).toMatchObject({ canNotifyNow: false, directAllowed: false });
      await d.policy({ defaults });
      const input = {
        fromHarness: origin.harness,
        fromNativeSessionId: source.nativeId,
        toSessionId: recipient.sessionId,
        clientRequestId: randomUUID(),
        content: 'First contact',
      };
      const send = (payload = input) =>
        http()
          .post(sessions + '/send')
          .set('X-API-Key', sender.key)
          .send(payload)
          .expect(201);
      expect(
        (await send({ ...input, toSessionId: oldTarget.sessionId, clientRequestId: randomUUID() }))
          .body.data,
      ).toMatchObject({ state: 'skipped', reason: 'unsupported' });
      const command = once(d.socket, 'message', { signal: AbortSignal.timeout(8000) });
      const { data } = (await send()).body;
      expect(data.state).toBe('waiting');
      const [frame] = await command;
      expect(serverFrameSchema.parse(JSON.parse(frame.toString()))).toMatchObject({
        type: 'command',
        command: {
          idleWake: true,
          commandId: data.deliveryId,
          target: { nativeId: target.nativeId, runtimeId: target.runtimeId },
          action: { kind: 'send', mode: 'auto', expectedTurnId: null },
        },
      });
      expect((await send()).body.data).toMatchObject({
        deliveryId: data.deliveryId,
        idempotentReplay: true,
      });
      expect(d.commands).toHaveLength(1);
      expect(legacy.commands).toHaveLength(0);
    },
    20000,
  );

  it('requires write scope and expires an unbound direct wait without retaining its body', async () => {
    const sender = await agent(owner, 'write');
    const codex = project();
    const dsh = { ...project(), harness: 'deepseek-harness' };
    const d = await device([codex, dsh]);
    const from = sample(codex, 111);
    const target = sample(dsh, 112);
    target.phase = 'active';
    target.turnId = 'busy';
    await d.report(from);
    await d.report(target);
    await d.observe([from, target]);
    const { items } = await list({ endpointId: d.endpointId, harness: dsh.harness });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ directAllowed: true, canWaitForIdle: true });

    const path = sessions + '/send';
    const input = {
      fromHarness: codex.harness,
      fromNativeSessionId: from.nativeId,
      toSessionId: items[0].sessionId,
      clientRequestId: randomUUID(),
      content: 'Temporary direct body',
    };
    await http().post(path).set('Authorization', bearer()).send(input).expect(403);
    await http().post(path).set('X-API-Key', reader.key).send(input).expect(403);
    const send = () => http().post(path).set('X-API-Key', sender.key).send(input).expect(201);
    const { data } = (await send()).body;
    expect(data).toMatchObject({ state: 'waiting', msgType: 'direct' });
    expect(data).not.toHaveProperty('messageId');
    const [rows] = await db.query(
      'UPDATE remote_topic_deliveries SET expires_at=clock_timestamp() WHERE id=$1 RETURNING direct_payload,message_id',
      [data.deliveryId],
    );
    expect(rows[0].direct_payload).toContain(input.content);
    expect(rows[0].message_id).toBeNull();

    const end = Date.now() + 10000;
    while (Date.now() < end) {
      const [row] = await db.query('SELECT state FROM remote_topic_deliveries WHERE id=$1', [
        data.deliveryId,
      ]);
      if (row.state === 'expired') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect((await send()).body.data).toMatchObject({
      deliveryId: data.deliveryId,
      idempotentReplay: true,
      state: 'expired',
    });
    const [result] = await db.query(
      'SELECT d.direct_payload, m.source_session_id FROM remote_topic_deliveries d JOIN remote_direct_messages m ON m.id=d.direct_message_id WHERE d.id=$1',
      [data.deliveryId],
    );
    expect(result.direct_payload).toBeNull();
    expect(result.source_session_id).toBeTruthy();
    expect(d.commands).toHaveLength(0);
  }, 20000);

  it('validates filters before SQL and never accepts human credentials on the Agent route', async () => {
    await http().get(sessions).set('Authorization', bearer()).expect(403);
    for (const invalid of [
      { endpointId: 'bad' },
      { harness: ['codex', 'kimi-web'] },
      { projectId: 'bad' },
      { cwd: 'relative' },
      { cursor: 'bad' },
      { limit: 0 },
      { limit: 51 },
      { ownerId: owner },
    ]) {
      await read(sessions).query(invalid).expect(400);
    }
    await activity('bad').expect(400);
    await messages(randomUUID(), 0).expect(400);
    await messages(randomUUID(), 51).expect(400);
  });
});
