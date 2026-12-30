import { randomBytes, randomUUID, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { Global, INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { WsAdapter } from '@nestjs/platform-ws';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActorType, API_PREFIX, AuditAction, ErrorCode, UserRole } from '@agent-chamber/shared';
import {
  authorizationStartResultSchema,
  endpointUpdateSchema,
  authorizationPreviewResultSchema,
  authorizationStatusResultSchema,
  authorizationPollResultSchema,
  authorizationClaimResultSchema,
  type AuthorizationStart,
  type AuthorizationPreview,
  serverFrameSchema,
  type Credential,
  type DeviceFrame,
  type DeviceSession,
  type RemoteEndpoint,
  type RemoteWorkspace,
  type RemoteMessage,
  type RemoteAttachment,
  MAX_ATTACHMENT_BYTES,
  OUTPUT_CHUNK_BYTES,
  type RemoteSession,
  type RemoteSnapshot,
  type RemoteTurnOutcome,
} from '@agent-chamber/remote-protocol';
import { DataSource } from 'typeorm';
import { WebSocket } from 'ws';
import request = require('supertest');
import { CommonModule } from '../src/common/common.module';
import { PermissionModule } from '../src/common/permission.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { ApiKeyScopeGuard } from '../src/common/guards/api-key-scope.guard';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { ApiKeyAuthService } from '../src/common/services/api-key-auth.service';
import { JwtStrategy } from '../src/modules/auth/jwt.strategy';
import { AuditService } from '../src/modules/audit/audit.service';
import { RemoteModule } from '../src/modules/remote/remote.module';
import { TopicModule } from '../src/modules/topic/topic.module';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { RemoteDeliveryService } from '../src/modules/remote/remote-delivery.service';
import { AddRemoteCollaboration1793800000000 } from '../src/database/migrations/1793800000000-AddRemoteCollaboration';
import { RemoteAuthorizationsService } from '../src/modules/remote/remote-authorizations.service';
import { RemoteStore } from '../src/modules/remote/remote.store';
import { RemoteAttachmentsService } from '../src/modules/remote/remote-attachments.service';
import { AttachmentStorageService } from '../src/modules/attachments/storage.service';
import { RemoteObjectStorage } from '../src/modules/attachments/attachment-storage.module';
import { makeRealPngBuffer } from '../src/modules/attachments/test-image-fixtures';
import * as entities from '../src/database/entities';
import { Actor, Agent, ApiKey, User } from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { AddRemoteCommandRuntime1793500000000 } from '../src/database/migrations/1793500000000-AddRemoteCommandRuntime';
import { AddRemoteAuthorizations1793600000000 } from '../src/database/migrations/1793600000000-AddRemoteAuthorizations';
import { AddRemoteDiscovery1793900000000 } from '../src/database/migrations/1793900000000-AddRemoteDiscovery';
import { AddRemoteDeviceIdentity1794100000000 } from '../src/database/migrations/1794100000000-AddRemoteDeviceIdentity';
import { AddRemoteCollaborationDefaults1794600000000 } from '../src/database/migrations/1794600000000-AddRemoteCollaborationDefaults';
import { AddRemoteCreationIntent1794200000000 } from '../src/database/migrations/1794200000000-AddRemoteCreationIntent';
import { AddConnectorUpdateReport1794300000000 } from '../src/database/migrations/1794300000000-AddConnectorUpdateReport';
import { DB_CONFIG } from './db-config';
import { describeDb } from './require-db.guard';

const base = API_PREFIX + '/remote';
const secret = randomUUID();

// Make real JWT/key dependencies visible to AuditModule without running the production admin bootstrap.
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([User, Agent, ApiKey]),
    JwtModule.register({ secret, signOptions: { expiresIn: '5m' } }),
  ],
  providers: [
    { provide: ConfigService, useValue: new ConfigService({ jwt: { secret } }) },
    JwtStrategy,
    ApiKeyAuthService,
  ],
  exports: [ConfigService, ApiKeyAuthService, JwtModule],
})
class RemoteTestAuthModule {}
const workspace = {
  installationId: randomUUID(),
  workspaceId: randomUUID(),
  harness: 'example',
  label: 'test',
  create: true,
};
const session: DeviceSession = {
  installationId: workspace.installationId,
  workspaceId: workspace.workspaceId,
  nativeId: 'native',
  runtimeId: 'runtime',
  title: 'Concurrent session',
  phase: 'active',
  turnId: 't1',
  updatedAt: '2026-01-01T00:00:00Z',
  capabilities: {
    access: { sandbox: 'dangerFullAccess', approval: 'never' },
    send: true,
    busySend: 'steer',
    stop: true,
    approve: true,
    resume: true,
  },
  approvals: [],
};
const message = (index: number): RemoteMessage => ({
  messageId: String(index),
  turnId: null,
  role: 'assistant',
  text: 'private ' + index,
  at: session.updatedAt,
  status: 'completed',
});
const mediaSession: DeviceSession = {
  ...session,
  capabilities: { ...session.capabilities, media: { images: true, files: true, fetch: true } },
};
const { installationId, workspaceId, nativeId, runtimeId } = session;
const target = { installationId, workspaceId, nativeId, runtimeId };

/** Attach before sending. A close rather than a response is a protocol failure. */
function nextFrame(ws: WebSocket) {
  return new Promise<ReturnType<typeof serverFrameSchema.parse>>((resolve, reject) => {
    const closed = (code: number) => reject(new Error('Unexpected WS close ' + code));
    ws.once('close', closed);
    ws.once('message', (data) => {
      ws.off('close', closed);
      try {
        resolve(serverFrameSchema.parse(JSON.parse(data.toString())));
      } catch (err) {
        reject(err);
      }
    });
  });
}

describeDb('Remote human REST, private SSE and device WS with real PostgreSQL', () => {
  let app: INestApplication;
  let ds: DataSource;
  let owner: string;
  let other: string;
  let agent: string;
  let url: string;
  const agentKey = randomUUID();
  const actors: string[] = [];
  const deviceHashes: string[] = [];
  const sockets = new Set<WebSocket>();
  const abort = new AbortController();
  // Only the bucket is simulated. Auth, multipart parsing, image decoding, transactions and WS are real.
  const objects = new Map<string, Buffer>();
  const bucket = {
    async put(key: string, bytes: Buffer) {
      objects.set(key, bytes);
    },
    async get(key: string) {
      const bytes = objects.get(key);
      if (!bytes) throw new Error('Missing object');
      return Readable.from(bytes);
    },
    async remove(key: string) {
      objects.delete(key);
    },
  };

  function http() {
    return request(app.getHttpServer());
  }
  function bearer(id: string) {
    return 'Bearer ' + app.get(JwtService).sign({ sub: id });
  }
  function get(path: string, id = owner) {
    return http()
      .get(base + path)
      .set('Authorization', bearer(id));
  }
  function post(path: string, body: object = {}, id = owner) {
    return http()
      .post(base + path)
      .set('Authorization', bearer(id))
      .send(body);
  }
  function upload(sessionId: string, bytes: Buffer, name: string, user = owner) {
    return http()
      .post(base + '/sessions/' + sessionId + '/attachments')
      .set('Authorization', bearer(user))
      .attach('file', bytes, name);
  }
  function push(token: string, id: string, bytes: Buffer, forTarget: object = target) {
    return http()
      .post(base + '/device/attachments')
      .set('Authorization', 'Bearer ' + token)
      .field('target', JSON.stringify(forTarget))
      .field('attachmentId', id)
      .attach('file', bytes, 'device.bin');
  }
  async function receipt(ws: WebSocket, commandId: string, state: string) {
    ws.send(JSON.stringify({ type: 'receipt', receipt: { commandId, state } }));
    expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
  }
  async function pair(user = owner): Promise<Credential> {
    const { claim } = await approvedRequest(user, {
      name: 'Same device name',
      workspaces: [workspace],
    });
    const reply = await device('claim', claim).expect(201);
    const { endpointId } = authorizationClaimResultSchema.parse(reply.body.data);
    return { endpointId, token: claim.token };
  }

  // Pre-approval installations have a credential but no immutable scope snapshot.
  // Seed their persisted state without adding an unapproved enrollment path to the service.
  async function existingDevice(): Promise<Credential> {
    const token = newToken();
    const endpointId = await app.get(RemoteStore).transaction(async (tx) => {
      await tx.lockOwner(owner);
      const [row] = await tx.rows<{ id: string }>(
        "INSERT INTO remote_endpoints(owner_user_id,name) VALUES ($1,'Existing device') RETURNING id",
        [owner],
      );
      await tx.issueCredential(row.id, token);
      return row.id;
    });
    return { endpointId, token };
  }
  const authScope = { ...workspace, installationId: randomUUID(), workspaceId: randomUUID() };
  const proposed = { name: 'My desktop', workspaces: [authScope] };
  const newSecret = () => randomBytes(32).toString('base64url');
  const newToken = () => 'rh1_' + newSecret();
  const recommended = {
    paused: false,
    defaults: { directory: true, activity: true, messageLimit: 100, wake: true, steer: false },
    projects: [],
  };
  const authPath = '/authorizations/';
  const device = (operation: string, body: object) =>
    http()
      .post(base + authPath + operation)
      .send(body);
  const poll = async (deviceCode: string) =>
    authorizationPollResultSchema.parse(
      (await device('poll', { deviceCode }).expect(201).expect('Cache-Control', 'no-store')).body
        .data,
    );
  const authorizationStatus = async (requestId: string) =>
    authorizationStatusResultSchema.parse(
      (
        await post(authPath + 'status', { requestId })
          .expect(201)
          .expect('Cache-Control', 'no-store')
      ).body.data,
    );
  type Proposal = Pick<AuthorizationPreview, 'name' | 'workspaces' | 'discovery'>;
  async function startAuthorization(
    input: Proposal = proposed,
    dsh = true,
    claude = dsh,
    identity?: string,
  ): Promise<AuthorizationStart> {
    const request = device('start', input);
    if (identity) request.set('X-Chamber-Identity', identity);
    if (dsh) request.set('X-Chamber-DSH', '1');
    if (claude) request.set('X-Chamber-Claude', '1');
    const result = authorizationStartResultSchema.parse(
      (await request.expect(201).expect('Cache-Control', 'no-store')).body.data,
    );
    deviceHashes.push(createHash('sha256').update(result.deviceCode).digest('hex'));
    expect(result.intervalSeconds).toBe(3);
    return result;
  }
  const preview = async (locator: object, id = owner, recovery = false) =>
    authorizationPreviewResultSchema.parse(
      (
        await post(authPath + (recovery ? 'preview?recovery=1' : 'preview'), locator, id)
          .expect(201)
          .expect('Cache-Control', 'no-store')
      ).body.data,
    );
  async function approvedRequest(id = owner, input: Proposal = proposed) {
    const { linkId, deviceCode } = await startAuthorization(input);
    const view = await preview({ linkId }, id);
    expect(view).toMatchObject(input);
    const { requestId } = view;
    const { body } = await post(
      authPath + 'decide?claude=1',
      { requestId, decision: 'approve', linkId },
      id,
    ).expect(201);
    expect(body.data).toEqual({ status: 'approved', confirmOnDevice: false });
    const approval = await poll(deviceCode);
    if (approval.status !== 'approved') throw new Error('Missing approval');
    expect(approval.confirmOnDevice).toBe(false);
    return { requestId, claim: { approvalId: approval.approvalId, deviceCode, token: newToken() } };
  }
  async function setRemaining(endpointId: string, days: number): Promise<Date> {
    await ds.query(
      "UPDATE remote_endpoint_credentials SET expires_at=clock_timestamp()+$2::integer*interval '1 day' WHERE endpoint_id=$1",
      [endpointId, days],
    );
    return expiry(endpointId);
  }
  async function expiry(endpointId: string): Promise<Date> {
    const [row] = await ds.query(
      'SELECT expires_at FROM remote_endpoint_credentials WHERE endpoint_id=$1',
      [endpointId],
    );
    return row.expires_at;
  }
  function connect(
    token: string,
    presence = false,
    collaboration = false,
    creation = false,
    discovery = false,
    dsh = false,
    claude = false,
    offline = false,
    directory = false,
    sessionTools = false,
  ) {
    return connectWithHeaders(token, {
      ...(presence && { 'X-Chamber-Presence': '1' }),
      ...(collaboration && { 'X-Chamber-Collaboration': '1' }),
      ...(creation && { 'X-Chamber-Creation': '1' }),
      ...(discovery && { 'X-Chamber-Discovery': '1' }),
      ...(dsh && { 'X-Chamber-DSH': '1' }),
      ...(claude && { 'X-Chamber-Claude': '1' }),
      ...(offline && { 'X-Chamber-Offline': '1' }),
      ...(directory && { 'X-Chamber-Directory': '1' }),
      ...(sessionTools && { 'X-Chamber-Session-Tools': '1' }),
    });
  }
  function connectWithHeaders(token: string, headers: Record<string, string>) {
    const ws = new WebSocket(url.replace('http://', 'ws://') + '/ws/remote', {
      headers: { Authorization: 'Bearer ' + token, ...headers },
    });
    sockets.add(ws);
    ws.once('close', () => sockets.delete(ws));
    return ws;
  }
  async function exchange(ws: WebSocket, frame: DeviceFrame) {
    const response = nextFrame(ws);
    ws.send(JSON.stringify(frame));
    return response;
  }
  async function online(token: string) {
    const ws = connect(token);
    await once(ws, 'open');
    expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [workspace] })).toEqual({
      type: 'ready',
      version: 1,
    });
    return ws;
  }
  it('RH-32 notifies only opted-in matching devices, catches up on reconnect and retains only the latest owner report', async () => {
    const { token, endpointId } = await pair();
    const hello = { type: 'hello', version: 1, workspaces: [workspace] } as const;
    const root = await mkdtemp(join(tmpdir(), 'rh32-manifest-'));
    const prior = process.env.CHAMBER_MACOS_CONNECTOR_DIR;
    const platform = { 'X-Chamber-Connector-Update': 'macos-arm64' };
    const latest = async (id = owner) =>
      ((await get('/endpoints', id).expect(200)).body.data as RemoteEndpoint[]).find(
        (d) => d.id === endpointId,
      );
    const report = { version: '2.0.3', target: '2.0.4', phase: 'rolledBack' } as const;
    try {
      process.env.CHAMBER_MACOS_CONNECTOR_DIR = root;
      const legacy = await online(token);
      const closed = once(legacy, 'close');
      legacy.send(JSON.stringify({ type: 'ping', connectorUpdate: report }));
      expect((await closed)[0]).toBe(4400);
      expect((await latest())?.connectorUpdate).toBeUndefined();
      const socket = connectWithHeaders(token, platform);
      await once(socket, 'open');
      expect(await exchange(socket, { ...hello, workspaces: [workspace] })).toEqual({
        type: 'ready',
        version: 1,
        connectorUpdate: true,
      });
      const hint = nextFrame(socket);
      await writeFile(join(root, 'chamber-connector-2.0.4'), 'test');
      await writeFile(
        join(root, 'new.json'),
        JSON.stringify({
          schema: 1,
          platform: 'darwin-arm64',
          version: '2.0.4',
          bytes: 4,
          sha256: 'a'.repeat(64),
          signature: 'A'.repeat(86) + '==',
        }),
      );
      await rename(join(root, 'new.json'), join(root, 'rust-release.json'));
      expect(await hint).toEqual({ type: 'connectorRelease', version: '2.0.4' });
      expect(await exchange(socket, { type: 'ping', connectorUpdate: report })).toEqual({
        type: 'pong',
      });
      const observed = (await latest())?.connectorUpdate;
      expect(endpointUpdateSchema.parse(observed)).toEqual(observed);
      expect(observed).toMatchObject({
        ...report,
        channel: 'macos-arm64',
        latest: '2.0.4',
        reportedAt: expect.any(String),
      });
      await exchange(socket, { type: 'ping', connectorUpdate: report });
      expect((await latest())?.connectorUpdate).toEqual(observed);
      expect(await latest(other)).toBeUndefined();
      socket.close();
      await once(socket, 'close');
      expect((await latest())?.connectorUpdate).toEqual(observed);
      const reconnected = connectWithHeaders(token, platform);
      await once(reconnected, 'open');
      const received: unknown[] = [];
      const both = new Promise<void>((resolve) => {
        function collect(data: Buffer) {
          received.push(serverFrameSchema.parse(JSON.parse(data.toString())));
          if (received.length === 2) {
            reconnected.off('message', collect);
            resolve();
          }
        }
        reconnected.on('message', collect);
      });
      reconnected.send(JSON.stringify(hello));
      await both;
      expect(received).toEqual([
        { type: 'ready', version: 1, connectorUpdate: true },
        { type: 'connectorRelease', version: '2.0.4' },
      ]);
      await exchange(reconnected, {
        type: 'ping',
        connectorUpdate: { version: '2.0.4', phase: 'verifying' },
      });
      expect((await latest())?.connectorUpdate?.phase).toBe('verifying');
      await exchange(reconnected, {
        type: 'ping',
        connectorUpdate: { version: '2.0.4', phase: 'current' },
      });
      expect((await latest())?.connectorUpdate).toMatchObject({
        version: '2.0.4',
        phase: 'current',
      });
      expect((await latest())?.connectorUpdate?.target).toBeUndefined();
      reconnected.close();
      const linux = connectWithHeaders(token, { 'X-Chamber-Connector-Update': 'linux-x64' });
      await once(linux, 'open');
      await exchange(linux, { ...hello, workspaces: [workspace] });
      expect(await exchange(linux, { type: 'ping' })).toEqual({ type: 'pong' });
      linux.close();
    } finally {
      if (prior === undefined) delete process.env.CHAMBER_MACOS_CONNECTOR_DIR;
      else process.env.CHAMBER_MACOS_CONNECTOR_DIR = prior;
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
  async function update(
    ws: WebSocket,
    streamId: string,
    seq: number,
    s = session,
    messages: RemoteMessage[] = [],
    turnOutcomes?: RemoteTurnOutcome[],
  ) {
    expect(
      await exchange(ws, {
        type: 'update',
        streamId,
        seq,
        update: { session: s, messages, turnOutcomes },
      }),
    ).toEqual({ type: 'ack', streamId, seq });
  }
  async function sessionFor(endpointId: string) {
    const sessions: RemoteSession[] = (await get('/sessions').expect(200)).body.data;
    const found = sessions.find((s) => s.endpointId === endpointId);
    if (!found) throw new Error('Expected session missing');
    expect(found).not.toHaveProperty('nativeId');
    return found;
  }

  describe('collaboration', () => {
    const devices = new Map<string, string>();
    afterEach(async () => {
      for (const [endpoint, user] of devices)
        await post('/endpoints/' + endpoint + '/revoke', {}, user).expect(201);
      devices.clear();
    });
    /** Two credentials, two leases, three existing windows. A's posting window is not primary. */
    async function collaboration(inherit = false, foreign = false) {
      const name = 'Recipient' + randomUUID().slice(0, 8);
      const recipient = await ds
        .getRepository(Actor)
        .save({ type: ActorType.AGENT, status: 'active', displayName: name });
      const peer = recipient.id;
      actors.push(peer);
      await ds.getRepository(Agent).save({
        id: peer,
        actor: recipient,
        ownerId: foreign ? other : owner,
        name,
        webhookEvents: [],
        capabilities: null,
        modelConfig: {},
        rateLimit: {},
      });
      const key = randomUUID();
      await ds.getRepository(ApiKey).save({
        agentId: peer,
        keyPrefix: key.slice(0, 8),
        keyHash: createHash('sha256').update(key).digest('hex'),
        name,
        permissions: { scopes: ['read', 'write'] },
      });
      const [{ id: topic }] = await ds.query(
        "INSERT INTO topics(title,creator_id) VALUES('Remote test',$1) RETURNING id",
        [agent],
      );
      await ds.query(
        'INSERT INTO topic_participants(topic_id,participant_id,joined_at) VALUES($1,$2,now()),($1,$3,now())',
        [topic, agent, peer],
      );
      async function device(user: string, who: string, reader: string, native: string) {
        const { token, endpointId } = await pair(user);
        devices.set(endpointId, user);
        const socket = connect(token, true, true, false, false, false, false, false, inherit);
        await once(socket, 'open');
        const commands: Extract<
          ReturnType<typeof serverFrameSchema.parse>,
          { type: 'command' }
        >['command'][] = [];
        socket.on('message', (bytes) => {
          const frame = serverFrameSchema.parse(JSON.parse(bytes.toString()));
          if (frame.type === 'command') commands.push(frame.command);
        });
        expect(
          await exchange(socket, { type: 'hello', version: 1, workspaces: [workspace] }),
        ).toMatchObject({ type: 'ready', collaboration: true });
        let current: DeviceSession = { ...session, nativeId: native };
        let seq = 0;
        const streamId = randomUUID();
        const push = async (changes: Partial<DeviceSession>, messages: RemoteMessage[] = []) => {
          current = { ...current, ...changes };
          await update(socket, streamId, ++seq, current, messages);
        };
        await push(inherit ? { directory: { os: 'win32', origin: true } } : {});
        const row = async () =>
          (await get('/sessions', user)).body.data.find(
            (s: RemoteSession) => s.endpointId === endpointId,
          );
        const id = (await row()).id as string;
        const path = '/sessions/' + id + '/binding';
        const grant = {
          readerId: reader,
          activity: true,
          messageLimit: 3,
          notify: true,
          wake: true,
          steer: true,
          topicIds: [topic],
        };
        const bind = async (enabled = true) => {
          const { version } = (await get(path, user)).body.data;
          return (
            await post(
              path,
              {
                version,
                agentId: who,
                primary: who === peer,
                readerIds: foreign ? [] : [reader],
                ...(enabled && !foreign ? { permissions: [grant] } : {}),
              },
              user,
            ).expect(201)
          ).body.data;
        };
        if (!inherit) {
          const binding = await bind();
          // Reproduce a pre-isolation grant without relaxing the new write boundary.
          if (foreign)
            await ds.query(
              `INSERT INTO remote_presence_grants(binding_version,reader_id,activity,message_limit,notify,wake,steer,topic_ids)
             VALUES($1,$2,true,3,true,true,true,ARRAY[$3::uuid])`,
              [binding.version, reader, topic],
            );
        }
        if (!inherit && !foreign && who === agent) {
          await update(socket, streamId, ++seq, { ...session, nativeId: 'main' });
          const primary = (await get('/sessions')).body.data.find(
            (s: RemoteSession) => s.endpointId === endpointId && s.id !== id,
          );
          await post('/sessions/' + primary.id + '/binding', {
            version: null,
            agentId: who,
            primary: true,
            readerIds: [reader],
          }).expect(201);
        }
        const ping = async () => {
          const { installationId, workspaceId, runtimeId, nativeId, phase, turnId } = current;
          expect(
            await exchange(socket, {
              type: 'ping',
              presence: {
                streamId,
                through: seq,
                observations: [
                  {
                    installationId,
                    workspaceId,
                    runtimeId,
                    nativeId,
                    phase,
                    turnId,
                    observedAt: new Date().toISOString(),
                  },
                ],
              },
            }),
          ).toEqual({ type: 'pong' });
        };
        await ping();
        const prove = (
          msg: { id: string; notification: { proof: string } },
          proof = msg.notification.proof,
        ) =>
          socket.send(
            JSON.stringify({
              type: 'origin',
              target: { ...target, nativeId: native },
              turnId: current.turnId,
              messageId: msg.id,
              proof,
            }),
          );
        return { id, commands, push, ping, prove, socket, bind, token, grant, path, endpointId };
      }
      const a = await device(owner, agent, peer, 'origin');
      const b = await device(foreign ? other : owner, peer, agent, 'receiver');
      const publish = async (opts: object = {}, reply = false) => {
        const result = await http()
          .post(API_PREFIX + '/topics/' + topic + '/messages')
          .set('x-api-key', reply ? key : agentKey)
          .send({ content: reply ? 'reply' : '@' + name + ' Please check.', ...opts });
        expect([200, 201]).toContain(result.status);
        return result.body.data;
      };
      const read = (path: string, k: string = agentKey) =>
        http()
          .get(API_PREFIX + '/agent-presence/' + path)
          .set('x-api-key', k);
      const status = async (id: string, k?: string) =>
        (await read('notifications/' + id, k).expect(200)).body.data;
      const until = async (id: string, state: string, k?: string) => {
        for (let i = 0; i < 80; i++) {
          const receipt = await status(id, k);
          if (receipt.state === state) return receipt;
          if (['skipped', 'failed', 'applied', 'expired'].includes(receipt.state)) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(await status(id, k)).toMatchObject({ state });
      };
      return { a, b, topic, peer, key, publish, read, status, until };
    }

    async function allowReminders(endpoint: string, user = owner) {
      const path = '/endpoints/' + endpoint + '/collaboration';
      const { data: policy } = (await get(path, user).expect(200)).body;
      const saved = (
        await post(
          path,
          {
            ...policy,
            defaults: { ...policy.defaults, wake: true, steer: true },
          },
          user,
        ).expect(201)
      ).body.data;
      expect(saved.version).not.toEqual(policy.version);
      await post(path, policy, user).expect(409);
      return { path, saved };
    }

    it('delivers to exactly one unbound session, demands native proof and returns to the actual source', async () => {
      const { a, b, publish, status, until, key, topic } = await collaboration(true);
      const send = () =>
        publish({
          notifySessionId: b.id,
          notifyMode: 'immediate',
          content: 'No implicit recipient',
        });
      expect((await send()).notification.state).toBe('skipped');
      await allowReminders(a.endpointId);
      await allowReminders(b.endpointId);
      const silent = await publish({ notifySessionId: b.id });
      expect(silent.notification).toBeUndefined();
      expect(
        (await publish({ notifyMode: 'if_idle', notifySessionId: b.id })).notification.reason,
      ).toBe('busy');
      const self = await publish({ notifyMode: 'immediate', notifySessionId: a.id });
      a.prove(self);
      await until(self.id, 'skipped');
      expect(a.commands).toHaveLength(0);
      const first = await send();
      expect(first.notification.state).toBe('pending_source');
      a.prove(first, randomUUID());
      await a.ping();
      expect((await status(first.id)).sourceVerified).toBe(false);
      // The claim is committed before the separate delivery transaction writes the socket.
      // Observe both sides even when the HTTP read wins that race.
      const received = nextFrame(b.socket);
      a.prove(first);
      a.prove(first);
      expect(await received).toMatchObject({ type: 'command' });
      await until(first.id, 'claimed');
      expect(b.commands).toHaveLength(1);
      expect(b.commands[0].notification).toEqual({ topicId: topic, messageId: first.id });
      expect(JSON.stringify(b.commands[0])).not.toContain('No implicit recipient');
      b.socket.send(
        JSON.stringify({
          type: 'receipt',
          receipt: {
            commandId: b.commands[0].commandId,
            state: 'applied',
            delivery: 'steer',
            turnId: 't1',
          },
        }),
      );
      await until(first.id, 'applied');
      expect(await status(first.id)).toMatchObject({
        read: null,
        replied: null,
        sourceVerified: true,
      });
      const reply = await publish({ replyTo: first.id, notifyMode: 'immediate' }, true);
      expect(reply.notification.state).toBe('pending_source');
      const returned = nextFrame(a.socket);
      b.prove(reply);
      expect(await returned).toMatchObject({ type: 'command' });
      await until(reply.id, 'claimed', key);
      expect(await status(first.id)).toMatchObject({ read: null, replied: true });
      expect(a.commands).toHaveLength(1);
      expect(a.commands[0].target).toMatchObject({ nativeId: 'origin' });
      await ds.query(`UPDATE topics SET settings='{"visibility":"private"}' WHERE id=$1`, [topic]);
      expect((await send()).notification.state).toBe('skipped');
    }, 30000);

    it('cancels a waiting implicit return when the original Topic participant leaves', async () => {
      const { a, b, publish, until, key, topic } = await collaboration(true);
      await allowReminders(a.endpointId);
      const first = await publish({ notifyMode: 'if_idle', notifySessionId: b.id });
      a.prove(first);
      await a.ping();
      const reply = await publish({ replyTo: first.id, notifyMode: 'when_idle' }, true);
      expect(reply.notification.state).toBe('pending_source');
      b.prove(reply);
      await until(reply.id, 'waiting', key);
      await ds.query(
        'DELETE FROM topic_participants WHERE topic_id=$1 AND participant_id=(SELECT sender_id FROM messages WHERE id=$2)',
        [topic, first.id],
      );
      await a.push({ phase: 'idle', turnId: null });
      await a.ping();
      app.get(RemoteDeliveryService).wake(true);
      await until(reply.id, 'skipped', key);
      expect(a.commands).toHaveLength(0);
    }, 30000);

    it('never promotes a stale, self-addressed or revoked unbound target into another address', async () => {
      const { a, b, publish, until } = await collaboration(true);
      const { path, saved } = await allowReminders(b.endpointId);
      const send = () => publish({ notifySessionId: b.id, notifyMode: 'when_idle' });
      const pending = await send();
      a.prove(pending);
      await until(pending.id, 'waiting');
      const paused = (await post(path, { ...saved, paused: true }).expect(201)).body.data;
      await post(path, { ...paused, paused: false }).expect(201);
      await b.push({ phase: 'idle', turnId: null });
      await b.ping();
      app.get(RemoteDeliveryService).wake(true);
      await until(pending.id, 'skipped');
      const changed = await send();
      const binding = await b.bind();
      await post(b.path, {
        version: binding.version,
        agentId: null,
        readerIds: [],
        primary: false,
      }).expect(201);
      a.prove(changed);
      await until(changed.id, 'skipped');
      expect(b.commands).toHaveLength(0);
    }, 30000);

    it('reads native content inside each dialog window without waking or revealing older tools', async () => {
      const { b, peer, read } = await collaboration();
      const history = 'sessions/' + b.id + '/messages?limit=';
      const activity = peer + '/activity';
      await b.bind(false);
      await read(history + '1').expect(404);
      await read(activity).expect(404);
      await b.bind();
      await read(history + '0').expect(400);
      await read(history + '51').expect(400);
      await read(history + '1&before=bad').expect(400);
      const stream = { ...message(4), turnId: 't1', status: 'streaming' as const };
      const reminder = '【Agent Chamber · Topic 提醒】\n ask_hidden  ';
      const detail =
        'Command · inProgress\n{"command":"pwd","output":"docs/internal/reference.md"}';
      await b.push(
        {
          incomplete: true,
          activity: {
            turnId: 't1',
            startedAt: session.updatedAt,
            steps: [{ step: 'Testing', status: 'inProgress' }],
          },
        },
        [
          message(1),
          { ...message(0), role: 'tool', text: 'outside tool' },
          { ...message(2), role: 'user', text: reminder },
          message(3),
          stream,
          {
            ...message(5),
            role: 'tool',
            text: detail,
            attachments: [{ id: randomUUID(), name: 'result.txt', kind: 'output', size: 42 }],
            turnId: 't1',
            status: 'streaming',
          },
          { ...message(6), role: 'system', text: 'native record' },
          { ...message(7), role: 'assistant', text: '' },
          { ...message(8), role: 'system', activityKind: 'plan', text: 'Run tests', turnId: 't1' },
        ],
      );
      await b.ping();
      expect((await read(activity + '?sessionId=' + b.id).expect(200)).body.data).toMatchObject({
        phase: 'active',
        currentStep: 'Testing',
        plan: { text: 'Run tests' },
        currentOperations: [{ kind: 'Command' }],
        incomplete: true,
      });
      const first = (await read(history + '1').expect(200)).body.data;
      expect(first).toMatchObject({
        hasMore: true,
        windowReached: true,
        items: [
          { text: 'private 4', status: 'streaming' },
          {
            role: 'tool',
            text: detail,
            attachments: [{ kind: 'output', name: 'result.txt', size: 42 }],
          },
          { role: 'system', text: 'native record' },
          { role: 'system', text: 'Run tests' },
        ],
      });
      expect(first.items[1]).not.toHaveProperty('summaryOnly');
      expect(first.items[1].attachments[0]).not.toHaveProperty('id');
      // Same timestamp, frame and grant version, but immediately before the oldest dialog.
      const [outside] = await ds.query(
        `SELECT id FROM remote_messages WHERE session_id=$1 AND message_id='0'`,
        [b.id],
      );
      await read(history + '1&before=' + first.nextCursor.split('.')[0] + '.' + outside.id).expect(
        409,
      );
      const next = history + '50&before=' + first.nextCursor;
      expect((await read(next).expect(200)).body.data).toMatchObject({
        hasMore: false,
        items: [{ text: reminder, redacted: false }, { text: 'private 3' }],
      });
      await b.push({}, [{ ...stream, status: 'completed', text: 'Done' }]);
      const page = (await read(history + '50').expect(200)).body.data;
      expect(page.items).toHaveLength(6);
      expect(page.items[2]).toMatchObject({ id: first.items[0].id, text: 'Done' });
      expect(JSON.stringify(page)).not.toMatch(/nativeId|runtimeId|turnId|private 1|outside tool/);
      await b.bind();
      await read(next).expect(409);
      await b.bind(false);
      await read(next).expect(404);
      expect(b.commands).toEqual([]);
      const query = ds.createQueryRunner();
      await query.connect();
      await query.startTransaction();
      try {
        await expect(new AddRemoteCollaboration1793800000000().down(query)).rejects.toThrow(
          'Preserve Remote',
        );
      } finally {
        await query.rollbackTransaction();
        await query.release();
      }
    }, 30000);

    it('joins device fragments by revision and byte position before serving the same native record', async () => {
      const { b, read } = await collaboration();
      const revision = randomUUID();
      const first = 'Command · completed\n{"command":"echo 原文","output":"' + '中'.repeat(26000);
      const last = '🚀'.repeat(4200) + '"}';
      const send = (text: string, offset: number, final: boolean, rev = revision) => {
        const row = {
          ...message(7),
          role: 'tool' as const,
          text,
          textPart: { revision: rev, offset, final },
        };
        return b.push({}, [row]);
      };
      const snapshot = async () =>
        (await get('/sessions/' + b.id + '/snapshot').expect(200)).body.data.messages.filter(
          (row: RemoteMessage) => row.messageId === '7',
        );
      await b.push({}, [message(1)]);
      await send('missing prefix', 1, true);
      expect(await snapshot()).toEqual([]);
      await send(first, 0, false);
      await send('wrong revision', Buffer.byteLength(first), true, randomUUID());
      await send('wrong byte offset', first.length, true);
      expect(await snapshot()).toMatchObject([{ text: first, truncated: true }]);
      await send(last, Buffer.byteLength(first), true);
      await send('duplicate tail', Buffer.byteLength(first), true);
      const [joined] = await snapshot();
      expect(joined.text).toEqual(first + last);
      expect(joined).not.toHaveProperty('textPart');
      expect(joined.truncated).toBeFalsy();
      let raw = '';
      let cursor = '';
      for (let n = 0; n < 10; n++) {
        const page = (await read('sessions/' + b.id + '/messages?limit=1' + cursor).expect(200))
          .body.data;
        const item = page.items[0];
        expect(item.role).toBe('tool');
        expect(item.fragment.offset).toBe(Array.from(raw).length);
        raw += item.text;
        if (!item.fragment.hasMore) break;
        cursor = '&before=' + page.nextCursor;
      }
      expect(raw).toEqual(first + last);
      expect(b.commands).toEqual([]);
    }, 30000);

    it('continues long native rows only while the revision, reader grant and dialog window still match', async () => {
      const { b, read } = await collaboration();
      const path = 'sessions/' + b.id + '/messages?limit=1';
      const latest = async () => (await read(path).expect(200)).body.data;
      const resume = (cursor: string) => read(path + '&before=' + cursor);
      const raw =
        'MCP tool · completed\n' +
        JSON.stringify({
          name: 'example',
          input: { path: 'D:\\test' },
          result: '🚀'.repeat(5000) + '尾',
        });
      const tool: RemoteMessage = { ...message(2), role: 'tool', text: raw };
      await b.push({}, [{ ...message(0), role: 'tool' }]);
      expect(await latest()).toMatchObject({
        items: [],
        hasMore: false,
        historyGap: 'no_visible_messages',
      });
      await b.push({}, [message(1), tool]);
      const first = await latest();
      const head = first.items[0];
      expect(head).toMatchObject({ role: 'tool', fragment: { offset: 0, hasMore: true } });
      expect(Buffer.byteLength(head.text)).toBeLessThanOrEqual(16384);
      expect(head.fragment.end).toBe(Array.from(head.text).length);
      await b.push({}, [tool]);
      const tail = (await resume(first.nextCursor).expect(200)).body.data;
      expect(tail.items).toMatchObject([
        {
          id: head.id,
          fragment: { offset: head.fragment.end, hasMore: false },
        },
      ]);
      expect(head.text + tail.items[0].text).toBe(raw);
      expect((await resume(tail.nextCursor).expect(200)).body.data).toMatchObject({
        items: [{ text: 'private 1' }],
        hasMore: false,
      });
      await b.push({}, [{ ...tool, text: raw.replace('example', 'another') }]);
      await resume(first.nextCursor).expect(409);
      const changed = await latest();
      await b.push({}, [message(3), message(4), message(5)]);
      await resume(changed.nextCursor).expect(409);
      await b.push({}, [{ ...message(6), role: 'user', text: raw }]);
      const user = await latest();
      expect(user.items[0]).toMatchObject({ role: 'user', fragment: { hasMore: true } });
      await b.bind(false);
      await resume(user.nextCursor).expect(404);
      await b.bind();
      await resume(user.nextCursor).expect(409);
      expect(b.commands).toEqual([]);
    }, 30000);

    it.each([false, true])(
      'keeps cross-owner Topic posts and replies independent of denied reminders (unbound=%s)',
      async (inherit) => {
        const { a, b, topic, peer, key, publish, read, status } = await collaboration(
          inherit,
          true,
        );
        if (inherit) {
          await allowReminders(a.endpointId);
          const { path, saved } = await allowReminders(b.endpointId, other);
          await post(
            path,
            { ...saved, defaults: { ...saved.defaults, messageLimit: 1 } },
            other,
          ).expect(201);
        }
        await b.push({}, [message(1)]);
        await read('sessions/' + b.id + '/messages?limit=1').expect(404);
        const plain = await publish();
        expect(plain).not.toHaveProperty('notification');
        const silent = await publish({ notifyMode: 'silent' });
        a.prove(silent);
        await a.ping();
        expect(await status(silent.id)).toMatchObject({ state: 'silent', sourceVerified: true });
        const skipped = { state: 'skipped', reason: 'unavailable' };
        const direct = await publish({ notifyMode: 'immediate', notifySessionId: b.id });
        expect(direct.notification).toMatchObject(skipped);
        const primary = await publish({ notifyMode: 'when_idle' });
        expect(primary.notification).toMatchObject(skipped);
        const reply = await publish({ replyTo: silent.id, notifyMode: 'immediate' }, true);
        expect(reply.notification).toMatchObject(skipped);
        await read('notifications/' + silent.id, key).expect(404);
        await a.ping();
        await b.ping();
        expect(a.commands).toHaveLength(0);
        expect(b.commands).toHaveLength(0);
        const rows = await ds.query(
          'SELECT id,sender_id,reply_to_id FROM messages WHERE topic_id=$1',
          [topic],
        );
        expect(rows).toHaveLength(5);
        expect(rows).toEqual(
          expect.arrayContaining([
            { id: plain.id, sender_id: agent, reply_to_id: null },
            { id: direct.id, sender_id: agent, reply_to_id: null },
            { id: reply.id, sender_id: peer, reply_to_id: silent.id },
          ]),
        );
      },
      30000,
    );

    it('retires legacy cross-owner waits and ignores late receipts even with valid leases and source proof', async () => {
      const { a, b, publish, status, read } = await collaboration(false, true);
      for (const state of ['waiting', 'claimed']) {
        const post = await publish({ notifyMode: 'silent' });
        a.prove(post);
        await a.ping();
        expect(await status(post.id)).toMatchObject({ sourceVerified: true });
        // The older bound path did not store a target_owner_id. Only the real
        // endpoint and current Agent ownership are authoritative.
        const [legacy] = await ds.query(
          `INSERT INTO remote_topic_deliveries(message_id,recipient_id,binding_version,endpoint_id,
             lease_id,runtime_id,expected_turn,mode,state,expires_at,target_session_id)
           SELECT $1,b.agent_id,b.version,s.endpoint_id,s.lease_id,s.runtime_id,s.turn_id,
             'immediate',$2,now()+interval '30 seconds',s.id
           FROM remote_sessions s JOIN remote_session_bindings b ON b.session_id=s.id
           WHERE s.id=$3 RETURNING id,lease_id`,
          [post.id, state, b.id],
        );
        const delivery = app.get(RemoteDeliveryService);
        const current = async () =>
          (await ds.query('SELECT state FROM remote_topic_deliveries WHERE id=$1', [legacy.id]))[0]
            .state;
        if (state === 'waiting') {
          for (let i = 0; i < 80 && (await current()) === 'waiting'; i++) {
            delivery.wake(true);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          expect(await current()).toBe('skipped');
        } else {
          await delivery.receipt(
            { ownerId: other, endpointId: b.endpointId, leaseId: legacy.lease_id },
            { commandId: legacy.id, state: 'applied', delivery: 'steer', turnId: 't1' },
          );
          expect(await current()).toBe('claimed');
        }
        await read('notifications/' + post.id).expect(404);
        await b.ping();
        expect(b.commands).toHaveLength(0);
      }
    }, 30000);

    it('proves a non-primary origin once, routes replies only there and keeps the Topic and its cursor independent', async () => {
      const { a, b, topic, key, publish, status, read, until } = await collaboration();
      await http()
        .post(API_PREFIX + '/topics/' + topic + '/messages')
        .set('x-api-key', agentKey)
        .send({ content: 'bad', notifyMode: 'always' })
        .expect(400);
      await http()
        .post(API_PREFIX + '/topics/' + topic + '/messages')
        .set('x-api-key', agentKey)
        .send({ content: 'bad', notifySessionId: 'not-a-session' })
        .expect(400);
      expect(
        (await publish({ notifyMode: 'immediate', content: 'no recipient', notifySessionId: b.id }))
          .notification.state,
      ).toBe('skipped');
      expect(await publish({ notifySessionId: b.id })).not.toHaveProperty('notification');
      expect((await publish({ notifyMode: 'immediate', content: '@all' })).notification.state).toBe(
        'skipped',
      );
      expect((await publish({ notifyMode: 'if_idle' })).notification.reason).toBe('busy');
      expect(
        (await publish({ notifyMode: 'immediate', notifySessionId: a.id })).notification.state,
      ).toBe('skipped');
      const silent = await publish({ notifyMode: 'silent' });
      a.prove(silent);
      await a.ping();
      expect(await status(silent.id)).toMatchObject({ state: 'silent', sourceVerified: true });
      const clientRequestId = randomUUID();
      const post = await publish({ notifyMode: 'immediate', clientRequestId });
      expect(post.notification).toMatchObject({ state: 'pending_source' });
      const replay = await publish({
        notifyMode: 'when_idle',
        clientRequestId,
        notifySessionId: a.id,
      });
      expect(replay.id).toBe(post.id);
      expect(replay.notification).not.toHaveProperty('proof');
      await read('notifications/' + post.id, key).expect(404);
      b.prove(post);
      await b.ping();
      a.prove(post, randomUUID());
      await a.ping();
      expect(await status(post.id)).toMatchObject({ sourceVerified: false });
      expect(b.commands).toHaveLength(0);
      const targetFrame = nextFrame(b.socket);
      a.prove(post);
      await targetFrame;
      a.prove(post);
      await a.ping();
      expect(b.commands).toHaveLength(1);
      expect(b.commands[0]).toMatchObject({
        target: { nativeId: 'receiver' },
        notification: { topicId: topic, messageId: post.id },
        action: { kind: 'send', mode: 'steer', expectedTurnId: 't1' },
      });
      expect(JSON.stringify(b.commands)).not.toContain('Please check');
      b.socket.send(
        JSON.stringify({
          type: 'receipt',
          receipt: {
            commandId: b.commands[0].commandId,
            state: 'applied',
            delivery: 'steer',
            turnId: 't1',
          },
        }),
      );
      await until(post.id, 'applied');
      const reply = await publish({ replyTo: post.id, notifyMode: 'immediate' }, true);
      expect(reply.notification.state).toBe('pending_source');
      const replyFrame = nextFrame(a.socket);
      b.prove(reply);
      await replyFrame;
      expect(a.commands[0]).toMatchObject({ target: { nativeId: 'origin' } });
      a.socket.send(
        JSON.stringify({
          type: 'receipt',
          receipt: { commandId: a.commands[0].commandId, state: 'queued', delivery: 'queue' },
        }),
      );
      await until(reply.id, 'queued', key);
      const [{ n }] = await ds.query(
        'SELECT count(*) n FROM topic_participants WHERE topic_id=$1 AND last_read_message_id IS NOT NULL',
        [topic],
      );
      expect(Number(n)).toBe(0);
      const rows = await ds.query('SELECT metadata,content FROM messages WHERE topic_id=$1', [
        topic,
      ]);
      expect(JSON.stringify(rows)).not.toContain(post.notification.proof);
      expect(JSON.stringify(rows)).not.toContain(b.id);
      await a.bind();
      expect(
        (await publish({ replyTo: post.id, notifyMode: 'immediate' }, true)).notification.state,
      ).toBe('skipped');
    }, 30000);

    it('holds shared keys to proof expiry, cancels a changed address and enforces per-topic opt-ins', async () => {
      const { a, b, publish, until, status } = await collaboration();
      const noProof = await publish({ notifyMode: 'immediate' });
      await ds.query('UPDATE remote_topic_deliveries SET expires_at=now() WHERE message_id=$1', [
        noProof.id,
      ]);
      app.get(RemoteDeliveryService).wake(true);
      await until(noProof.id, 'skipped');
      const prior = await publish({ notifyMode: 'immediate' });
      await b.bind();
      a.prove(prior);
      await a.ping();
      expect((await status(prior.id)).state).toBe('skipped');
      for (const paused of [false, true]) {
        const old = (await get(b.path, owner)).body.data;
        const grant = paused ? b.grant : { ...b.grant, topicIds: [randomUUID()] };
        await post(b.path, { ...old, paused, permissions: [grant] }, owner).expect(201);
        const skipped = await publish({ notifyMode: 'immediate', notifySessionId: b.id });
        expect(skipped.notification.state).toBe('skipped');
      }
      expect(b.commands).toHaveLength(0);
    }, 30000);

    it('wakes once on the next confirmed idle, never treats approval as idle, and reconciles lost acknowledgement', async () => {
      const { a, b, publish, until } = await collaboration();
      await b.push({ phase: 'approval' });
      await b.ping();
      const wait = await publish({ notifyMode: 'when_idle', notifySessionId: b.id });
      expect(wait.notification.state).toBe('pending_source');
      a.prove(wait);
      await a.ping();
      await until(wait.id, 'waiting');
      await b.push({ phase: 'idle', turnId: null });
      expect(b.commands).toHaveLength(0);
      await b.ping();
      await until(wait.id, 'claimed');
      // A durable claim precedes the WS write, never treat it as delivery.
      for (let i = 0; i < 80 && !b.commands.length; i++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      await b.ping();
      expect(b.commands).toHaveLength(1);
      expect(b.commands[0].action).toMatchObject({ kind: 'send', expectedTurnId: null });
      await ds.query('UPDATE remote_topic_deliveries SET expires_at=now() WHERE message_id=$1', [
        wait.id,
      ]);
      await until(wait.id, 'unknown');
      await b.ping();
      expect(b.commands).toHaveLength(1);
      b.socket.send(
        JSON.stringify({
          type: 'receipt',
          receipt: {
            commandId: b.commands[0].commandId,
            state: 'applied',
            delivery: 'newTurn',
            turnId: 'next',
          },
        }),
      );
      await until(wait.id, 'applied');
    }, 30000);

    it.each(['sender', 'recipient', 'neither'])(
      'fences an in-flight receipt on lease replacement and rechecks both bindings after rebinding %s',
      async (rebound) => {
        const { a, b, publish, status } = await collaboration();
        const notice = await publish({ notifyMode: 'immediate' });
        const delivery = nextFrame(b.socket);
        a.prove(notice);
        await delivery;
        const commandId = b.commands[0].commandId;
        const [{ leaseId }] = await ds.query(
          'SELECT lease_id AS "leaseId" FROM remote_endpoints WHERE id=$1',
          [b.endpointId],
        );
        const replaced = once(b.socket, 'close');
        const current = connect(b.token, true, true);
        await once(current, 'open');
        expect(
          await exchange(current, { type: 'hello', version: 1, workspaces: [workspace] }),
        ).toMatchObject({ collaboration: true });
        expect((await replaced)[0]).toBe(4409);
        // Reproduce a lease change between the ordinary and collaboration receipt transactions.
        await app
          .get(RemoteDeliveryService)
          .receipt(
            { ownerId: owner, endpointId: b.endpointId, leaseId },
            { commandId, state: 'rejected' },
          );
        expect((await status(notice.id)).state).toBe('claimed');
        if (rebound === 'sender') await a.bind();
        if (rebound === 'recipient') await b.bind();
        await receipt(current, commandId, 'rejected');
        expect((await status(notice.id)).state).toBe(rebound === 'neither' ? 'failed' : 'claimed');
      },
      30_000,
    );

    it.each(['delete', 'leave', 'revoke', 'offline', 'timeout', 'new_turn', 'owner'])(
      'cancels a waiting reminder on %s',
      async (reason) => {
        const { a, b, topic, peer, publish, until, read } = await collaboration();
        const post = await publish({ notifyMode: 'when_idle' });
        a.prove(post);
        await a.ping();
        await until(post.id, 'waiting');
        if (reason === 'delete')
          await ds.query('UPDATE messages SET deleted_at=clock_timestamp() WHERE id=$1', [post.id]);
        if (reason === 'leave')
          await ds.query(
            "UPDATE topic_participants SET status='left',left_at=now() WHERE topic_id=$1 AND participant_id=$2",
            [topic, peer],
          );
        if (reason === 'timeout')
          await ds.query(
            'UPDATE remote_topic_deliveries SET expires_at=now() WHERE message_id=$1',
            [post.id],
          );
        if (reason === 'owner') {
          await ds.query('UPDATE agents SET owner_id=$1 WHERE id=$2', [other, peer]);
          await read('notifications/' + post.id).expect(404);
          const binding = (await get(b.path).expect(200)).body.data;
          expect(binding).toEqual({
            version: expect.any(String),
            agentId: null,
            primary: false,
            readerIds: [],
          });
        }
        if (reason === 'revoke') await b.bind();
        if (reason === 'new_turn') await b.push({ turnId: 't2' });
        if (reason === 'offline') {
          b.socket.terminate();
          await once(b.socket, 'close');
          await online(b.token);
        } else await b.ping();
        for (let i = 0; i < 80; i++) {
          app.get(RemoteDeliveryService).wake(true);
          const [row] = await ds.query(
            'SELECT state FROM remote_topic_deliveries WHERE message_id=$1',
            [post.id],
          );
          if (row.state !== 'waiting') break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const [row] = await ds.query(
          'SELECT state FROM remote_topic_deliveries WHERE message_id=$1',
          [post.id],
        );
        expect(['expired', 'skipped']).toContain(row.state);
        expect(b.commands).toHaveLength(0);
      },
      30000,
    );
  });
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...DB_CONFIG,
          entities: Object.values(entities),
          synchronize: false,
          logging: false,
          namingStrategy: new SnakeNamingStrategy(),
        }),
        RemoteTestAuthModule,
        CommonModule,
        PermissionModule,
        EventEmitterModule.forRoot(),
        TopicModule,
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
      .useValue(bucket)
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix(API_PREFIX);
    app.useWebSocketAdapter(new WsAdapter(app));
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    ds = app.get(DataSource);
    const makeActor = async (type: ActorType) => {
      const actor = await ds
        .getRepository(Actor)
        .save({ type, status: 'active', displayName: 'Remote test' });
      actors.push(actor.id);
      return actor;
    };
    const human = async () => {
      const actor = await makeActor(ActorType.HUMAN);
      await ds.getRepository(User).save({
        id: actor.id,
        actor,
        username: 'rh' + actor.id,
        email: actor.id + '@example.invalid',
        role: UserRole.EDITOR,
      });
      return actor.id;
    };
    owner = await human();
    other = await human();
    const bot = await makeActor(ActorType.AGENT);
    agent = bot.id;
    await ds.getRepository(Agent).save({
      id: agent,
      actor: bot,
      ownerId: owner,
      name: 'Remote ' + agent,
      webhookEvents: [],
      capabilities: null,
      modelConfig: {},
      rateLimit: {},
    });
    await ds.getRepository(ApiKey).save({
      agentId: agent,
      keyPrefix: agentKey.slice(0, 8),
      keyHash: createHash('sha256').update(agentKey).digest('hex'),
      name: 'Remote test',
      permissions: { scopes: ['read', 'write'] },
    });
  }, 30_000);

  afterAll(async () => {
    abort.abort();
    for (const ws of sockets) ws.terminate();
    try {
      if (!ds?.isInitialized || !actors.length) return;
      await ds.transaction(async (m) => {
        const params = [actors];
        await m.query('DELETE FROM events WHERE actor_id=ANY($1::uuid[])', params);
        await m.query('DELETE FROM idempotency_records WHERE actor_id=ANY($1::uuid[])', params);
        await m.query('DELETE FROM topics WHERE creator_id=ANY($1::uuid[])', params);
        const endpoints = 'SELECT id FROM remote_endpoints WHERE owner_user_id=ANY($1::uuid[])';
        const sessions = 'SELECT id FROM remote_sessions WHERE endpoint_id IN (' + endpoints + ')';
        await m.query(
          'DELETE FROM remote_authorizations WHERE owner_user_id=ANY($1::uuid[]) OR device_code_hash=ANY($2::varchar[])',
          [actors, deviceHashes],
        );
        for (const name of [
          'remote_attachments',
          'remote_approvals',
          'remote_turns',
          'remote_messages',
        ]) {
          await m.query('DELETE FROM ' + name + ' WHERE session_id IN (' + sessions + ')', params);
        }
        for (const name of [
          'remote_commands',
          'remote_session_events',
          'remote_sessions',
          'remote_endpoint_credentials',
        ]) {
          await m.query(
            'DELETE FROM ' + name + ' WHERE endpoint_id IN (' + endpoints + ')',
            params,
          );
        }
        await m.query('DELETE FROM remote_endpoints WHERE owner_user_id=ANY($1::uuid[])', params);
        await m.query('DELETE FROM audit_logs WHERE actor_id=ANY($1::uuid[])', params);
        await m.query('DELETE FROM api_keys WHERE agent_id=ANY($1::uuid[])', params);
        await m.query('DELETE FROM agents WHERE id=ANY($1::uuid[])', params);
        await m.query('DELETE FROM users WHERE id=ANY($1::uuid[])', params);
        await m.query('DELETE FROM actors WHERE id=ANY($1::uuid[])', params);
      });
    } finally {
      await app?.close();
    }
  }, 30_000);

  it('excludes all Remote routes from OpenAPI and blocks keys, mixed credentials and URL tokens', async () => {
    const docs = SwaggerModule.createDocument(app, new DocumentBuilder().build(), {
      include: [RemoteModule],
    });
    expect(Object.keys(docs.paths).filter((path) => path.startsWith(base))).toEqual([]);
    await http()
      .get(base + '/sessions')
      .expect(401);
    await http()
      .get(base + '/sessions')
      .set('x-api-key', agentKey)
      .expect(403);
    await get('/events').set('x-api-key', agentKey).expect(403);
    await post('/pairings').expect(404);
    await post(authPath + 'preview', { userCode: 'ABC234' })
      .set('x-api-key', agentKey)
      .expect(403);
    await post(authPath + 'preview', { userCode: 'ABC234', ownerId: other }).expect(400);
    await post('/revoke-all', { ownerId: other }).expect(400);
    await http()
      .get(base + '/events?token=invalid')
      .expect(401);
    await http()
      .post(base + '/pairings/redeem')
      .send({ code: randomBytes(16).toString('base64url'), name: 'fake' })
      .expect(404);
    const ws = connect(agentKey);
    expect((await once(ws, 'close'))[0]).toBe(4401);
  });

  async function ownedAgent() {
    const targetActor = await ds
      .getRepository(Actor)
      .save({ type: ActorType.AGENT, status: 'active', displayName: 'Target' });
    const target = targetActor.id;
    actors.push(target);
    await ds.getRepository(Agent).save({
      id: target,
      actor: targetActor,
      ownerId: owner,
      name: 'Target ' + target,
      webhookEvents: [],
      capabilities: null,
      modelConfig: {},
      rateLimit: {},
    });
    return target;
  }

  it('shares only confirmed states with explicit readers and fences stale bindings without native commands', async () => {
    const target = await ownedAgent();
    const { token, endpointId } = await pair();
    const ws = connect(token, true);
    await once(ws, 'open');
    expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [workspace] })).toEqual({
      type: 'ready',
      version: 1,
      presence: true,
    });
    const streamId = randomUUID();
    await update(ws, streamId, 1, session, [message(1)]);
    const first = await sessionFor(endpointId);
    const idle = { ...session, nativeId: 'other', phase: 'idle' as const, turnId: null };
    await update(ws, streamId, 2, idle);
    const all: RemoteSession[] = (await get('/sessions')).body.data;
    const second = all.find((s) => s.endpointId === endpointId && s.id !== first.id)!;
    const path = (id: string) => '/sessions/' + id + '/binding';
    const bind = { agentId: target, primary: true, readerIds: [agent], version: null };
    const api = API_PREFIX + '/agent-presence';
    const list = () =>
      http()
        .get(api + '/' + target + '/sessions')
        .set('x-api-key', agentKey)
        .expect(200);
    const summary = () =>
      http()
        .get(api + '?agentIds=' + target + ',' + other)
        .set('x-api-key', agentKey)
        .expect(200);
    const view = async () => (await summary()).body.data.items[0];
    await http()
      .get(api + '?agentIds=' + target)
      .set('Authorization', bearer(owner))
      .expect(403);
    await http()
      .get(api + '?agentIds=bad')
      .set('x-api-key', agentKey)
      .expect(400);
    await http()
      .get(api + '/' + target + '/sessions?page=0')
      .set('x-api-key', agentKey)
      .expect(400);
    await get(path(first.id), other).expect(404);
    await post(path(first.id), bind, other).expect(404);
    await post(path(first.id), { ...bind, readerIds: [agent, agent] }).expect(400);
    await post(path(first.id), { ...bind, agentId: other }).expect(404);
    await http()
      .post(base + path(first.id))
      .set('x-api-key', agentKey)
      .send(bind)
      .expect(403);
    const results = await Promise.all([post(path(first.id), bind), post(path(first.id), bind)]);
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    const original = (await get(path(first.id))).body.data;
    await post(path(second.id), { ...bind, primary: false, readerIds: [] }).expect(201);
    expect(await view()).toMatchObject({
      visible: 1,
      busy: 0,
      unknown: 1,
      primary: { sessionId: first.id, phase: 'unknown', lastKnownPhase: 'active' },
    });
    const confirm = async (through = 2, age = 0, currentSession = session) => {
      const observations = [currentSession, idle].map(
        ({ nativeId, installationId, workspaceId, runtimeId, phase, turnId }) => ({
          nativeId,
          installationId,
          workspaceId,
          runtimeId,
          phase,
          turnId,
          observedAt: new Date(Date.now() - age).toISOString(),
        }),
      );
      expect(
        await exchange(ws, { type: 'ping', presence: { streamId, through, observations } }),
      ).toEqual({ type: 'pong' });
    };
    await confirm(1);
    expect((await view()).unknown).toBe(1);
    await confirm(2, 31000);
    expect((await view()).unknown).toBe(1);
    await confirm();
    expect(await view()).toMatchObject({ visible: 1, busy: 1, primary: { phase: 'active' } });
    const current = (await get(path(second.id))).body.data;
    const next = (await post(path(second.id), { ...bind, version: current.version }).expect(201))
      .body.data;
    expect(await view()).toMatchObject({
      visible: 1,
      busy: 0,
      primary: { sessionId: second.id, phase: 'idle' },
    });
    await post(path(first.id), original).expect(409);
    const demoted = (await get(path(first.id))).body.data;
    expect(demoted).toMatchObject({ primary: false, readerIds: [] });
    await post(path(first.id), { ...demoted, readerIds: [agent] }).expect(201);
    expect(await view()).toMatchObject({ visible: 2, busy: 1, primary: { phase: 'idle' } });
    const exposed = (await list()).body.data;
    expect(exposed.items).toHaveLength(2);
    expect(JSON.stringify(exposed)).not.toMatch(
      /private |Concurrent session|runtime|native|endpoint|turnId|attachment|capabilities|workspace|approval/i,
    );
    await post(path(second.id), { ...next, readerIds: [] }).expect(201);
    expect(await view()).toMatchObject({ primary: null, visible: 1 });
    // Neither the count nor an out-of-range page may reveal the hidden main session.
    const emptyPage = await http()
      .get(api + '/' + target + '/sessions?page=2')
      .set('x-api-key', agentKey)
      .expect(200);
    expect(emptyPage.body.data).toEqual({
      items: [],
      total: 1,
      page: 2,
      pageSize: 50,
      totalPages: 1,
      hasNext: false,
      hasPrev: true,
    });
    const approval = { ...session, phase: 'approval' as const };
    await update(ws, streamId, 3, approval);
    expect(await view()).toMatchObject({ waiting: 0, unknown: 1 });
    await confirm(3, 0, approval);
    expect(await view()).toMatchObject({ waiting: 1, busy: 0 });
    const input = { ...session, phase: 'input' as const };
    await update(ws, streamId, 4, input);
    await confirm(4, 0, input);
    expect((await list()).body.data.items[0].phase).toBe('input');
    await confirm(4, 0, { ...input, runtimeId: 'superseded' });
    expect((await view()).unknown).toBe(1);
    await confirm(4, 0, input);
    expect(
      await ds.query('SELECT id FROM remote_commands WHERE endpoint_id=$1', [endpointId]),
    ).toHaveLength(0);
    ws.close();
    await once(ws, 'close');
    expect((await view()).unknown).toBe(1);
    await post('/sessions/' + first.id + '/clear').expect(201);
    expect((await list()).body.data.items).toEqual([]);
    await post('/endpoints/' + endpointId + '/revoke').expect(201);
    expect(
      await ds.query('SELECT version FROM remote_session_bindings WHERE endpoint_id=$1', [
        endpointId,
      ]),
    ).toHaveLength(0);
  });

  it('confers no rights by name, key or ownership of an Agent', async () => {
    const first = await pair();
    const second = await pair();
    expect(first.endpointId).not.toEqual(second.endpointId);
    const path = '/endpoints/' + first.endpointId + '/collaboration';
    expect((await get(path).expect(200)).body.data).toMatchObject(recommended);
    await get(path, other).expect(404);
    expect((await get('/endpoints', other)).body.data).toEqual([]);
    await post('/endpoints/' + first.endpointId + '/revoke', {}, other).expect(404);
    await get('/endpoints')
      .set('Authorization', 'Bearer ' + first.token)
      .expect(401);
    const stored = await ds.query(
      'SELECT token_hash FROM remote_endpoint_credentials WHERE endpoint_id=$1',
      [first.endpointId],
    );
    expect(JSON.stringify(stored)).not.toContain(first.token);
    await ds.query('UPDATE remote_endpoint_credentials SET expires_at=now() WHERE endpoint_id=$1', [
      first.endpointId,
    ]);
    expect((await once(connect(first.token), 'close'))[0]).toEqual(4401);
    await post('/endpoints/' + second.endpointId + '/commands', {
      commandId: randomUUID(),
      action: { kind: 'create', installationId, workspaceId },
    }).expect(409);
    const audit = JSON.stringify(
      await ds.query('SELECT * FROM audit_logs WHERE actor_id=$1', [owner]),
    );
    expect(audit).not.toContain(first.token);
    expect(audit).not.toContain(second.token);
  });

  it('separates human and device channels and allows a read-only preview before switching accounts', async () => {
    for (const op of ['start', 'poll', 'claim']) {
      await post(authPath + op, proposed).expect(403);
      await device(op, {}).set('x-api-key', agentKey).expect(403);
      await device(op, {}).set('Origin', 'https://example.invalid').expect(403);
      await device(op, {}).set('X-Forwarded-Proto', 'http').expect(403);
    }
    for (const op of ['preview', 'decide', 'status']) {
      await device(op, {}).expect(401);
      await device(op, {}).set('x-api-key', agentKey).expect(403);
      await post(authPath + op)
        .set('x-api-key', agentKey)
        .expect(403);
    }
    await device('start', { ...proposed, ownerId: other }).expect(400);
    await device('start', {
      ...proposed,
      workspaces: [{ ...authScope, label: 'D:\\private' }],
    }).expect(400);
    await device('start', { ...proposed, workspaces: [authScope, authScope] }).expect(400);
    const { linkId, userCode, deviceCode, expiresAt } = await startAuthorization();
    expect(await poll(deviceCode)).toEqual({ status: 'pending' });
    await post(authPath + 'preview', { linkId, userCode }).expect(400);
    const short = await preview(
      { userCode: userCode.slice(0, 3).toLowerCase() + '-' + userCode.slice(3) },
      other,
    );
    const { requestId } = short;
    expect(short).toEqual({ requestId, userCode, ...proposed, expiresAt });
    expect(short.requestId).not.toBe(linkId);
    expect(await preview({ linkId })).toEqual(short);
    await post(authPath + 'status', { requestId: 'invalid' }).expect(400);
    await post(authPath + 'status', { requestId, ownerId: other }).expect(400);
    await post(authPath + 'status', { requestId }).expect(404);
    await post(authPath + 'status', { requestId: randomUUID() }).expect(404);
    await post(authPath + 'decide', {
      requestId,
      decision: 'approve',
      linkId: randomUUID(),
    }).expect(404);
    await post(authPath + 'decide', { requestId, decision: 'approve', ownerId: other }).expect(400);
    const response = await post(authPath + 'decide', { requestId, decision: 'approve' }).expect(
      201,
    );
    expect(response.body.data).toEqual({ status: 'approved', confirmOnDevice: true });
    expect(await authorizationStatus(requestId)).toEqual({ status: 'approved' });
    await post(authPath + 'status', { requestId }, other).expect(404);
    await post(authPath + 'decide', { requestId, decision: 'approve', linkId }, other).expect(404);
    await post(authPath + 'preview', { userCode }, other).expect(404);
    const approval = await poll(deviceCode);
    if (approval.status !== 'approved') throw new Error('Expected approval');
    expect(approval).toEqual({
      status: 'approved',
      approvalId: expect.any(String),
      account: `#${owner.slice(0, 8)} · Remote test (@rh${owner})`,
      confirmOnDevice: true,
    });
    const claim = { deviceCode, approvalId: approval.approvalId, token: newToken() };
    await device('claim', { ...claim, deviceCode: linkId }).expect(400);
    await device('claim', { ...claim, deviceCode: newSecret() }).expect(401);
    await device('claim', { ...claim, approvalId: randomUUID() }).expect(401);
    await device('claim', { ...claim, token: 'rh1_' + deviceCode }).expect(400);
    const replies = await Promise.all([
      device('claim', claim).expect(201),
      device('claim', claim).expect(201),
    ]);
    const { endpointId } = authorizationClaimResultSchema.parse(replies[0].body.data);
    expect(replies[1].body.data).toEqual({ endpointId });
    const claimed = { status: 'claimed', endpointId };
    expect(await authorizationStatus(requestId)).toEqual(claimed);
    expect(await authorizationStatus(requestId)).toEqual(claimed);
    await post(authPath + 'status', { requestId }, other).expect(404);
    await device('status', { requestId })
      .set('Authorization', 'Bearer ' + claim.token)
      .expect(401);
    await device('claim', { ...claim, token: newToken() }).expect(401);
    expect(await poll(deviceCode)).toEqual({ status: 'expired' });
    const [row] = await ds.query('SELECT * FROM remote_authorizations WHERE id=$1', [requestId]);
    expect(row).toMatchObject({ status: 'claimed', owner_user_id: owner, endpoint_id: endpointId });
    expect(JSON.stringify(row)).not.toContain(deviceCode);
    expect(JSON.stringify(row)).not.toContain(linkId);
    const audit = await ds.query(
      'SELECT entity_id, new_data FROM audit_logs WHERE actor_id=$1 AND entity_id=ANY($2::uuid[])',
      [owner, [requestId, endpointId]],
    );
    expect(audit).toHaveLength(2);
    for (const value of [
      linkId,
      userCode,
      deviceCode,
      claim.token,
      authScope.workspaceId,
      approval.approvalId,
    ])
      expect(JSON.stringify(audit)).not.toContain(value);
    await post('/endpoints/' + endpointId + '/revoke').expect(201);
    await post(authPath + 'status', { requestId }).expect(404);
    await device('claim', claim).expect(401);
    expect((await once(connect(claim.token), 'close'))[0]).toBe(4401);
  }, 20_000);

  it('serializes rival decisions and tokens, does not leak claim rights across accounts, and fences revoke-all', async () => {
    const { linkId, deviceCode } = await startAuthorization();
    const { requestId } = await preview({ linkId });
    const attempts = await Promise.all(
      [owner, other].map((id) =>
        post(authPath + 'decide', { requestId, decision: 'approve', linkId }, id),
      ),
    );
    expect(attempts.map((x) => x.status).sort()).toEqual([201, 404]);
    const winner = attempts[0].status === 201 ? owner : other;
    const approval = await poll(deviceCode);
    if (approval.status !== 'approved') throw new Error('Missing approval');
    expect(approval.account).toContain(winner);
    const claims = [newToken(), newToken()].map((token) => ({
      token,
      deviceCode,
      approvalId: approval.approvalId,
    }));
    const replies = await Promise.all(claims.map((claim) => device('claim', claim)));
    expect(replies.map((x) => x.status).sort()).toEqual([201, 401]);
    const granted = replies.findIndex((x) => x.status === 201);
    const { endpointId } = authorizationClaimResultSchema.parse(replies[granted].body.data);
    expect(
      await ds.query('SELECT owner_user_id FROM remote_endpoints WHERE id=$1', [endpointId]),
    ).toEqual([{ owner_user_id: winner }]);
    const spare = await approvedRequest(winner);
    await device('claim', { ...spare.claim, token: claims[granted].token }).expect(409);
    expect((await poll(spare.claim.deviceCode)).status).toBe('approved');
    const racing = await approvedRequest(winner);
    const [race] = await Promise.all([
      device('claim', racing.claim),
      post('/revoke-all', {}, winner).expect(201),
    ]);
    expect([201, 401]).toContain(race.status);
    await device('claim', spare.claim).expect(401);
    await device('claim', racing.claim).expect(401);
    await device('claim', claims[granted]).expect(401);
    expect((await get('/endpoints', winner)).body.data).toEqual([]);
    expect((await once(connect(claims[granted].token), 'close'))[0]).toBe(4401);
  }, 20_000);

  it('expires requests without waiting for cleanup and never revives a rejected or inactive approval', async () => {
    const start = await startAuthorization();
    const { requestId } = await preview({ userCode: start.userCode });
    const denial = await post(authPath + 'decide', { requestId, decision: 'deny' }).expect(201);
    expect(denial.body.data).toEqual({ status: 'denied', confirmOnDevice: false });
    await post(authPath + 'status', { requestId }).expect(404);
    expect(await poll(start.deviceCode)).toEqual({ status: 'denied' });
    await post(authPath + 'decide', {
      requestId,
      decision: 'approve',
      linkId: start.linkId,
    }).expect(404);
    const pending = await startAuthorization();
    const expired = await preview({ linkId: pending.linkId });
    const accepted = await approvedRequest();
    await ds.query("UPDATE actors SET status='disabled' WHERE id=$1", [owner]);
    try {
      expect(await poll(accepted.claim.deviceCode)).toEqual({ status: 'expired' });
      await device('claim', accepted.claim).expect(401);
    } finally {
      await ds.query("UPDATE actors SET status='active' WHERE id=$1", [owner]);
    }
    await ds.query('UPDATE remote_authorizations SET expires_at=now() WHERE id=ANY($1::uuid[])', [
      [expired.requestId, accepted.requestId],
    ]);
    expect(await poll(pending.deviceCode)).toEqual({ status: 'expired' });
    await post(authPath + 'status', { requestId: accepted.requestId }).expect(404);
    await post(authPath + 'preview', { linkId: pending.linkId }).expect(404);
    await post(authPath + 'decide', { requestId: expired.requestId, decision: 'approve' }).expect(
      404,
    );
    await device('claim', accepted.claim).expect(401);
    await app.get(RemoteAuthorizationsService).sweep();
    expect(
      await ds.query('SELECT id FROM remote_authorizations WHERE id=ANY($1::uuid[])', [
        [expired.requestId, accepted.requestId],
      ]),
    ).toEqual([]);
  }, 20_000);

  describe('device discovery', () => {
    const codex = { ...authScope, harness: 'codex' };
    const project = { ...codex, projectId: randomUUID() };
    const another = { ...project, workspaceId: randomUUID(), projectId: randomUUID() };
    const kimi = {
      ...project,
      harness: 'kimi-desktop',
      installationId: randomUUID(),
      workspaceId: randomUUID(),
    };
    const all = { mode: 'all', revision: 1, excludedHarnesses: [], excludedProjects: [] };
    const selected = { ...all, mode: 'selected' };
    const automatic: Proposal = {
      name: 'Auto',
      workspaces: [],
      discovery: { excludedHarnesses: [] },
    };
    const projectSession = ({ installationId, workspaceId }: RemoteWorkspace): DeviceSession => ({
      ...session,
      installationId,
      workspaceId,
    });
    const endpointPath = (id: string) => '/endpoints/' + id;
    const rename = (id: string, body: object, user = owner) =>
      http()
        .put(base + endpointPath(id) + '/name')
        .set('Authorization', bearer(user))
        .send(body);
    const save = (id: string, body: object, user = owner) =>
      http()
        .put(base + endpointPath(id) + '/discovery?claude=1')
        .set('Authorization', bearer(user))
        .send(body);
    const view = async (id: string, user = owner) => {
      const rows: RemoteEndpoint[] = (await get('/endpoints', user).expect(200)).body.data;
      return rows.find((row) => row.id === id);
    };
    const sessions = async (id: string) => {
      const rows: RemoteSession[] = (await get('/sessions').expect(200)).body.data;
      return rows.filter((row) => row.endpointId === id);
    };
    const register = async (input = automatic) => {
      const { claim } = await approvedRequest(owner, input);
      const { endpointId } = authorizationClaimResultSchema.parse(
        (await device('claim', claim).expect(201)).body.data,
      );
      return { endpointId, token: claim.token };
    };
    const join = async (token: string, policy: object, workspaces: RemoteWorkspace[] = []) => {
      const ws = connect(token, false, false, false, true);
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces })).toEqual({
        type: 'ready',
        version: 1,
        discovery: policy,
      });
      return ws;
    };
    const catalog = async (ws: WebSocket, workspaces: RemoteWorkspace[]) => {
      ws.send(JSON.stringify({ type: 'catalog', workspaces }));
      // No separate catalog ACK. The ordered ping proves prior frames committed.
      expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
    };
    const conflict = async (ws: WebSocket, frame: object) => {
      const closed = once(ws, 'close');
      ws.send(JSON.stringify(frame));
      expect((await closed)[0]).toBe(4409);
    };

    describe('RH-25 device identity and explicit replacement', () => {
      // Use a real client key and the wire format, independently of the server's verifier.
      function identity() {
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        const key = publicKey.export({ format: 'jwk' }).x;
        if (!key) throw new Error('Expected Ed25519 public key');
        return {
          key,
          proof: (...fields: string[]) => ({
            'X-Chamber-Identity': key,
            'X-Chamber-Proof': sign(null, Buffer.from(JSON.stringify(fields)), privateKey).toString(
              'base64url',
            ),
          }),
        };
      }

      async function enrollment(
        signer = identity(),
        input = automatic,
        manual = false,
        account = owner,
      ) {
        const { linkId, userCode, deviceCode } = await startAuthorization(
          input,
          true,
          true,
          signer.key,
        );
        const locator = manual ? { userCode } : { linkId };
        const { requestId, recovery } = await preview(locator, account, true);
        if (!recovery) throw new Error('Missing replacement preview');
        const decision = { requestId, decision: 'approve', ...(!manual && { linkId }) };
        const approve = (replace?: object, user = account, enableCollaboration?: boolean) =>
          post(authPath + 'decide?claude=1', { ...decision, replace, enableCollaboration }, user);
        const createAnother = () =>
          post(authPath + 'decide?claude=1', { ...decision, createAnother: true }, account);
        const target = (endpointId: string) => {
          const row = recovery.targets.find((entry) => entry.endpointId === endpointId);
          if (!row) throw new Error('Missing replacement target');
          return row;
        };
        const replacement = (endpointId: string) => ({
          endpointId,
          revision: target(endpointId).revision,
        });
        const claim = async (token = newToken()) => {
          const result = await poll(deviceCode);
          if (result.status !== 'approved') throw new Error('Missing approval');
          expect(result.confirmOnDevice).toBe(manual);
          const body = { deviceCode, approvalId: result.approvalId, token };
          const headers = signer.proof(
            'chamber.remote.claim.v1',
            deviceCode,
            result.approvalId,
            body.token,
          );
          return { body, headers, send: () => device('claim', body).set(headers) };
        };
        return { locator, approve, createAnother, claim, target, replacement, requestId };
      }

      it.each([true, false])(
        'applies the owner choice (%s) at claim, never on replay',
        async (enabled) => {
          const request = await enrollment(identity(), automatic, !enabled);
          await post(authPath + 'decide', {
            requestId: request.requestId,
            decision: 'deny',
            enableCollaboration: enabled,
          }).expect(400);
          await request.approve(undefined, owner, enabled).expect(201);
          const receipt = await request.claim();
          await device('claim', { ...receipt.body, enableCollaboration: !enabled })
            .set(receipt.headers)
            .expect(400);
          const { endpointId } = authorizationClaimResultSchema.parse(
            (await receipt.send().expect(201)).body.data,
          );
          const path = endpointPath(endpointId) + '/collaboration';
          const policy = (await get(path).expect(200)).body.data;
          expect(policy).toMatchObject({ ...recommended, paused: !enabled });
          const saved = (await post(path, { ...policy, paused: enabled }).expect(201)).body.data;
          await receipt.send().expect(201);
          expect((await get(path).expect(200)).body.data).toEqual(saved);
          await post(endpointPath(endpointId) + '/revoke').expect(201);
        },
      );

      it('requires a deliberate second machine for a name collision without changing the first', async () => {
        const input = { ...automatic, name: 'Work Laptop' };
        const { endpointId, token } = await register(input);
        const ws = await join(token, all);
        const next = await enrollment(identity(), { ...input, name: 'Ｗork  LAPTOP' }, true);
        expect(next.target(endpointId)).toMatchObject({ matched: false, online: true });
        // An older page can still approve a genuinely new name, never an ambiguous one.
        await next.approve().expect(409);
        await next.approve(next.replacement(endpointId)).expect(409);
        await next.createAnother().expect(201);
        const claim = await next.claim();
        const another = authorizationClaimResultSchema.parse(
          (await claim.send().expect(201)).body.data,
        );
        expect(another.endpointId).not.toBe(endpointId);
        expect((await claim.send().expect(201)).body.data).toEqual(another);
        expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
        await post(endpointPath(another.endpointId) + '/revoke').expect(201);
        await post(endpointPath(endpointId) + '/revoke').expect(201);
      }, 20_000);

      it('never treats a known identity as another machine, including after rename', async () => {
        const signer = identity();
        const original = await enrollment(signer, { ...automatic, name: 'Desk' });
        await original.approve().expect(201);
        const { endpointId } = authorizationClaimResultSchema.parse(
          (await (await original.claim()).send().expect(201)).body.data,
        );
        await rename(endpointId, { expectedName: 'Desk', name: 'Office' }).expect(200);
        const path = endpointPath(endpointId) + '/collaboration';
        const old = (await get(path).expect(200)).body.data;
        expect(old).toMatchObject(recommended);
        const paused = (await post(path, { ...old, paused: true }).expect(201)).body.data;
        const again = await enrollment(signer, { ...automatic, name: 'Desk' });
        expect(again.target(endpointId)).toMatchObject({ matched: true, name: 'Office' });
        await again.createAnother().expect(409);
        await again.approve(again.replacement(endpointId), owner, true).expect(201);
        expect((await get(path).expect(200)).body.data).toEqual(paused);
        expect(await authorizationStatus(again.requestId)).toEqual({ status: 'approved' });
        expect((await (await again.claim()).send().expect(201)).body.data).toEqual({ endpointId });
        const restored = (await get(path).expect(200)).body.data;
        expect(restored).toMatchObject(recommended);
        expect(restored.version).not.toBe(paused.version);
        expect(await authorizationStatus(again.requestId)).toEqual({
          status: 'claimed',
          endpointId,
        });
        await post(authPath + 'status', { requestId: original.requestId }).expect(404);
        expect((await view(endpointId))?.name).toBe('Office');
        await post(endpointPath(endpointId) + '/revoke').expect(201);
      }, 20_000);

      it('serializes competing same-name claims with distinct keys and scopes checks to active owner records', async () => {
        const input = { ...automatic, name: 'Parallel' };
        const requests = await Promise.all([
          enrollment(identity(), input),
          enrollment(identity(), input),
        ]);
        await Promise.all(requests.map((entry) => entry.approve().expect(201)));
        const claims = await Promise.all(requests.map((entry) => entry.claim()));
        const results = await Promise.all(claims.map((entry) => entry.send()));
        expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
        const first = authorizationClaimResultSchema.parse(
          results.find((entry) => entry.status === 201)?.body.data,
        );
        const foreign = await enrollment(identity(), input, false, other);
        await foreign.approve().expect(201);
        const second = authorizationClaimResultSchema.parse(
          (await (await foreign.claim()).send().expect(201)).body.data,
        );
        expect(second.endpointId).not.toBe(first.endpointId);
        await post(endpointPath(first.endpointId) + '/revoke').expect(201);
        const afterRevocation = await enrollment(identity(), input);
        await afterRevocation.approve().expect(201);
        await post(endpointPath(second.endpointId) + '/revoke', {}, other).expect(201);
      }, 20_000);

      it('binds the signed claim to the request, approval and credential, even on a lost response', async () => {
        const signer = identity();
        await device('start', automatic)
          .set('X-Chamber-Identity', signer.key + '=')
          .expect(400);
        const request = await enrollment(signer);
        expect(await preview(request.locator)).not.toHaveProperty('recovery');
        await request.approve().expect(201);
        const { body, headers, send } = await request.claim();
        await device('claim', body).expect(401);
        await device('claim', body)
          .set(
            identity().proof(
              'chamber.remote.claim.v1',
              body.deviceCode,
              body.approvalId,
              body.token,
            ),
          )
          .expect(401);
        await device('claim', { ...body, token: newToken() })
          .set(headers)
          .expect(401);
        const { endpointId } = authorizationClaimResultSchema.parse(
          (await send().expect(201)).body.data,
        );
        expect((await send().expect(201)).body.data).toEqual({ endpointId });
        await device('claim', body)
          .set(headers)
          .set('X-Chamber-Proof', signer.proof('unrelated')['X-Chamber-Proof'])
          .expect(401);
        const duplicate = await enrollment(signer);
        expect(duplicate.target(endpointId)).toMatchObject({ matched: true, online: false });
        await duplicate.approve().expect(409);
        await duplicate.approve(duplicate.replacement(endpointId)).expect(201);
        const expired = await duplicate.claim();
        await ds.query('UPDATE remote_authorizations SET expires_at=now() WHERE id=$1', [
          duplicate.requestId,
        ]);
        await expired.send().expect(401);
        expect((await send().expect(201)).body.data).toEqual({ endpointId });
        await post(endpointPath(endpointId) + '/revoke').expect(201);
        await send().expect(401);
      }, 20_000);

      it('allows only one initial registration when two approved requests share the same key', async () => {
        const signer = identity();
        const requests = await Promise.all([enrollment(signer), enrollment(signer)]);
        await Promise.all(requests.map((request) => request.approve().expect(201)));
        const claims = await Promise.all(requests.map((request) => request.claim()));
        const replies = await Promise.all(claims.map((claim) => claim.send()));
        expect(replies.map((response) => response.status).sort()).toEqual([201, 409]);
        const { endpointId } = authorizationClaimResultSchema.parse(
          replies.find((response) => response.status === 201)?.body.data,
        );
        expect(
          await ds.query(
            'SELECT id FROM remote_endpoints WHERE owner_user_id=$1 AND identity_key=$2 AND revoked_at IS NULL',
            [owner, signer.key],
          ),
        ).toEqual([{ id: endpointId }]);
        await post(endpointPath(endpointId) + '/revoke').expect(201);
      }, 20_000);

      it('registers a legacy token once on hello, keeping older clients compatible without allowing another key', async () => {
        const { token, endpointId } = await register();
        const signer = identity();
        const open = (key: ReturnType<typeof identity>, id = endpointId) =>
          connectWithHeaders(token, {
            'X-Chamber-Discovery': '1',
            ...key.proof('chamber.remote.identity.v1', id, token),
          });
        const hello: DeviceFrame = { type: 'hello', version: 1, workspaces: [] };
        const rejectHello = async (ws: WebSocket) => {
          const closed = once(ws, 'close');
          ws.once('open', () => ws.send(JSON.stringify(hello)));
          expect((await closed)[0]).toBe(4401);
        };
        await rejectHello(open(identity(), randomUUID()));
        const ws = open(signer);
        await once(ws, 'open');
        expect(await exchange(ws, hello)).toEqual({ type: 'ready', version: 1, discovery: all });
        await rejectHello(open(identity()));
        expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
        const legacy = await join(token, all);
        const request = await enrollment(signer);
        expect(request.target(endpointId)).toMatchObject({ matched: true, online: true });
        await request.approve(request.replacement(endpointId)).expect(409);
        expect(await exchange(legacy, { type: 'ping' })).toEqual({ type: 'pong' });
        await post(endpointPath(endpointId) + '/revoke').expect(201);
      }, 20_000);

      it('requires the current owner and revision and checks the old lease again when claiming', async () => {
        const { token, endpointId } = await register();
        const request = await enrollment();
        const replace = request.replacement(endpointId);
        await request.approve({ ...replace, confirmScopeChange: false }).expect(400);
        await request.approve({ ...replace, revision: '' }).expect(400);
        const legacy = await startAuthorization(automatic);
        const oldPage = await preview({ linkId: legacy.linkId }, owner, true);
        expect(oldPage).not.toHaveProperty('recovery');
        await post(authPath + 'decide?claude=1', {
          requestId: oldPage.requestId,
          linkId: legacy.linkId,
          decision: 'approve',
          replace,
        }).expect(409);
        const foreign = await preview(request.locator, other, true);
        expect(foreign.recovery?.targets.map((entry) => entry.endpointId)).not.toContain(
          endpointId,
        );
        await request.approve(replace, other).expect(404);
        const name = 'Office computer';
        await rename(endpointId, { expectedName: automatic.name, name }).expect(200);
        await request.approve(replace).expect(409);
        const next = await enrollment();
        expect(next.target(endpointId)).toMatchObject({ name, online: false, restricted: false });
        await next.approve(next.replacement(endpointId)).expect(201);
        // The user approved an offline endpoint. Its legitimate owner has since reconnected.
        const ws = await join(token, all);
        const claim = await next.claim();
        await claim.send().expect(409);
        expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
        await post(endpointPath(endpointId) + '/revoke').expect(201);
        await claim.send().expect(401);
        await request.approve(replace).expect(404);
        const revoked = await preview(request.locator, owner, true);
        expect(revoked.recovery?.targets.map((entry) => entry.endpointId)).not.toContain(
          endpointId,
        );
      }, 20_000);

      it('commits only one competing replacement and never reissues an old receipt or a losing credential', async () => {
        const original = await approvedRequest(owner, automatic);
        const { endpointId } = authorizationClaimResultSchema.parse(
          (await device('claim', original.claim).expect(201)).body.data,
        );
        const requests = await Promise.all([enrollment(), enrollment()]);
        const claims = await Promise.all(
          requests.map(async (request) => {
            await request.approve(request.replacement(endpointId)).expect(201);
            return request.claim();
          }),
        );
        const replies = await Promise.all(claims.map((claim) => claim.send()));
        expect(replies.map((response) => response.status).sort()).toEqual([201, 409]);
        const winner = replies.findIndex((response) => response.status === 201);
        expect(replies[winner].body.data).toEqual({ endpointId });
        expect((await claims[winner].send().expect(201)).body.data).toEqual({ endpointId });
        await claims[1 - winner].send().expect(409);
        await device('claim', original.claim).expect(401);
        for (const token of [original.claim.token, claims[1 - winner].body.token])
          expect((await once(connect(token), 'close'))[0]).toBe(4401);
        expect(
          await ds.query(
            'SELECT revoked_at IS NULL AS active FROM remote_endpoint_credentials WHERE endpoint_id=$1 ORDER BY active',
            [endpointId],
          ),
        ).toEqual([{ active: false }, { active: true }]);
        await post(endpointPath(endpointId) + '/revoke').expect(201);
      }, 20_000);

      it('archives only previously visible sessions, retires grants and restarts discovery with a separate stream', async () => {
        const name = 'Study laptop';
        const { endpointId, token } = await register({ ...automatic, name });
        const initial = await join(token, all);
        const stream = randomUUID();
        await catalog(initial, [project, another]);
        await update(initial, stream, 1, projectSession(project), [message(1)]);
        const first = await sessionFor(endpointId);
        await update(initial, stream, 2, { ...projectSession(another), nativeId: 'excluded' }, [
          message(2),
        ]);
        const excluded = (await sessions(endpointId)).find((row) => row.id !== first.id);
        if (!excluded) throw new Error('Missing second project');
        const path = '/sessions/' + first.id;
        const binding = {
          version: null,
          primary: true,
          agentId: await ownedAgent(),
          readerIds: [agent],
        };
        await post(path + '/binding', binding).expect(201);
        const commands = endpointPath(endpointId) + '/commands';
        const send = {
          commandId: randomUUID(),
          sessionId: first.id,
          expectedRuntimeId: session.runtimeId,
          action: { kind: 'send', mode: 'steer', expectedTurnId: session.turnId, text: 'pending' },
        };
        const delivery = nextFrame(initial);
        await post(commands, send).expect(201);
        expect(await delivery).toMatchObject({ command: { commandId: send.commandId } });
        const closed = once(initial, 'close');
        await save(endpointId, { ...all, excludedProjects: [another.projectId] }).expect(200);
        await closed;
        const request = await enrollment(
          identity(),
          {
            ...automatic,
            discovery: { excludedHarnesses: ['kimi-web'] },
          },
          true,
        );
        const replace = request.replacement(endpointId);
        expect(request.target(endpointId)).toMatchObject({
          restricted: true,
          online: false,
          matched: false,
        });
        await request.approve(replace).expect(409);
        await request.approve({ ...replace, confirmScopeChange: true }).expect(201);
        // Approval is not a cutover. Even a failed token insert must leave old grants intact.
        const collision = await request.claim(token);
        await collision.send().expect(409);
        const claim = await request.claim();
        expect((await get(path + '/binding').expect(200)).body.data.agentId).toBe(binding.agentId);
        expect((await get('/commands/' + send.commandId).expect(200)).body.data.state).toBe(
          'pending',
        );
        expect((await claim.send().expect(201)).body.data).toEqual({ endpointId });
        expect((await once(connect(token), 'close'))[0]).toBe(4401);
        const collaboration = (await get(endpointPath(endpointId) + '/collaboration').expect(200))
          .body.data;
        expect(collaboration).toMatchObject({ paused: true, projects: [] });
        const current = await view(endpointId);
        expect(current).toMatchObject({
          name,
          workspaces: [],
          discovery: {
            catalog: [],
            mode: 'all',
            excludedHarnesses: ['kimi-web'],
            excludedProjects: [],
          },
        });
        const policy = { ...all, revision: 3, excludedHarnesses: ['kimi-web'] };
        const rejected = await join(claim.body.token, policy);
        await conflict(rejected, { type: 'catalog', workspaces: [project] });
        const live = await join(claim.body.token, policy);
        const fresh = { ...project, installationId: randomUUID(), workspaceId: randomUUID() };
        await catalog(live, [fresh]);
        await update(live, randomUUID(), 1, projectSession(fresh), [message(3)]);

        // Same native ID and runtime under a new installation cannot merge or control history.
        const entries = await sessions(endpointId);
        expect(entries).toMatchObject([{ workspaceId: fresh.workspaceId }]);
        const [active] = entries;
        expect(active.id).not.toBe(first.id);
        expect(
          (await get('/sessions/' + active.id + '/snapshot').expect(200)).body.data.messages,
        ).toEqual([message(3)]);
        const recovered: RemoteSession[] = (await get('/sessions?recovery=1').expect(200)).body
          .data;
        const archived = {
          id: first.id,
          archivedWorkspace: {
            installationId: project.installationId,
            workspaceId: project.workspaceId,
            label: project.label,
            create: false,
          },
        };
        const visible = recovered.filter((row) => row.endpointId === endpointId);
        expect(visible).toHaveLength(2);
        expect(visible.find((row) => row.id === first.id)).toMatchObject(archived);
        await get(path + '/snapshot').expect(404);
        await get(path + '/snapshot?recovery=1', other).expect(404);
        await get('/sessions/' + excluded.id + '/snapshot?recovery=1').expect(404);
        expect((await get(path + '/snapshot?recovery=1').expect(200)).body.data).toMatchObject({
          session: {
            ...archived,
            approvals: [],
            capabilities: { send: false, resume: false, approve: false, stop: false },
          },
          messages: [message(1)],
        });
        await get(path + '/binding').expect(404);
        await post(path + '/binding', binding).expect(404);
        expect(
          await ds.query('SELECT session_id FROM remote_session_bindings WHERE endpoint_id=$1', [
            endpointId,
          ]),
        ).toEqual([]);
        await post(commands, { ...send, commandId: randomUUID() }).expect(404);
        await get('/commands/' + send.commandId).expect(404);
        expect(
          await ds.query('SELECT state FROM remote_commands WHERE command_id=$1', [send.commandId]),
        ).toEqual([{ state: 'unknown' }]);
        await post(endpointPath(endpointId) + '/revoke').expect(201);
        await get(path + '/snapshot?recovery=1').expect(404);
      }, 20_000);
    });

    it('renames an offline device privately and serializes edits without duplicating retries', async () => {
      const expectedName = ' Original desktop ';
      const { endpointId } = await register({ ...automatic, name: expectedName });
      const body = { name: '书房电脑', expectedName };
      await rename('bad-id', body).expect(400);
      await rename(endpointId, body, other).expect(404);
      await rename(randomUUID(), body).expect(404);
      await rename(endpointId, body).set('x-api-key', agentKey).expect(403);
      await http()
        .put(base + endpointPath(endpointId) + '/name')
        .set('x-api-key', agentKey)
        .send(body)
        .expect(403);
      await rename(endpointId, { ...body, ownerId: other }).expect(400);
      await rename(endpointId, { name: body.name }).expect(400);
      for (const name of [' ', 'a\n', 'a\ud800', '\u200b', 'a'.repeat(97)])
        await rename(endpointId, { ...body, name }).expect(400);
      await rename(endpointId, { ...body, expectedName: expectedName.trim() }).expect(409);
      expect(await view(endpointId)).toMatchObject({ name: expectedName, online: false });

      const events = await fetch(url + base + '/events', {
        headers: { Authorization: bearer(owner) },
        signal: abort.signal,
      });
      expect(events.status).toBe(200);
      const changes = await Promise.all([
        rename(endpointId, body),
        rename(endpointId, { ...body, name: '客厅电脑' }),
      ]);
      expect(changes.map((change) => change.status).sort()).toEqual([200, 409]);
      const name = changes[0].status === 200 ? body.name : '客厅电脑';
      const result = { id: endpointId, name };
      expect(changes.find((change) => change.status === 200)?.body.data).toEqual(result);
      const retry = await rename(endpointId, { name, expectedName }).expect(200);
      expect(retry.body.data).toEqual(result);
      expect(await view(endpointId)).toMatchObject({ ...result, online: false });
      const audit = await ds.query(
        'SELECT new_data FROM audit_logs WHERE actor_id=$1 AND entity_id=$2 AND action=$3',
        [owner, endpointId, AuditAction.UPDATE],
      );
      expect(audit).toEqual([{ new_data: { renamed: true } }]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
      await rename(endpointId, { name, expectedName }).expect(404);
      const hints = (await events.text())
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      expect(hints.filter((hint) => hint.endpointId === endpointId)).toEqual([
        { type: 'refresh', endpointId },
        { type: 'revoked', endpointId },
      ]);
    }, 20_000);

    it('keeps the same live lease, credential and sessions across duplicate labels and reconnect', async () => {
      const { endpointId, token } = await register();
      const second = await pair();
      const ws = await join(token, all);
      await catalog(ws, [project]);
      const stream = randomUUID();
      await update(ws, stream, 1, projectSession(project), [message(1)]);
      const original = await sessionFor(endpointId);
      const before = await view(endpointId);
      const due = await setRemaining(endpointId, 1);
      const name = 'Same device name';
      const edit = { name: '  ' + name + '  ', expectedName: automatic.name };
      const response = await rename(endpointId.toUpperCase(), edit).expect(200);
      expect(response.body.data).toEqual({ id: endpointId, name });
      expect(await view(endpointId)).toEqual({ ...before, name });
      expect(await view(second.endpointId)).toMatchObject({ name, online: false });
      expect(await expiry(endpointId)).toEqual(due);
      expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
      const reconnected = await join(token, all);
      await update(reconnected, stream, 2, projectSession(project));
      expect(await view(endpointId)).toMatchObject({ name, online: true, workspaces: [project] });
      expect(await sessions(endpointId)).toMatchObject([{ id: original.id }]);
      expect((await get('/sessions/' + original.id + '/snapshot')).body.data.messages).toEqual([
        message(1),
      ]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
      await post(endpointPath(second.endpointId) + '/revoke').expect(201);
    }, 20_000);

    it('RH-33 preserves native tool order when a new reader fills missing reasoning and revises a step', async () => {
      const { token, endpointId } = await register();
      const dsh = { ...kimi, harness: 'deepseek-harness' };
      const ws = connectWithHeaders(token, {
        'X-Chamber-Discovery': '1',
        'X-Chamber-DSH': '1',
        'X-Chamber-Reasoning-Ranges': '1',
      });
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [] })).toMatchObject({
        type: 'ready',
        dsh: true,
        reasoningRanges: true,
      });
      await catalog(ws, [dsh]);
      const stream = randomUUID();
      const native = projectSession(dsh);
      const a = { ...message(1), role: 'tool' as const, text: 'Command · completed' };
      const b = { ...a, messageId: '3' };
      const reply = { ...message(4), text: '答' };
      await update(ws, stream, 1, native, [a, b, reply]);
      const earlier = (n: number) => new Date(Date.parse(a.at) - n).toISOString();
      const thought = { ...message(2), text: '想😊', reasoningRanges: [[0, 3]] };
      const revised = { ...reply, text: '思路\n答', reasoningRanges: [[0, 2]] };
      const rows = [
        { ...a, historyOrderAt: earlier(3) },
        { ...thought, historyOrderAt: earlier(2) },
        { ...b, historyOrderAt: earlier(1) },
        revised,
      ];
      await update(ws, stream, 2, native, rows);
      await update(ws, stream, 3, native, rows);
      const [item] = await sessions(endpointId);
      const path = '/sessions/' + item.id + '/snapshot';
      expect((await get(path).expect(200)).body.data.messages).toEqual([a, thought, b, revised]);
      await get(path, other).expect(404);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    });

    it('negotiates DeepSeek Harness without expanding earlier explicit device scopes', async () => {
      const old = ['codex', 'kimi-desktop', 'kimi-web'] as const;
      const { linkId } = await startAuthorization(
        { ...automatic, discovery: { excludedHarnesses: ['kimi-desktop', 'kimi-web'] } },
        false,
      );
      expect((await preview({ linkId })).discovery?.excludedHarnesses).toEqual([
        'kimi-desktop',
        'kimi-web',
        'deepseek-harness',
        'claude-code',
      ]);
      const { token, endpointId } = await register({
        ...automatic,
        discovery: { excludedHarnesses: [...old] },
      });
      const dsh = { ...kimi, harness: 'deepseek-harness' };
      const ws = connect(token, false, false, false, true, true);
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [] })).toEqual({
        type: 'ready',
        version: 1,
        dsh: true,
        discovery: { ...all, excludedHarnesses: old },
      });
      await catalog(ws, [project, dsh]);
      expect((await view(endpointId))?.workspaces).toEqual([dsh]);
      await update(ws, randomUUID(), 1, projectSession(dsh));
      expect(await sessions(endpointId)).toHaveLength(1);
      const restricted = { ...all, excludedHarnesses: ['deepseek-harness'] };
      await save(endpointId, restricted).expect(200);
      const legacy = await join(token, { ...all, revision: 2 });
      expect(await view(endpointId)).toMatchObject({
        workspaces: [project],
        discovery: { ...restricted, revision: 2 },
      });
      expect(await sessions(endpointId)).toHaveLength(0);
      const closed = once(legacy, 'close');
      legacy.send(JSON.stringify({ type: 'catalog', workspaces: [dsh] }));
      expect((await closed)[0]).toBe(4400);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    });

    it('keeps old selections narrow through preview, claim, older browsers and WS downgrade', async () => {
      const claude = { ...kimi, harness: 'claude-code' };
      const excludedHarnesses = ['kimi-desktop', 'kimi-web', 'codex'] as const;
      const request = await startAuthorization(
        { ...automatic, discovery: { excludedHarnesses: [...excludedHarnesses] } },
        true,
        false,
      );
      const { linkId, deviceCode } = request;
      const scope = await preview({ linkId });
      const effective = [...excludedHarnesses, 'claude-code'];
      expect(scope.discovery).toEqual({ excludedHarnesses: effective });
      await post(authPath + 'decide', {
        requestId: scope.requestId,
        decision: 'approve',
        linkId,
      }).expect(201);
      const result = await poll(deviceCode);
      if (result.status !== 'approved') throw new Error('Missing approval');
      const token = newToken();
      const { endpointId } = authorizationClaimResultSchema.parse(
        (await device('claim', { deviceCode, approvalId: result.approvalId, token }).expect(201))
          .body.data,
      );
      const ws = connect(token, false, false, true, true, true, true);
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [] })).toEqual({
        type: 'ready',
        version: 1,
        claude: true,
        dsh: true,
        discovery: { ...all, excludedHarnesses: effective },
      });
      await catalog(ws, [claude]);
      expect((await view(endpointId))?.workspaces).toEqual([]);
      await http()
        .put(base + endpointPath(endpointId) + '/discovery')
        .set('Authorization', bearer(owner))
        .send(all)
        .expect(200);
      expect((await view(endpointId))?.discovery?.excludedHarnesses).toEqual(['claude-code']);
      const legacy = await join(token, { ...all, revision: 2 });
      const closed = once(legacy, 'close');
      legacy.send(JSON.stringify({ type: 'catalog', workspaces: [claude] }));
      expect((await closed)[0]).toBe(4400);
      await save(endpointId, { ...all, revision: 2 }).expect(200);
      expect((await view(endpointId))?.workspaces).toEqual([{ ...claude, create: false }]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    });

    it('does not authorize an undisclosed Claude selection from an older browser', async () => {
      const { linkId, deviceCode } = await startAuthorization({
        ...proposed,
        workspaces: [],
        discovery: { excludedHarnesses: ['codex', 'kimi-web', 'kimi-desktop', 'deepseek-harness'] },
      });
      const { requestId } = await preview({ linkId });
      const body = { linkId, requestId, decision: 'approve' };
      await post(authPath + 'decide', body).expect(409);
      expect((await poll(deviceCode)).status).toBe('pending');
      await post(authPath + 'decide?claude=1', body).expect(201);
      expect((await poll(deviceCode)).status).toBe('approved');
    });

    it('keeps Antigravity history compatible and negotiates owner-only input without inventing a turn', async () => {
      const feature = 'X-Chamber-Antigravity';
      const { linkId, deviceCode } = (
        await device('start', automatic)
          .set(feature, '1')
          .set('X-Chamber-Claude', '1')
          .set('X-Chamber-DSH', '1')
          .expect(201)
      ).body.data;
      const scope = (
        await post(authPath + 'preview', { linkId })
          .set(feature, '1')
          .expect(201)
      ).body.data;
      expect(scope.discovery.excludedHarnesses).toEqual([]);
      const accept = { requestId: scope.requestId, linkId, decision: 'approve' };
      await post(authPath + 'decide?claude=1', accept).expect(409);
      await post(authPath + 'decide?claude=1', accept)
        .set(feature, '1')
        .expect(201);
      const approval = await poll(deviceCode);
      if (approval.status !== 'approved') throw new Error('Expected owner approval');
      const token = newToken();
      const { endpointId } = (
        await device('claim', { deviceCode, approvalId: approval.approvalId, token }).expect(201)
      ).body.data;
      const ws = connectWithHeaders(token, {
        [feature]: '1',
        'X-Chamber-Antigravity-Input': '1',
        'X-Chamber-Discovery': '1',
        'X-Chamber-Offline': '1',
      });
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [] })).toMatchObject({
        antigravity: true,
        antigravityInput: true,
        offline: true,
        discovery: all,
      });
      const ag = { ...project, harness: 'antigravity', create: false };
      await catalog(ws, [ag]);
      const stream = randomUUID();
      const cold: DeviceSession = {
        ...projectSession(ag),
        phase: 'unloaded',
        turnId: null,
        capabilities: {
          offline: 'catalog',
          send: false,
          stop: false,
          approve: false,
          busySend: 'none',
          resume: false,
        },
      };
      await update(ws, stream, 1, cold);
      const original = await sessionFor(endpointId);
      const path = '/sessions/' + original.id;
      const read = async () =>
        (
          await get(path + '/snapshot')
            .set('X-Chamber-Offline', '1')
            .expect(200)
        ).body.data;
      expect((await read()).messages).toEqual([]);
      const command = (action: object) =>
        post(endpointPath(endpointId) + '/commands', {
          commandId: randomUUID(),
          sessionId: original.id,
          expectedRuntimeId: cold.runtimeId,
          action,
        }).set('X-Chamber-Offline', '1');
      await command({ kind: 'open', resume: true }).expect(409);
      await command({ kind: 'send', mode: 'auto', text: 'no send', expectedTurnId: null }).expect(
        409,
      );
      const received = nextFrame(ws);
      await command({ kind: 'open' }).expect(201);
      const commandFrame = await received;
      if (commandFrame.type !== 'command') throw new Error('Expected an open command');
      const open = commandFrame.command;
      const history: DeviceSession = {
        ...cold,
        runtimeId: 'r1',
        capabilities: { ...cold.capabilities, offline: 'history' },
      };
      await update(ws, stream, 2, history, [message(1), message(2)]);
      await receipt(ws, open.commandId, 'applied');
      await update(ws, stream, 3, { ...cold, runtimeId: 'r1' });
      expect((await read()).messages).toHaveLength(2);
      await update(ws, stream, 4, history, [message(2)]);
      expect((await read()).messages).toHaveLength(2);
      await update(ws, stream, 5, { ...history, runtimeId: 'r2' }, [
        { ...message(1), text: 'replaced' },
      ]);
      expect((await read()).messages).toMatchObject([{ text: 'replaced' }]);
      const live: DeviceSession = {
        ...history,
        phase: 'idle',
        runtimeId: 'live',
        capabilities: {
          busySend: 'none',
          send: true,
          stop: false,
          approve: false,
          resume: false,
          media: { images: false, files: true, fetch: false },
        },
      };
      const input = 'X-Chamber-Antigravity-Input';
      await update(ws, stream, 6, live);
      expect((await read()).session.capabilities).toMatchObject({
        offline: 'history',
        send: false,
      });
      const attach = (
        await get(path + '/snapshot')
          .set(input, '1')
          .expect(200)
      ).body.data;
      expect(attach.session.capabilities.send).toBe(true);
      expect(attach.messages).toHaveLength(1);
      const send = {
        commandId: randomUUID(),
        sessionId: original.id,
        expectedRuntimeId: 'live',
        action: {
          kind: 'send',
          mode: 'auto',
          expectedTurnId: null,
          confirmUnknownAccess: true,
          text: 'same',
        },
      };
      const issue = (body: object) => post(endpointPath(endpointId) + '/commands', body);
      await issue(send).expect(409);
      await issue({ ...send, action: { ...send.action, confirmUnknownAccess: undefined } })
        .set(input, '1')
        .expect(409);
      // Older workers reject unfamiliar fields. The original command ID stays usable.
      const native = {
        ...send.action,
        confirmUnknownAccess: undefined,
        antigravityAccess: 'native',
      };
      const upgrade = await issue({ ...send, action: native })
        .set(input, '1')
        .expect(409);
      expect(upgrade.body.data.reason).toBe('antigravity_connector_update_required');
      await issue({ ...send, action: { ...send.action, mode: 'steer' } })
        .set(input, '1')
        .expect(409);
      await issue({ ...send, expectedRuntimeId: 'r2' })
        .set(input, '1')
        .expect(409);
      const outgoing = nextFrame(ws);
      await issue(send).set(input, '1').expect(201);
      expect(await outgoing).toMatchObject({
        type: 'command',
        command: {
          commandId: send.commandId,
          action: send.action,
          target: { runtimeId: 'live', nativeId: cold.nativeId },
        },
      });
      const concurrent = { ...send, commandId: randomUUID() };
      await issue(concurrent).set(input, '1').expect(409);
      await update(ws, stream, 7, {
        ...live,
        phase: 'unknown',
        capabilities: { ...live.capabilities, send: false },
      });
      ws.send(
        JSON.stringify({
          type: 'receipt',
          receipt: { commandId: send.commandId, state: 'accepted', delivery: 'native' },
        }),
      );
      expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
      expect((await issue(send).set(input, '1').expect(201)).body.data).toMatchObject({
        state: 'accepted',
        delivery: 'native',
      });
      await issue(concurrent).set(input, '1').expect(409);
      await update(ws, stream, 8, live, [
        { ...message(2), role: 'user', turnId: null, text: 'same' },
      ]);
      expect((await read()).messages).toHaveLength(2);
      await post(path + '/clear').expect(201);
      await update(ws, stream, 9, history, [message(2)]);
      await update(ws, stream, 10, { ...cold, nativeId: 'other' });
      const rows = await sessions(endpointId);
      expect(rows).toHaveLength(1);
      expect(rows[0].id).not.toBe(original.id);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20000);

    it('RH-65 negotiates Antigravity media independently of creation and binds image-only input', async () => {
      const { token, endpointId } = await register();
      const input = 'X-Chamber-Antigravity-Input';
      const headers = {
        'X-Chamber-Antigravity': '1',
        'X-Chamber-Discovery': '1',
        'X-Chamber-Offline': '1',
        [input]: '1',
      };
      await save(endpointId, all).set('X-Chamber-Antigravity', '1').expect(200);
      const hello = { type: 'hello' as const, version: 1 as const, workspaces: [] };
      const ag = { ...project, harness: 'antigravity', create: false };
      const live: DeviceSession = {
        ...projectSession(ag),
        phase: 'idle',
        turnId: null,
        capabilities: {
          send: true,
          busySend: 'none',
          stop: false,
          approve: false,
          resume: false,
          media: { files: true, images: true, fetch: true },
        },
      };
      const old = connectWithHeaders(token, headers);
      await once(old, 'open');
      expect(await exchange(old, hello)).not.toHaveProperty('antigravityMedia');
      await catalog(old, [ag]);
      await conflict(old, {
        type: 'update',
        streamId: randomUUID(),
        seq: 1,
        update: { session: live, messages: [] },
      });

      const ws = connectWithHeaders(token, {
        ...headers,
        'X-Chamber-Antigravity-Media': '1',
        'X-Chamber-Antigravity-Native-Input': '1',
      });
      await once(ws, 'open');
      const ready = await exchange(ws, hello);
      expect(ready).toMatchObject({ antigravityInput: true, antigravityMedia: true });
      expect(ready).not.toHaveProperty('antigravityCreation');
      await catalog(ws, [ag]);
      const stream = randomUUID();
      await update(ws, stream, 1, live);
      const { id } = await sessionFor(endpointId);
      const image: RemoteAttachment = (
        await upload(id, await makeRealPngBuffer(32, 24), 'paste.png').expect(201)
      ).body.data;
      expect(image.kind).toBe('image');
      const command = {
        commandId: randomUUID(),
        sessionId: id,
        expectedRuntimeId: live.runtimeId,
        action: {
          kind: 'send',
          mode: 'auto',
          expectedTurnId: null,
          antigravityAccess: 'native',
          text: '',
          attachments: [image],
        },
      };
      const sent = nextFrame(ws);
      await post(endpointPath(endpointId) + '/commands', command)
        .set(input, '1')
        .expect(201);
      const outgoing = await sent;
      expect(outgoing.type === 'command' && outgoing.command.action).toEqual(command.action);
      const echo = { ...message(0), role: 'user' as const, text: '', attachments: [image] };
      const ref = { id: randomUUID(), name: 'note.txt', kind: 'reference' as const };
      const answer = { ...message(1), text: '[note](note.txt)', attachments: [ref] };
      await update(ws, stream, 2, live, [echo, answer]);
      await update(ws, stream, 3, live, [echo, answer]);
      const snapshot = await get('/sessions/' + id + '/snapshot')
        .set(input, '1')
        .expect(200);
      expect(snapshot.body.data.messages).toEqual([echo, answer]);
      expect(snapshot.body.data.session.capabilities.media).toEqual(live.capabilities.media);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20000);

    it('RH-64 pins an empty Antigravity creation to one live offer and sends the first file separately', async () => {
      const { token, endpointId } = await register();
      const feature = 'X-Chamber-Antigravity';
      const input = 'X-Chamber-Antigravity-Input';
      const creation = 'X-Chamber-Antigravity-Creation';
      const web = { [feature]: '1', [input]: '1', [creation]: '1' };
      const headers = {
        ...web,
        'X-Chamber-Antigravity-Native-Input': '1',
        'X-Chamber-Discovery': '1',
        'X-Chamber-Offline': '1',
        'X-Chamber-Creation': '1',
      };
      const hello = { type: 'hello' as const, version: 1 as const, workspaces: [] };
      const ag = { ...project, harness: 'antigravity', create: false };
      const scope = { installationId: ag.installationId, workspaceId: ag.workspaceId };
      const binding = 'ae'.repeat(32);
      const offer = { ...scope, project: binding };
      const path = endpointPath(endpointId);
      const command = path + '/commands';
      const create = {
        commandId: randomUUID(),
        action: { kind: 'create', ...scope, access: 'native', antigravityProject: binding },
      };
      const issue = (body: object, user = owner) => post(command, body, user).set(web);
      const current = async () => {
        const rows: RemoteEndpoint[] = (await get('/endpoints').set(web).expect(200)).body.data;
        return rows.find((row) => row.id === endpointId);
      };

      // A newly installed Connector cannot silently enable an excluded client.
      const old = connectWithHeaders(token, headers);
      await once(old, 'open');
      expect(await exchange(old, hello)).toMatchObject({
        antigravityCreation: true,
        discovery: { excludedHarnesses: ['antigravity'] },
      });
      await catalog(old, [ag]);
      await exchange(old, { type: 'ping', antigravityProjects: [offer] });
      expect((await current())?.workspaces).toEqual([]);
      await issue(create).expect(409);
      await save(endpointId, all).set(feature, '1').expect(200);

      const ws = connectWithHeaders(token, headers);
      await once(ws, 'open');
      expect(await exchange(ws, hello)).toMatchObject({
        antigravityCreation: true,
        antigravityInput: true,
        discovery: { ...all, revision: 2 },
      });
      const report = async (project: string) => {
        expect(
          await exchange(ws, { type: 'ping', antigravityProjects: [{ ...scope, project }] }),
        ).toEqual({ type: 'pong' });
      };
      await issue(create).expect(409);
      for (const reason of ['ambiguous', 'unavailable']) {
        await report(reason);
        expect((await current())?.workspaces).toEqual([{ ...ag, antigravityProject: reason }]);
        await issue(create).expect(409);
      }
      await report(binding);
      expect((await current())?.workspaces).toEqual([{ ...ag, antigravityProject: binding }]);
      expect((await current())?.discovery?.catalog).toEqual([ag]);
      expect((await view(endpointId))?.workspaces).toEqual([ag]);
      await issue(create, other).expect(404);
      await post(command, create).set(input, '1').expect(409);
      await post(command, create).set(creation, '1').expect(409);
      const incomplete = { [input]: '1', [creation]: '1' };
      const hidden: RemoteEndpoint[] = (await get('/endpoints').set(incomplete).expect(200)).body
        .data;
      expect(hidden.find((row) => row.id === endpointId)?.workspaces).toEqual([ag]);
      await post(command, create).set(incomplete).expect(409);
      for (const fields of [
        { access: undefined },
        { access: 'manual' },
        { antigravityProject: undefined },
        { antigravityProject: 'b'.repeat(64) },
        { workspaceId: randomUUID() },
      ])
        await issue({ ...create, action: { ...create.action, ...fields } }).expect(409);
      await issue({ ...create, action: { ...create.action, text: 'not a create' } }).expect(400);

      // Change the Sidecar instance between durable acceptance and the second authorization.
      const audit = app.get(AuditService);
      const persist = audit.log.bind(audit);
      const swap = jest.spyOn(audit, 'log').mockImplementationOnce(async (entry) => {
        const written = await persist(entry);
        await report('c'.repeat(64));
        return written;
      });
      try {
        const changed = await issue({ ...create, commandId: randomUUID() }).expect(201);
        expect(changed.body.data.state).toBe('rejected');
      } finally {
        swap.mockRestore();
      }
      await report(binding);
      const delivery = nextFrame(ws);
      await issue(create).expect(201);
      expect(await delivery).toMatchObject({
        type: 'command',
        command: { ...create, target: null },
      });
      expect(
        await ds.query('SELECT creation_target FROM remote_commands WHERE command_id=$1', [
          create.commandId,
        ]),
      ).toEqual([{ creation_target: { kind: 'create', ...scope, access: 'native' } }]);
      await issue({
        ...create,
        action: { ...create.action, antigravityProject: 'c'.repeat(64) },
      }).expect(409);

      const created = { ...scope, nativeId: 'new-root', runtimeId: 'empty-runtime' };
      const result = async () => (await get('/commands/' + create.commandId).expect(200)).body.data;
      const settle = async (fields: object) => {
        ws.send(
          JSON.stringify({
            type: 'receipt',
            receipt: { commandId: create.commandId, state: 'applied', created, ...fields },
          }),
        );
        await report(binding);
      };
      await settle({});
      expect((await result()).state).toBe('pending');
      const stream = randomUUID();
      const live: DeviceSession = {
        ...projectSession(ag),
        ...created,
        phase: 'idle',
        turnId: null,
        capabilities: {
          send: true,
          busySend: 'none',
          stop: false,
          approve: false,
          resume: false,
          media: { files: true, images: false, fetch: false },
        },
      };
      await update(ws, stream, 1, live);
      const { id } = await sessionFor(endpointId);
      await settle({ created: { ...created, nativeId: 'other' } });
      await settle({ created: { ...created, runtimeId: 'stale' } });
      await settle({ state: 'accepted', delivery: 'native' });
      expect(await result()).toEqual({ commandId: create.commandId, state: 'pending' });
      await receipt(ws, create.commandId, 'unknown');
      expect((await current())?.workspaces).toEqual([ag]);
      expect((await issue(create).expect(201)).body.data.state).toBe('unknown');
      await settle({});
      expect(await result()).toEqual({
        commandId: create.commandId,
        state: 'applied',
        sessionId: id,
      });
      const read = async () =>
        (
          await get('/sessions/' + id + '/snapshot')
            .set(web)
            .expect(200)
        ).body.data;
      expect((await read()).messages).toEqual([]);

      const draft: RemoteAttachment = (
        await upload(id, Buffer.from('file secret'), 'first.txt').expect(201)
      ).body.data;
      const send = {
        commandId: randomUUID(),
        sessionId: id,
        expectedRuntimeId: created.runtimeId,
        action: {
          kind: 'send',
          mode: 'auto',
          expectedTurnId: null,
          text: 'first input',
          attachments: [draft],
        },
      };
      await issue(send).expect(409);
      const first = { ...send, action: { ...send.action, antigravityAccess: 'native' } };
      const sent = nextFrame(ws);
      await issue(first).expect(201);
      const firstFrame = await sent;
      expect(firstFrame.type === 'command' && firstFrame.command.action).toEqual(first.action);
      expect(firstFrame).toMatchObject({
        command: { commandId: first.commandId, action: first.action, target: created },
      });
      await issue({ ...send, action: { ...send.action, confirmUnknownAccess: true } }).expect(409);
      ws.send(
        JSON.stringify({
          type: 'receipt',
          receipt: { commandId: first.commandId, state: 'accepted', delivery: 'native' },
        }),
      );
      await report(binding);
      expect((await issue(first).expect(201)).body.data).toMatchObject({
        state: 'accepted',
        delivery: 'native',
      });
      expect((await read()).messages).toEqual([]);
      const echo = {
        ...message(0),
        role: 'user' as const,
        text: first.action.text,
        attachments: [draft],
      };
      await update(ws, stream, 2, live, [echo, message(1)]);
      expect((await read()).messages).toEqual([echo, message(1)]);

      const legacy = connectWithHeaders(token, { ...headers, 'X-Chamber-Creation': '0' });
      await once(legacy, 'open');
      expect(await exchange(legacy, hello)).not.toHaveProperty('antigravityCreation');
      expect((await current())?.workspaces).toEqual([ag]);
      await issue({ ...create, commandId: randomUUID() }).expect(409);
      const closed = once(legacy, 'close');
      legacy.send(JSON.stringify({ type: 'ping', antigravityProjects: [offer] }));
      expect((await closed)[0]).toBe(4400);
      await post(path + '/revoke').expect(201);
    }, 20_000);

    it('pins deferred offline sends to one negotiated runtime and hides new fields on downgrade', async () => {
      const { endpointId, token } = await register();
      const ws = connect(token, false, false, false, true, false, false, true);
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [] })).toEqual({
        type: 'ready',
        version: 1,
        offline: true,
        discovery: all,
      });
      await catalog(ws, [project]);
      const stream = randomUUID();
      const cold: DeviceSession = {
        ...projectSession(project),
        phase: 'unloaded',
        turnId: null,
        capabilities: {
          offline: 'catalog',
          send: false,
          stop: false,
          approve: false,
          busySend: 'none',
          resume: true,
        },
      };
      await update(ws, stream, 1, cold);
      const original = await sessionFor(endpointId);
      expect(original.capabilities).not.toHaveProperty('offline');
      expect(original.capabilities.resume).toBe(false);
      const basePath = endpointPath(endpointId) + '/commands';
      const snapshot = '/sessions/' + original.id + '/snapshot';
      const read = (path: string) => get(path).set('X-Chamber-Offline', '1').expect(200);
      const command = (action: object) => ({
        commandId: randomUUID(),
        sessionId: original.id,
        expectedRuntimeId: cold.runtimeId,
        action,
      });
      const submit = (req: ReturnType<typeof command>) =>
        post(basePath, req).set('X-Chamber-Offline', '1');
      const dispatch = async (req: ReturnType<typeof command>) => {
        const sent = nextFrame(ws);
        await submit(req).expect(201);
        expect(await sent).toMatchObject({
          command: { commandId: req.commandId, action: req.action },
        });
      };
      const resume = { kind: 'open', resume: true };
      expect((await read(snapshot)).body.data.session.capabilities.offline).toBe('catalog');
      await submit(command(resume)).expect(409);
      const browse = command({ kind: 'open' });
      await dispatch(browse);
      const history: DeviceSession = {
        ...cold,
        capabilities: { ...cold.capabilities, offline: 'history', historyPage: randomUUID() },
      };
      await update(ws, stream, 2, history, [message(1)]);
      await receipt(ws, browse.commandId, 'applied');
      expect((await read(snapshot)).body.data).toMatchObject({
        session: { capabilities: history.capabilities },
        messages: [{ text: message(1).text }],
      });
      expect((await get(snapshot).expect(200)).body.data).not.toHaveProperty('historyAnchor');
      const send = command({ kind: 'send', mode: 'auto', text: 'hold', expectedTurnId: null });
      await submit(send).expect(409);
      const attempt = command(resume);
      await dispatch(attempt);
      await submit(command(resume)).expect(409);
      const live = {
        ...projectSession(project),
        runtimeId: 'recovered',
        turnId: null,
        phase: 'idle',
      } as const;
      await update(ws, stream, 3, live);
      ws.send(
        JSON.stringify({
          type: 'receipt',
          receipt: {
            commandId: attempt.commandId,
            state: 'applied',
            resumedRuntimeId: live.runtimeId,
          },
        }),
      );
      expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
      const path = '/commands/' + attempt.commandId;
      expect((await read(path)).body.data).toMatchObject({
        state: 'applied',
        sessionId: original.id,
        resumedRuntimeId: live.runtimeId,
      });
      expect((await get(path).expect(200)).body.data).not.toHaveProperty('resumedRuntimeId');
      expect((await submit(attempt).expect(201)).body.data.resumedRuntimeId).toBe(live.runtimeId);
      await submit(send).expect(409);
      await update(ws, stream, 4, { ...live, runtimeId: 'replacement' });
      expect((await read(path)).body.data).not.toHaveProperty('resumedRuntimeId');
      await update(ws, stream, 5, history);
      const stale = command(resume);
      await dispatch(stale);
      ws.send(
        JSON.stringify({
          type: 'receipt',
          receipt: {
            commandId: stale.commandId,
            state: 'applied',
            resumedRuntimeId: live.runtimeId,
          },
        }),
      );
      expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
      expect((await read('/commands/' + stale.commandId)).body.data).not.toHaveProperty(
        'resumedRuntimeId',
      );
      const legacy = await join(token, all);
      expect((await read(snapshot)).body.data.session.capabilities).not.toHaveProperty('offline');
      const closed = once(legacy, 'close');
      legacy.send(
        JSON.stringify({
          type: 'update',
          streamId: randomUUID(),
          seq: 1,
          update: { session: cold, messages: [] },
        }),
      );
      expect((await closed)[0]).toBe(4400);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    });

    it('limits Claude creation, history recovery, native delivery and one-time approval to the current lease', async () => {
      const claude = { ...kimi, harness: 'claude-code' };
      const { endpointId, token } = await register();
      const ws = connect(token, false, false, true, true, false, true);
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [] })).toEqual({
        type: 'ready',
        version: 1,
        claude: true,
        discovery: all,
      });
      await catalog(ws, [claude]);
      expect((await view(endpointId))?.workspaces).toEqual([
        { ...claude, createAccessModes: ['manual', 'plan', 'acceptEdits'] },
      ]);
      const path = endpointPath(endpointId) + '/commands';
      const { installationId, workspaceId } = claude;
      for (const access of [undefined, 'yolo', 'auto'])
        await post(path, {
          commandId: randomUUID(),
          action: { kind: 'create', installationId, workspaceId, access },
        }).expect(409);
      const stream = randomUUID();
      const history: DeviceSession = {
        ...projectSession(claude),
        turnId: null,
        phase: 'unloaded',
        capabilities: {
          claude: 'history',
          resume: true,
          approve: false,
          send: false,
          busySend: 'none',
          stop: false,
          historyPage: randomUUID(),
        },
      };
      const limited = { ...history.capabilities, historyPage: undefined, resume: false };
      await update(ws, stream, 1, { ...history, capabilities: { ...limited, claude: 'catalog' } });
      const { id: sessionId, runtimeId: expectedRuntimeId } = await sessionFor(endpointId);
      const request = (action: object) => ({
        commandId: randomUUID(),
        expectedRuntimeId,
        sessionId,
        action,
      });
      const dispatch = async (action: object) => {
        const command = request(action);
        const frame = nextFrame(ws);
        await post(path, command).expect(201);
        expect(await frame).toMatchObject({ command: { commandId: command.commandId, action } });
        return command.commandId;
      };
      const resume = { kind: 'open', resume: true };
      const page = { kind: 'open', historyPage: history.capabilities.historyPage };
      await post(path, request(resume)).expect(409);
      await receipt(ws, await dispatch({ kind: 'open' }), 'applied');
      await update(ws, stream, 2, history, [message(1)]);
      await post(path, request({ ...page, resume: true })).expect(400);
      await receipt(ws, await dispatch(page), 'applied');
      const first = await dispatch(resume);
      await post(path, request(resume)).expect(409);
      await receipt(ws, first, 'applied');
      const live: DeviceSession = {
        ...projectSession(claude),
        capabilities: {
          ...limited,
          claude: 'live',
          send: true,
          busySend: 'native',
          access: { claudeMode: 'default', sandbox: 'unknown', approval: 'unknown' },
        },
      };
      await update(ws, stream, 3, live);
      await post(path, request(resume)).expect(409);
      const send = { kind: 'send', text: 'hello', expectedTurnId: 't1', mode: 'auto' };
      await post(path, request({ ...send, mode: 'steer' })).expect(409);
      await receipt(ws, await dispatch(send), 'accepted');
      await update(ws, stream, 4, {
        ...live,
        phase: 'approval',
        capabilities: { ...live.capabilities, approve: true },
        approvals: [
          {
            requestId: 'tool',
            turnId: 't1',
            title: 'Read',
            detail: 'review',
            decisions: ['accept', 'decline'],
          },
        ],
      });
      const approval = {
        kind: 'approve',
        expectedTurnId: 't1',
        requestId: 'tool',
        decision: 'accept',
      };
      await post(path, request({ ...approval, decision: 'cancel' })).expect(409);
      const decision = await dispatch(approval);
      await post(path, request(approval)).expect(409);
      await receipt(ws, decision, 'applied');
      const closed = once(ws, 'close');
      ws.close();
      await closed;
      const replacement = connect(token, false, false, true, true, false, true);
      await once(replacement, 'open');
      await exchange(replacement, { type: 'hello', version: 1, workspaces: [] });
      const stale = {
        phase: 'unknown',
        turnId: null,
        approvals: [],
        incomplete: true,
        capabilities: { claude: 'waiting', send: false, approve: false, resume: false },
      };
      expect(await sessionFor(endpointId)).toMatchObject(stale);
      expect((await get('/sessions/' + sessionId + '/snapshot')).body.data.session).toMatchObject(
        stale,
      );
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20_000);

    it('authorizes an empty device, enforces the initial exclusion and serializes settings by owner and revision', async () => {
      await device('start', { ...proposed, workspaces: [] }).expect(400);
      await device('start', { ...automatic, workspaces: [codex] }).expect(400);
      const { endpointId, token } = await register({
        ...automatic,
        discovery: { excludedHarnesses: ['kimi-desktop'] },
      });
      const initial = { ...all, excludedHarnesses: ['kimi-desktop'] };
      const ws = await join(token, initial);
      expect(await view(endpointId)).toMatchObject({
        online: true,
        workspaces: [],
        discovery: { ...initial, hasSelection: false, catalog: [] },
      });
      expect(await view(endpointId, other)).toBeUndefined();
      expect(await sessions(endpointId)).toEqual([]);
      await save(endpointId, all, other).expect(404);
      await http()
        .put(base + endpointPath(endpointId) + '/discovery')
        .set('x-api-key', agentKey)
        .send(all)
        .expect(403);
      await save(endpointId, selected).expect(400);
      await save(endpointId, { ...all, excludedProjects: [project.projectId] }).expect(400);
      await save(endpointId, { ...initial, revision: 0 }).expect(400);
      await catalog(ws, [project, kimi]);
      await catalog(ws, [project]);
      expect((await view(endpointId))?.workspaces).toEqual([project]);
      expect((await view(endpointId))?.discovery?.catalog).toHaveLength(2);
      const stream = randomUUID();
      await update(ws, stream, 1, projectSession(kimi), [message(1)]);
      expect(await sessions(endpointId)).toEqual([]);
      const closed = once(ws, 'close');
      const restrict = { ...initial, excludedProjects: [project.projectId] };
      const events = await fetch(url + base + '/events', {
        headers: { Authorization: bearer(owner) },
        signal: abort.signal,
      });
      expect(events.status).toBe(200);
      const changes = await Promise.all([save(endpointId, restrict), save(endpointId, restrict)]);
      expect(changes.map((change) => change.status).sort()).toEqual([200, 409]);
      expect(changes.find((change) => change.status === 200)?.body.data).toEqual({ revision: 2 });
      expect((await closed)[0]).toBe(4409);
      await save(endpointId, all).expect(409);
      expect(await view(endpointId)).toMatchObject({
        workspaces: [],
        discovery: { ...restrict, revision: 2 },
      });
      await post(endpointPath(endpointId) + '/revoke').expect(201);
      const hints = (await events.text())
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      expect(hints).toContainEqual({ type: 'refresh', endpointId, scopeChanged: true });
      await save(endpointId, { ...all, revision: 2 }).expect(404);
      expect((await once(connect(token), 'close'))[0]).toBe(4401);
    }, 20_000);

    it('keeps a workspace denial when discovery learns the project and switches back', async () => {
      const { endpointId, token } = await register({ ...proposed, workspaces: [codex] });
      await join(token, selected, [codex]);
      const path = endpointPath(endpointId) + '/collaboration';
      const policy = (await get(path).expect(200)).body.data;
      const access = {
        directory: false,
        activity: false,
        messageLimit: 0,
        wake: false,
        steer: false,
      };
      const projects = [{ projectKey: 'workspace:' + codex.workspaceId, access }];
      const old = (await post(path, { ...policy, projects }).expect(201)).body.data;
      await save(endpointId, all).expect(200);
      const ws = await join(token, { ...all, revision: 2 }, [codex]);
      await catalog(ws, [project]);
      await post(path, old).expect(409);
      expect((await get(path)).body.data.projects).toEqual([
        { projectKey: 'project:' + project.projectId, access },
      ]);
      await save(endpointId, { ...selected, revision: 2 }).expect(200);
      await join(token, { ...selected, revision: 3 }, [codex]);
      expect((await view(endpointId))?.workspaces).toMatchObject([
        { projectId: project.projectId },
      ]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20_000);

    it('upgrades the same credential without widening the fixed approval and preserves the original sessions on switching back', async () => {
      const workspaces = [codex];
      const { endpointId, token } = await register({ ...proposed, workspaces });
      const legacy = connect(token);
      await once(legacy, 'open');
      expect(await exchange(legacy, { type: 'hello', version: 1, workspaces })).toEqual({
        type: 'ready',
        version: 1,
      });
      const stream = randomUUID();
      await update(legacy, stream, 1, projectSession(codex), [message(1)]);
      const first = await sessionFor(endpointId);
      const upgraded = await join(token, selected, workspaces);
      expect(await view(endpointId)).toMatchObject({
        workspaces,
        discovery: { ...selected, hasSelection: true },
      });
      await conflict(upgraded, { type: 'catalog', workspaces: [another] });
      await save(endpointId, all).expect(200);
      const downgrade = connect(token);
      await once(downgrade, 'open');
      await conflict(downgrade, { type: 'hello', version: 1, workspaces });
      const open = await join(token, { ...all, revision: 2 }, workspaces);
      await catalog(open, [project]);
      await catalog(open, [another]);
      await update(open, stream, 2, projectSession(project));
      await update(open, stream, 3, { ...projectSession(another), nativeId: 'second' });
      expect(await sessions(endpointId)).toHaveLength(2);
      await conflict(open, {
        type: 'catalog',
        workspaces: [{ ...project, projectId: randomUUID() }],
      });
      expect((await view(endpointId))?.workspaces).toEqual(
        expect.arrayContaining([project, another]),
      );
      await save(endpointId, { ...selected, revision: 2 }).expect(200);
      await join(token, { ...selected, revision: 3 }, workspaces);
      expect(await sessions(endpointId)).toMatchObject([{ id: first.id }]);
      expect((await get('/sessions/' + first.id + '/snapshot')).body.data.messages).toEqual([
        message(1),
      ]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20_000);

    it('pins a legacy pairing on its first negotiated hello and rejects later scope substitution', async () => {
      const { token, endpointId } = await existingDevice();
      await save(endpointId, all).expect(409);
      const ws = await join(token, selected, [codex]);
      const invalid = connect(token, false, false, false, true);
      await once(invalid, 'open');
      const closed = once(invalid, 'close');
      invalid.send(
        JSON.stringify({ type: 'hello', version: 1, workspaces: [{ ...codex, create: false }] }),
      );
      expect((await closed)[0]).toBe(4401);
      expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
      expect((await view(endpointId))?.workspaces).toEqual([codex]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20_000);

    it('filters a shared project across clients and restores history without resurrecting Agent grants', async () => {
      const { endpointId, token } = await register();
      const ws = await join(token, all);
      await catalog(ws, [project, kimi, another]);
      const stream = randomUUID();
      await update(ws, stream, 1, projectSession(project), [message(1)]);
      const first = await sessionFor(endpointId);
      const binding = '/sessions/' + first.id + '/binding';
      const snapshot = '/sessions/' + first.id + '/snapshot';
      const target = await ownedAgent();
      const visible = async () =>
        (
          await http()
            .get(API_PREFIX + '/agent-presence/' + target + '/sessions')
            .set('x-api-key', agentKey)
            .expect(200)
        ).body.data.items;
      expect(await visible()).toEqual([]);
      await post(binding, {
        version: null,
        primary: true,
        agentId: target,
        readerIds: [agent],
      }).expect(201);
      expect(await visible()).toMatchObject([{ sessionId: first.id }]);
      await update(ws, stream, 2, projectSession(kimi));
      await update(ws, stream, 3, { ...projectSession(another), nativeId: 'retained' });
      expect(await sessions(endpointId)).toHaveLength(3);
      const restrict = { ...all, excludedProjects: [project.projectId] };
      await save(endpointId, restrict).expect(200);
      expect((await view(endpointId))?.workspaces).toEqual([another]);
      expect(await sessions(endpointId)).toMatchObject([{ workspaceId: another.workspaceId }]);
      await get(snapshot).expect(404);
      await get(binding).expect(404);
      expect(await visible()).toEqual([]);
      const restricted = await join(token, { ...restrict, revision: 2 });
      await catalog(restricted, [project, kimi]);
      await update(restricted, stream, 4, projectSession(project), [message(2)]);
      expect((await view(endpointId))?.workspaces).toEqual([another]);
      await save(endpointId, { ...all, revision: 2 }).expect(200);
      const restored = await join(token, { ...all, revision: 3 });
      expect(await sessions(endpointId)).toHaveLength(3);
      expect((await get(snapshot).expect(200)).body.data.messages).toEqual([message(1)]);
      await update(restored, stream, 5, projectSession(project), [message(1), message(2)]);
      expect((await get(snapshot).expect(200)).body.data.messages).toEqual([
        message(1),
        message(2),
      ]);
      expect((await get(binding).expect(200)).body.data).toMatchObject({
        version: null,
        agentId: null,
        readerIds: [],
      });
      expect(await visible()).toEqual([]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20_000);

    it('withdraws pending sends and sessionless creates without hiding unaffected commands or accepting out-of-scope receipts', async () => {
      const { endpointId, token } = await register();
      const path = endpointPath(endpointId) + '/commands';
      const ws = await join(token, all);
      await catalog(ws, [project, another]);
      await update(ws, randomUUID(), 1, projectSession(project));
      const first = await sessionFor(endpointId);
      const send = {
        commandId: randomUUID(),
        sessionId: first.id,
        expectedRuntimeId: session.runtimeId,
        action: { kind: 'send', mode: 'steer', expectedTurnId: session.turnId, text: 'hello' },
      };
      const create = ({ installationId, workspaceId }: RemoteWorkspace) => ({
        commandId: randomUUID(),
        action: { kind: 'create', installationId, workspaceId },
      });
      const pending = create(project);
      const unaffected = create(another);
      for (const command of [send, pending, unaffected]) {
        const delivery = nextFrame(ws);
        await post(path, command).expect(201);
        expect(await delivery).toMatchObject({ command: { commandId: command.commandId } });
      }
      const restrict = { ...all, excludedProjects: [project.projectId] };
      await save(endpointId, restrict).expect(200);
      const current = await join(token, { ...restrict, revision: 2 });
      await post(path, create(project)).expect(409);
      await post(path, { ...send, commandId: randomUUID() }).expect(404);
      for (const command of [send, pending]) {
        await get('/commands/' + command.commandId).expect(404);
        await post(path, command).expect(404);
        await receipt(current, command.commandId, 'rejected');
      }
      await post(path, { ...pending, action: unaffected.action }).expect(404);
      expect(
        await ds.query(
          'SELECT kind,state,session_id FROM remote_commands WHERE command_id=ANY($1::uuid[]) ORDER BY kind',
          [[send.commandId, pending.commandId]],
        ),
      ).toEqual([
        { kind: 'create', state: 'unknown', session_id: null },
        { kind: 'send', state: 'unknown', session_id: first.id },
      ]);
      const result = '/commands/' + unaffected.commandId;
      expect((await get(result).expect(200)).body.data.state).toBe('pending');
      await receipt(current, unaffected.commandId, 'rejected');
      expect((await get(result).expect(200)).body.data.state).toBe('rejected');
      await save(endpointId, { ...all, revision: 2 }).expect(200);
      const restored = await join(token, { ...all, revision: 3 });
      expect((await post(path, pending).expect(201)).body.data.state).toBe('unknown');
      expect(await exchange(restored, { type: 'ping' })).toEqual({ type: 'pong' });
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20_000);

    it('keeps skip and update ACKs idempotent across reconnect without backfilling skipped private content', async () => {
      const { endpointId, token } = await register();
      const ws = await join(token, all);
      await catalog(ws, [project]);
      const streamId = randomUUID();
      const skip = async (socket: WebSocket, seq: number) => {
        expect(await exchange(socket, { type: 'skip', seq, streamId })).toEqual({
          type: 'ack',
          seq,
          streamId,
        });
      };
      await update(ws, streamId, 1, projectSession(project), [message(1)]);
      await skip(ws, 1);
      await skip(ws, 2);
      const replacement = await join(token, all);
      await skip(replacement, 2);
      await update(replacement, streamId, 2, projectSession(project), [message(2)]);
      await update(replacement, streamId, 3, projectSession(project), [message(3)]);
      await conflict(replacement, { type: 'skip', seq: 5, streamId });
      const { id } = await sessionFor(endpointId);
      expect((await get('/sessions/' + id + '/snapshot')).body.data.messages).toEqual([
        message(1),
        message(3),
      ]);
      expect(
        await ds.query(
          'SELECT count(*)::int AS n FROM remote_session_events WHERE endpoint_id=$1',
          [endpointId],
        ),
      ).toEqual([{ n: 3 }]);
      await post(endpointPath(endpointId) + '/revoke').expect(201);
    }, 20_000);
  });

  it('retains both approved installations under one lease without granting another native host', async () => {
    const codex = { ...authScope, harness: 'codex' };
    const kimi = {
      ...authScope,
      harness: 'kimi-desktop',
      create: false,
      installationId: randomUUID(),
      workspaceId: randomUUID(),
    };
    const workspaces = [codex, kimi];
    const { linkId, deviceCode } = await startAuthorization({ ...proposed, workspaces });
    const view = await preview({ linkId });
    expect(view.workspaces).toEqual(workspaces);
    await post(authPath + 'decide', {
      requestId: view.requestId,
      decision: 'approve',
      linkId,
    }).expect(201);
    const approval = await poll(deviceCode);
    if (approval.status !== 'approved') throw new Error('Missing approval');
    const token = newToken();
    const { endpointId } = authorizationClaimResultSchema.parse(
      (await device('claim', { approvalId: approval.approvalId, deviceCode, token }).expect(201))
        .body.data,
    );
    const wrong = connect(token);
    await once(wrong, 'open');
    const rejected = once(wrong, 'close');
    wrong.send(
      JSON.stringify({
        type: 'hello',
        version: 1,
        workspaces: [codex, { ...kimi, harness: 'kimi-web' }],
      }),
    );
    expect((await rejected)[0]).toBe(4401);
    expect(
      await ds.query('SELECT workspaces,lease_id FROM remote_endpoints WHERE id=$1', [endpointId]),
    ).toEqual([{ workspaces, lease_id: null }]);
    const both = connect(token);
    await once(both, 'open');
    expect(await exchange(both, { type: 'hello', version: 1, workspaces })).toEqual({
      type: 'ready',
      version: 1,
    });
    await post('/endpoints/' + endpointId + '/revoke').expect(201);
  }, 20_000);

  it('negotiates creation policies per live lease without changing the approved workspace snapshot', async () => {
    const codex = { ...authScope, harness: 'codex' };
    const kimi = {
      ...authScope,
      harness: 'kimi-desktop',
      installationId: randomUUID(),
      workspaceId: randomUUID(),
    };
    const blocked = { ...kimi, workspaceId: randomUUID(), create: false };
    const workspaces = [codex, kimi, blocked];
    const { claim } = await approvedRequest(owner, { ...proposed, workspaces });
    const { endpointId } = authorizationClaimResultSchema.parse(
      (await device('claim', claim).expect(201)).body.data,
    );
    const capabilities = async () => {
      const endpoints: RemoteEndpoint[] = (await get('/endpoints').expect(200)).body.data;
      return endpoints.find((row) => row.id === endpointId)?.workspaces;
    };
    const join = async (creation: boolean) => {
      const ws = connect(claim.token, false, false, creation);
      await once(ws, 'open');
      expect(await exchange(ws, { type: 'hello', version: 1, workspaces })).toEqual({
        type: 'ready',
        version: 1,
      });
      return ws;
    };
    const create = ({ installationId, workspaceId }: typeof codex, access?: string) => ({
      commandId: randomUUID(),
      action: { kind: 'create', installationId, workspaceId, access },
    });
    const path = '/endpoints/' + endpointId + '/commands';
    const ws = await join(true);
    expect(await capabilities()).toEqual([
      { ...codex, createAccessModes: ['readOnly', 'workspaceWrite', 'dangerFullAccess'] },
      { ...kimi, createAccessModes: ['manual', 'auto', 'yolo'] },
      blocked,
    ]);
    expect(
      await ds.query('SELECT workspaces, approved_workspaces FROM remote_endpoints WHERE id=$1', [
        endpointId,
      ]),
    ).toEqual([{ workspaces, approved_workspaces: workspaces }]);
    await post(path, create(codex, 'invalid')).expect(400);
    await post(path, create(codex, 'yolo')).expect(409);
    await post(path, create(kimi, 'workspaceWrite')).expect(409);
    await post(path, create(kimi)).expect(409);
    await post(path, create(blocked, 'native')).expect(409);
    for (const request of [
      create(codex, 'native'),
      create(codex, 'workspaceWrite'),
      create(kimi, 'native'),
      create(kimi, 'manual'),
    ]) {
      const delivery = nextFrame(ws);
      await post(path, request).expect(201);
      expect(await delivery).toMatchObject({
        type: 'command',
        command: { ...request, target: null },
      });
      await post(path, { ...request, action: { ...request.action, access: 'auto' } }).expect(409);
      await receipt(ws, request.commandId, 'rejected');
    }
    const legacy = await join(false);
    expect(await capabilities()).toEqual(workspaces);
    await post(path, create(codex, 'native')).expect(409);
    await post(path, create(codex, 'dangerFullAccess')).expect(409);
    await post(path, create(kimi, 'manual')).expect(409);
    const delivery = nextFrame(legacy);
    await post(path, create(codex)).expect(201);
    expect(await delivery).toMatchObject({ type: 'command', command: { target: null } });
    await post('/endpoints/' + endpointId + '/revoke').expect(201);
  }, 20_000);

  it('pins the approved scope independently of request cleanup and renews only a valid hello or current ping', async () => {
    const { requestId, claim } = await approvedRequest();
    const { token } = claim;
    const { endpointId } = authorizationClaimResultSchema.parse(
      (await device('claim', claim).expect(201)).body.data,
    );
    await setRemaining(endpointId, 0);
    await post(authPath + 'status', { requestId }).expect(404);
    await setRemaining(endpointId, 30);
    expect(await authorizationStatus(requestId)).toEqual({ status: 'claimed', endpointId });
    await ds.query('UPDATE remote_authorizations SET expires_at=now() WHERE id=$1', [requestId]);
    await post(authPath + 'status', { requestId }).expect(404);
    await device('claim', claim).expect(401);
    await app.get(RemoteAuthorizationsService).sweep();
    const soon = await setRemaining(endpointId, 30);
    const wrong = connect(token);
    await once(wrong, 'open');
    const rejected = once(wrong, 'close');
    wrong.send(
      JSON.stringify({ type: 'hello', version: 1, workspaces: [{ ...authScope, create: false }] }),
    );
    expect((await rejected)[0]).toBe(4401);
    expect(await expiry(endpointId)).toEqual(soon);
    expect(
      await ds.query('SELECT workspaces,lease_id FROM remote_endpoints WHERE id=$1', [endpointId]),
    ).toEqual([{ workspaces: [authScope], lease_id: null }]);
    // Database constraint also guards an application rollback to a pre-authorization client.
    await expect(
      ds.query("UPDATE remote_endpoints SET workspaces='[]'::jsonb WHERE id=$1", [endpointId]),
    ).rejects.toThrow('chk_remote_endpoint_approval');
    const connected = connect(token);
    await once(connected, 'open');
    await expect(
      exchange(connected, { type: 'hello', version: 1, workspaces: [authScope] }),
    ).resolves.toEqual({ type: 'ready', version: 1 });
    const day = 86_400_000;
    const renewed = await expiry(endpointId);
    expect(renewed.getTime() - Date.now()).toBeGreaterThan(89 * day);
    expect(renewed.getTime() - Date.now()).toBeLessThan(91 * day);
    // Outside the renewal window pings update only last_seen_at.
    const later = await setRemaining(endpointId, 31);
    expect(await exchange(connected, { type: 'ping' })).toEqual({ type: 'pong' });
    expect(await expiry(endpointId)).toEqual(later);
    const due = await setRemaining(endpointId, 1);
    const [current] = await ds.query('SELECT lease_id FROM remote_endpoints WHERE id=$1', [
      endpointId,
    ]);
    const lease = { ownerId: owner, endpointId, leaseId: current.lease_id };
    const renew = (leaseId: string, pingToken?: string) =>
      app.get(RemoteStore).transaction((tx) => tx.renew({ ...lease, leaseId }, pingToken));
    await expect(renew(randomUUID(), token)).rejects.toThrow('Stale remote lease');
    await expect(renew(lease.leaseId, newToken())).rejects.toThrow('Invalid device credential');
    await renew(lease.leaseId);
    expect(await expiry(endpointId)).toEqual(due);
    expect(await exchange(connected, { type: 'ping' })).toEqual({ type: 'pong' });
    expect((await expiry(endpointId)).getTime() - Date.now()).toBeGreaterThan(89 * day);
    const expired = await setRemaining(endpointId, 0);
    const closed = once(connected, 'close');
    connected.send(JSON.stringify({ type: 'ping' }));
    expect((await closed)[0]).toBe(4409);
    expect(await expiry(endpointId)).toEqual(expired);
    expect((await once(connect(token), 'close'))[0]).toBe(4401);
  }, 20_000);

  it('keeps legacy pairing scopes mutable, rolls live credentials, and refuses late or revoked heartbeats', async () => {
    const { token, endpointId } = await existingDevice();
    await setRemaining(endpointId, 1);
    const first = await online(token);
    expect((await expiry(endpointId)).getTime() - Date.now()).toBeGreaterThan(89 * 86_400_000);
    const replaced = once(first, 'close');
    const next = connect(token);
    await once(next, 'open');
    expect(await exchange(next, { type: 'hello', version: 1, workspaces: [authScope] })).toEqual({
      type: 'ready',
      version: 1,
    });
    expect((await replaced)[0]).toBe(4409);
    await setRemaining(endpointId, 1);
    expect(await exchange(next, { type: 'ping' })).toEqual({ type: 'pong' });
    expect((await expiry(endpointId)).getTime() - Date.now()).toBeGreaterThan(89 * 86_400_000);
    const soon = await setRemaining(endpointId, 1);
    await ds.query(
      "UPDATE remote_endpoints SET last_seen_at=now()-interval '61 seconds' WHERE id=$1",
      [endpointId],
    );
    const stale = once(next, 'close');
    next.send(JSON.stringify({ type: 'ping' }));
    expect((await stale)[0]).toBe(4409);
    expect(await expiry(endpointId)).toEqual(soon);
    await post('/endpoints/' + endpointId + '/revoke').expect(201);
    expect((await once(connect(token), 'close'))[0]).toBe(4401);
    expect(await expiry(endpointId)).toEqual(soon);
  }, 20_000);

  it('changes only future device defaults and protects unclaimed decisions on downgrade', async () => {
    const runner = ds.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      const schema = 'rh_' + randomUUID().replace(/-/g, '');
      await runner.query(`CREATE SCHEMA ${schema}`);
      await runner.query(`SET LOCAL search_path TO ${schema}, public`);
      await runner.query(`
        CREATE TABLE remote_endpoints (
          id serial PRIMARY KEY, collaboration jsonb NOT NULL,
          collaboration_version uuid NOT NULL DEFAULT uuid_generate_v4()
        );
        CREATE TABLE remote_authorizations (status text, expires_at timestamptz);
        INSERT INTO remote_authorizations VALUES ('pending', now()+interval '5 minutes');
      `);
      const old = {
        paused: true,
        defaults: { ...recommended.defaults, wake: false, messageLimit: 20 },
        projects: [{ projectKey: 'workspace:kept', access: recommended.defaults }],
      };
      const before = await runner.query(
        'INSERT INTO remote_endpoints(collaboration) VALUES ($1) RETURNING *',
        [old],
      );
      const migration = new AddRemoteCollaborationDefaults1794600000000();
      await migration.up(runner);
      expect(await runner.query('SELECT * FROM remote_endpoints')).toEqual(before);
      const insert = 'INSERT INTO remote_endpoints DEFAULT VALUES RETURNING collaboration';
      expect(await runner.query(insert)).toEqual([{ collaboration: recommended }]);
      expect(await runner.query('SELECT enable_collaboration FROM remote_authorizations')).toEqual([
        { enable_collaboration: null },
      ]);
      await runner.query('SAVEPOINT pending');
      await expect(
        runner.query('UPDATE remote_authorizations SET enable_collaboration=true'),
      ).rejects.toThrow('chk_remote_collaboration_choice');
      await runner.query('ROLLBACK TO SAVEPOINT pending');
      await runner.query(
        "UPDATE remote_authorizations SET enable_collaboration=false, status='approved'",
      );
      await runner.query('SAVEPOINT outstanding');
      await expect(migration.down(runner)).rejects.toThrow('Wait for outstanding device approvals');
      await runner.query('ROLLBACK TO SAVEPOINT outstanding');
      await runner.query('UPDATE remote_authorizations SET expires_at=now()');
      await migration.down(runner);
      expect(await runner.query(insert)).toEqual([
        {
          collaboration: {
            paused: false,
            defaults: {
              directory: true,
              activity: false,
              messageLimit: 0,
              wake: false,
              steer: false,
            },
            projects: [],
          },
        },
      ]);
      expect(await runner.query('SELECT * FROM remote_endpoints WHERE id=1')).toEqual(before);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('migrates existing device rows, supports legacy inserts, and refuses destructive scope rollback', async () => {
    const runner = ds.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      // Transaction-local search path leaves the real deployment tables untouched.
      const schema = 'rh_' + randomUUID().replace(/-/g, '');
      await runner.query(`CREATE SCHEMA ${schema}`);
      await runner.query(`SET LOCAL search_path TO ${schema}, public`);
      await runner.query(`
        CREATE TABLE users(id uuid PRIMARY KEY);
        CREATE TABLE remote_endpoints(
          owner_user_id uuid NOT NULL, id uuid PRIMARY KEY, workspaces jsonb NOT NULL DEFAULT '[]',
          UNIQUE(owner_user_id,id)
        );
        INSERT INTO remote_endpoints(owner_user_id,id) VALUES (uuid_generate_v4(),uuid_generate_v4());
      `);
      const migration = new AddRemoteAuthorizations1793600000000();
      await migration.up(runner);
      const updater = new AddConnectorUpdateReport1794300000000();
      await updater.up(runner);
      expect(await runner.query('SELECT connector_update FROM remote_endpoints')).toEqual([
        { connector_update: null },
      ]);
      await updater.down(runner);
      await runner.query(
        'INSERT INTO remote_endpoints(owner_user_id,id) VALUES (uuid_generate_v4(),uuid_generate_v4())',
      );
      expect(await runner.query('SELECT approved_workspaces FROM remote_endpoints')).toEqual([
        { approved_workspaces: null },
        { approved_workspaces: null },
      ]);
      await migration.down(runner);
      await migration.up(runner);
      await runner.query('UPDATE remote_endpoints SET approved_workspaces=workspaces');
      const discovery = new AddRemoteDiscovery1793900000000();
      await discovery.up(runner);
      expect(await runner.query('SELECT discovery FROM remote_endpoints')).toEqual([
        { discovery: null },
        { discovery: null },
      ]);
      await discovery.down(runner);
      await discovery.up(runner);
      // Exercise upgrade and rollback against pre-identity data. Every affected
      // relation must shadow the real table before running this migration.
      await runner.query(`
        ALTER TABLE remote_endpoints ADD COLUMN revoked_at timestamptz;
        CREATE TABLE remote_commands (id integer PRIMARY KEY);
        CREATE TABLE remote_sessions (id integer PRIMARY KEY);
        INSERT INTO remote_commands VALUES (1);
        INSERT INTO remote_sessions VALUES (1);
      `);
      const identity = new AddRemoteDeviceIdentity1794100000000();
      await identity.up(runner);
      const intent = new AddRemoteCreationIntent1794200000000();
      await runner.query(`INSERT INTO remote_authorizations(link_hash,user_code,device_code_hash,name,workspaces,expires_at)
        VALUES ('link','ABC234','device','Laptop','[]',now()+interval '5 minutes')`);
      await intent.up(runner);
      expect(await runner.query('SELECT create_another FROM remote_authorizations')).toEqual([
        { create_another: false },
      ]);
      await runner.query('SAVEPOINT bad_intent');
      await expect(
        runner.query('UPDATE remote_authorizations SET create_another=true'),
      ).rejects.toThrow('chk_remote_create_another');
      await runner.query('ROLLBACK TO SAVEPOINT bad_intent');
      await runner.query('INSERT INTO users (id) VALUES (uuid_generate_v4())');
      await runner.query(`UPDATE remote_authorizations SET owner_user_id=(SELECT id FROM users LIMIT 1),
        approval_id=uuid_generate_v4(),status='approved',identity_key=repeat('x',43),create_another=true`);
      await runner.query('SAVEPOINT active_intent');
      await expect(intent.down(runner)).rejects.toThrow('Wait for outstanding device approvals');
      await runner.query('ROLLBACK TO SAVEPOINT active_intent');
      await runner.query('UPDATE remote_authorizations SET expires_at=now()');
      await intent.down(runner);
      await runner.query('DELETE FROM remote_authorizations');
      expect(await runner.query('SELECT identity_key FROM remote_endpoints')).toEqual([
        { identity_key: null },
        { identity_key: null },
      ]);
      expect(await runner.query('SELECT retired,archived_workspace FROM remote_sessions')).toEqual([
        { retired: false, archived_workspace: null },
      ]);
      expect(await runner.query('SELECT retired FROM remote_commands')).toEqual([
        { retired: false },
      ]);
      await identity.down(runner);
      await identity.up(runner);
      await runner.query('SAVEPOINT identity_rollback');
      await runner.query('UPDATE remote_endpoints SET identity_key=$1', [newSecret()]);
      await expect(identity.down(runner)).rejects.toThrow('Keep the device identity ledger');
      await runner.query('ROLLBACK TO SAVEPOINT identity_rollback');
      await identity.down(runner);
      await runner.query("UPDATE remote_endpoints SET discovery='{}'");
      await runner.query('SAVEPOINT discovery_rollback');
      await expect(discovery.down(runner)).rejects.toThrow('Remote discovery policies exist');
      await runner.query('ROLLBACK TO SAVEPOINT discovery_rollback');
      await expect(migration.down(runner)).rejects.toThrow('Remote authorizations exist');
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  }, 20_000);

  it('binds an older native page to one live snapshot and reads back only earlier rows', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const stream = randomUUID();
    const historyPage = randomUUID();
    const paged = { ...session, capabilities: { ...session.capabilities, historyPage } };
    await update(ws, stream, 1, paged, [message(1)]);
    const { id } = await sessionFor(endpointId);
    const path = '/sessions/' + id + '/snapshot';
    const page: RemoteSnapshot = (await get(path).expect(200)).body.data;
    expect(page.nextCursor).toBeNull();
    expect(page.historyAnchor).toBeDefined();
    const url = '/endpoints/' + endpointId + '/commands';
    const request = (cursor: string) => ({
      commandId: randomUUID(),
      sessionId: id,
      expectedRuntimeId: runtimeId,
      action: { kind: 'open', historyPage: cursor },
    });
    await post(url, request('bad')).expect(400);
    await post(url, request(randomUUID())).expect(409);
    const command = request(historyPage);
    const delivered = nextFrame(ws);
    await post(url, command).expect(201);
    expect(await delivered).toMatchObject({
      command: { commandId: command.commandId, target, action: command.action },
    });
    // 原生更早的并行工具可晚于锚点启动。翻页依原生顺序，界面仍显示真实时间。
    const earlier = {
      ...message(0),
      at: new Date(Date.parse(message(1).at) + 1000).toISOString(),
    };
    const ordered = {
      ...earlier,
      historyOrderAt: new Date(Date.parse(message(1).at) - 1).toISOString(),
    };
    await update(ws, stream, 2, session, [ordered]);
    await receipt(ws, command.commandId, 'applied');
    await post(url, request(historyPage)).expect(409);
    const back = (await get(path + '?cursor=' + page.historyAnchor).expect(200)).body.data;
    expect(back.messages).toEqual([earlier]);
    expect(back.historyAnchor).toBeUndefined();
    expect(back.session.capabilities.historyPage).toBeUndefined();
  });

  it('fences old sockets, refuses gaps, merges history, paginates, and keeps a cleared session deleted', async () => {
    const { endpointId, token } = await pair();
    const stream = randomUUID();
    const first = await online(token);
    const replaced = once(first, 'close');
    const ws = await online(token);
    expect((await replaced)[0]).toBe(4409);
    const messages = Array.from({ length: 55 }, (_, i) => message(i));
    await update(ws, stream, 1, session, messages);
    await update(ws, stream, 1, session, messages);
    const { id } = await sessionFor(endpointId);
    const path = '/sessions/' + id + '/snapshot';
    await get(path, other).expect(404);
    await get(path + '?cursor=bogus').expect(400);
    await get(path + '?cursor=' + randomUUID()).expect(400);
    const close = once(ws, 'close');
    ws.send(
      JSON.stringify({
        type: 'update',
        streamId: stream,
        seq: 3,
        update: { session, messages: [] },
      }),
    );
    expect((await close)[0]).toBe(4409);
    const [cursor] = await ds.query('SELECT ack_through FROM remote_endpoints WHERE id=$1', [
      endpointId,
    ]);
    expect(Number(cursor.ack_through)).toBe(1);
    const next = await online(token);
    const edited = { ...message(54), text: 'merged' };
    await update(next, stream, 2, session, [edited]);
    const page: RemoteSnapshot = (await get(path).expect(200)).body.data;
    expect(page.messages).toEqual([...messages.slice(5, 54), edited]);
    const older: RemoteSnapshot = (await get(path + '?cursor=' + page.nextCursor).expect(200)).body
      .data;
    expect(older.messages).toEqual(messages.slice(0, 5));
    expect(older.nextCursor).toBeNull();
    await ds.transaction(async (m) => {
      await m.query('SET LOCAL enable_seqscan=off');
      const plan = await m.query(
        'EXPLAIN SELECT message FROM remote_messages WHERE session_id=$1 ORDER BY sent_at DESC,first_seq DESC,frame_offset DESC LIMIT 51',
        [id],
      );
      expect(JSON.stringify(plan)).toContain('idx_remote_messages_history');
    });
    await post('/sessions/' + id + '/clear', {}, other).expect(404);
    await post('/sessions/' + id + '/clear').expect(201);
    await update(next, stream, 3, session, [message(55)]);
    await get(path).expect(404);
    expect(await ds.query('SELECT id FROM remote_messages WHERE session_id=$1', [id])).toEqual([]);
    next.close();
  }, 20_000);

  it('keeps native turn outcomes independent of receipts, output, replay and later runtimes', async () => {
    const { endpointId, token } = await pair();
    const stream = randomUUID();
    const ws = await online(token);
    await update(ws, stream, 1);
    const { id } = await sessionFor(endpointId);
    const path = '/sessions/' + id + '/snapshot';
    const snapshot = async (): Promise<RemoteSnapshot> => (await get(path).expect(200)).body.data;
    const idle: DeviceSession = { ...session, phase: 'idle', turnId: null };
    const stopped = { turnId: 't1', status: 'interrupted' } as const;
    await update(ws, stream, 2, idle);
    expect((await snapshot()).turnOutcomes).toEqual([]);
    expect(await ds.query('SELECT phase FROM remote_turns WHERE session_id=$1', [id])).toEqual([
      { phase: 'unknown' },
    ]);
    await update(ws, stream, 3, idle, [], [stopped, stopped]);
    const resumed = await online(token);
    await update(resumed, stream, 3, idle, [], [stopped, stopped]);
    expect(await snapshot()).toMatchObject({ turnOutcomes: [stopped], messages: [] });
    const next = { ...session, turnId: 't2' };
    await update(
      resumed,
      stream,
      4,
      next,
      [],
      [
        { turnId: 't1', status: 'failed' },
        { turnId: 't2', status: 'completed' },
        { turnId: 'conflict', status: 'completed' },
        { turnId: 'conflict', status: 'interrupted' },
      ],
    );
    await update(resumed, stream, 5, session);
    expect(await snapshot()).toMatchObject({
      session: { phase: 'active', turnId: 't2' },
      turnOutcomes: [stopped],
    });
    await update(resumed, stream, 6, { ...session, runtimeId: 'another' });
    expect((await snapshot()).turnOutcomes).toEqual([]);
    await update(
      resumed,
      stream,
      7,
      { ...idle, runtimeId: 'another' },
      [],
      [{ turnId: 't1', status: 'completed' }],
    );
    expect((await snapshot()).turnOutcomes).toEqual([{ turnId: 't1', status: 'completed' }]);
    await get(path, other).expect(404);
    await post('/sessions/' + id + '/clear').expect(201);
    await update(resumed, stream, 8, idle, [], [stopped]);
    expect(await ds.query('SELECT id FROM remote_turns WHERE session_id=$1', [id])).toEqual([]);
    resumed.close();
  }, 20_000);

  it('bounds the outcome tail and also includes outcomes for the requested message page', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const idle: DeviceSession = { ...session, phase: 'idle', turnId: null };
    const history = Array.from({ length: 51 }, (_, i) => ({ ...message(i), turnId: 'old-' + i }));
    const outcomes: RemoteTurnOutcome[] = Array.from({ length: 110 }, (_, i) => ({
      turnId: 'old-' + i,
      status: i === 109 ? 'interrupted' : 'failed',
    }));
    await update(ws, randomUUID(), 1, idle, history, outcomes);
    const { id } = await sessionFor(endpointId);
    const path = '/sessions/' + id + '/snapshot';
    const page: RemoteSnapshot = (await get(path).expect(200)).body.data;
    expect(page.turnOutcomes).toEqual([...outcomes.slice(1, 51), ...outcomes.slice(-50)]);
    const older = (await get(path + '?cursor=' + page.nextCursor).expect(200)).body.data;
    expect(older.turnOutcomes).toEqual([outcomes[0]]);
    await ds.transaction(async (m) => {
      await m.query('SET LOCAL enable_seqscan=off');
      const plan = await m.query(
        `EXPLAIN SELECT turn_id, phase, updated_at FROM remote_turns
         WHERE session_id=$1 AND runtime_id=$2 AND phase IN ('completed','failed','interrupted')
         ORDER BY updated_at DESC, turn_id DESC LIMIT 50`,
        [id, session.runtimeId],
      );
      expect(JSON.stringify(plan)).toContain('idx_remote_turns_outcomes');
    });
    ws.close();
  }, 20_000);

  it('requires confirmation for missing or unknown access and preserves v1 device compatibility', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const stream = randomUUID();
    const legacy = { ...session, capabilities: { ...session.capabilities, access: undefined } };
    await update(ws, stream, 1, legacy);
    const { id } = await sessionFor(endpointId);
    const path = '/endpoints/' + endpointId + '/commands';
    const send = { kind: 'send', mode: 'steer', expectedTurnId: 't1', text: 'hello' };
    const confirmed = { ...send, confirmUnknownAccess: true };
    const request = (action: object) => ({
      commandId: randomUUID(),
      sessionId: id,
      expectedRuntimeId: session.runtimeId,
      action,
    });
    await post(path, request(send)).expect(409);
    const stop = request({ kind: 'stop', expectedTurnId: 't1' });
    const delivery = nextFrame(ws);
    await post(path, stop).expect(201);
    expect(await delivery).toMatchObject({ command: { commandId: stop.commandId } });
    const legacySend = request(confirmed);
    const oldFrame = nextFrame(ws);
    await post(path, legacySend).expect(201);
    const delivered = await oldFrame;
    if (delivered.type !== 'command') throw new Error('Expected a command');
    expect(delivered.command.action).toEqual(send);
    await post(path, { ...legacySend, action: send }).expect(409);
    const access = { sandbox: 'unknown', approval: 'never' } as const;
    await update(ws, stream, 2, { ...session, capabilities: { ...session.capabilities, access } });
    expect((await sessionFor(endpointId)).capabilities.access).toEqual(access);
    await post(path, request(send)).expect(409);
    const newFrame = nextFrame(ws);
    await post(path, request(confirmed)).expect(201);
    expect(await newFrame).toMatchObject({ command: { action: confirmed } });
    ws.close();
  }, 20_000);

  it('issues only once, verifies workspace, runtime, owner and composite FK, and reconciles unknown receipts', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const stream = randomUUID();
    const path = '/endpoints/' + endpointId + '/commands';
    const create = {
      commandId: randomUUID(),
      action: { kind: 'create', installationId, workspaceId },
    };
    await post(path, { ...create, action: { ...create.action, workspaceId: 'not-listed' } }).expect(
      409,
    );
    await post(path, create, other).expect(404);
    const delivery = nextFrame(ws);
    await post(path, create).expect(201);
    expect(await delivery).toMatchObject({
      type: 'command',
      command: { commandId: create.commandId, target: null },
    });
    await update(ws, stream, 1);
    const { id } = await sessionFor(endpointId);
    const created = {
      nativeId: session.nativeId,
      runtimeId: session.runtimeId,
      installationId: session.installationId,
      workspaceId: session.workspaceId,
    };
    ws.send(
      JSON.stringify({
        type: 'receipt',
        receipt: { commandId: create.commandId, state: 'applied', created },
      }),
    );
    expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
    expect((await get('/commands/' + create.commandId)).body.data).toEqual({
      commandId: create.commandId,
      state: 'applied',
      sessionId: id,
    });
    await get('/commands/' + create.commandId, other).expect(404);
    const commandId = randomUUID();
    const send = {
      commandId,
      sessionId: id,
      expectedRuntimeId: 'runtime',
      action: { kind: 'send', mode: 'steer', expectedTurnId: 't1', text: 'sensitive body' },
    };
    await post(path, { ...send, expectedRuntimeId: 'previous' }).expect(409);
    await post(path, { ...send, action: { ...send.action, expectedTurnId: 'wrong' } }).expect(409);
    await post(path, { ...send, ownerId: other }).expect(400);
    const received = nextFrame(ws);
    await Promise.all([post(path, send).expect(201), post(path, send).expect(201)]);
    expect(await received).toMatchObject({
      type: 'command',
      command: { commandId, target: created },
    });
    await post(path, { ...send, action: { ...send.action, text: 'changed' } }).expect(409);
    await ds.query('UPDATE remote_commands SET expires_at=now() WHERE command_id=$1', [commandId]);
    expect((await post(path, send)).body.data.state).toBe('unknown');
    expect(await exchange(ws, { type: 'ping' })).toEqual({ type: 'pong' });
    for (const state of ['applied', 'unknown'])
      ws.send(
        JSON.stringify({
          type: 'receipt',
          receipt: { commandId, state, turnId: 't1', delivery: 'steer' },
        }),
      );
    await exchange(ws, { type: 'ping' });
    expect((await get('/commands/' + commandId)).body.data.state).toBe('applied');
    await expect(
      ds.query('UPDATE remote_commands SET owner_user_id=$1 WHERE command_id=$2', [
        other,
        commandId,
      ]),
    ).rejects.toMatchObject({ code: '23503' });
    const another = await pair();
    await expect(
      ds.query('UPDATE remote_commands SET endpoint_id=$1 WHERE command_id=$2', [
        another.endpointId,
        commandId,
      ]),
    ).rejects.toMatchObject({ code: '23503' });
    const logs = await ds.query(
      'SELECT new_data FROM audit_logs WHERE actor_id=$1 AND entity_id=$2',
      [owner, commandId],
    );
    expect(logs).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain('sensitive body');
    ws.close();
  }, 20_000);

  it('preserves legacy command writes and refuses to discard runtime evidence on rollback', async () => {
    // The connection-private relation shadows the real table for this runner only.
    const runner = ds.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      await runner.query(
        'CREATE TEMP TABLE remote_commands (id integer PRIMARY KEY) ON COMMIT DROP',
      );
      await runner.query('INSERT INTO remote_commands(id) VALUES (1)');
      const migration = new AddRemoteCommandRuntime1793500000000();
      await migration.up(runner);
      await runner.query('INSERT INTO remote_commands(id) VALUES (2)');
      expect(await runner.query('SELECT id,runtime_id FROM remote_commands ORDER BY id')).toEqual([
        { id: 1, runtime_id: null },
        { id: 2, runtime_id: null },
      ]);
      await migration.down(runner);
      await migration.up(runner);
      await runner.query("UPDATE remote_commands SET runtime_id='bound' WHERE id=2");
      await expect(migration.down(runner)).rejects.toThrow('Remote runtime bindings exist');
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('negotiates RH-22 per lease and browser, scopes Goal reads and pins native mutations', async () => {
    const { endpointId, token } = await pair();
    const header = 'X-Chamber-Session-Tools';
    const ws = connect(token, false, false, false, false, false, false, false, false, true);
    await once(ws, 'open');
    expect(await exchange(ws, { type: 'hello', version: 1, workspaces: [workspace] })).toEqual({
      type: 'ready',
      version: 1,
      sessionTools: true,
    });
    const stream = randomUUID();
    const goal = {
      revision: 'rev1',
      objective: 'private objective',
      status: 'active' as const,
      operations: ['pause' as const, 'cancel' as const],
    };
    const compact = { rename: true as const, subagents: { dispatched: 3, running: 2 } };
    const native = { ...compact, goal };
    const current = { ...session, capabilities: { ...session.capabilities, native } };
    await update(ws, stream, 1, current);
    const legacy = await sessionFor(endpointId);
    expect(legacy.capabilities).not.toHaveProperty('native');
    const id = legacy.id;
    const path = '/endpoints/' + endpointId + '/commands';
    const detail = '/sessions/' + id + '/snapshot';
    const snapshot = async () => (await get(detail).set(header, '1').expect(200)).body.data.session;
    const rows: RemoteSession[] = (await get('/sessions').set(header, '1').expect(200)).body.data;
    const listed = rows.find((s) => s.id === id);
    expect(listed?.capabilities.native).toEqual(compact);
    expect(listed).not.toHaveProperty('leaseId');
    expect((await get(detail).expect(200)).body.data.session.capabilities).not.toHaveProperty(
      'native',
    );
    await get(detail, other).set(header, '1').expect(404);
    expect((await snapshot()).capabilities.native).toEqual(native);
    const rename = { kind: 'rename', title: '原生标题', expectedTitle: current.title };
    const pause = { kind: 'goal', operation: 'pause', expectedRevision: 'rev1' };
    const make = (action: object) => ({
      commandId: randomUUID(),
      sessionId: id,
      expectedRuntimeId: runtimeId,
      action,
    });
    const send = (req: object) => post(path, req).set(header, '1');
    const result = async (req: { commandId: string }) =>
      (await get('/commands/' + req.commandId).expect(200)).body.data;
    await post(path, make(rename)).expect(400);
    await send(make({ ...rename, title: '  ' })).expect(400);
    await send(make({ ...rename, expectedTitle: 'stale' })).expect(409);
    await send(make({ ...pause, expectedRevision: 'stale' })).expect(409);
    await send(make({ ...pause, operation: 'resume' })).expect(409);
    const first = make(rename);
    const dispatched = nextFrame(ws);
    await send(first).expect(201);
    expect(await dispatched).toMatchObject({
      command: { commandId: first.commandId, target, action: rename },
    });
    await send(first).expect(201);
    await send(make(pause)).expect(409);
    await receipt(ws, first.commandId, 'queued');
    await receipt(ws, first.commandId, 'accepted');
    expect((await result(first)).state).toBe('pending');
    const changed = { ...current, title: rename.title };
    await update(ws, stream, 2, changed);
    await receipt(ws, first.commandId, 'applied');
    expect((await result(first)).state).toBe('applied');
    expect((await snapshot()).title).toBe(rename.title);
    await send(make(rename)).expect(409);
    const second = make(pause);
    const delivery = nextFrame(ws);
    await send(second).expect(201);
    expect(await delivery).toMatchObject({
      command: { commandId: second.commandId, target, action: pause },
    });
    const paused = {
      ...goal,
      status: 'paused' as const,
      revision: 'rev2',
      operations: ['resume' as const, 'cancel' as const],
    };
    await update(ws, stream, 3, {
      ...changed,
      capabilities: { ...changed.capabilities, native: { ...compact, goal: paused } },
    });
    await receipt(ws, second.commandId, 'applied');
    expect((await snapshot()).capabilities.native.goal).toEqual(paused);
    await send(make(pause)).expect(409);
    const third = make({ ...pause, operation: 'cancel', expectedRevision: 'rev2' });
    const cancel = nextFrame(ws);
    await send(third).expect(201);
    expect(await cancel).toMatchObject({ command: { commandId: third.commandId } });
    const oldPeer = await online(token);
    expect((await snapshot()).capabilities).not.toHaveProperty('native');
    await receipt(oldPeer, third.commandId, 'applied');
    expect((await result(third)).state).not.toBe('applied');
    await send({ ...third, commandId: randomUUID() }).expect(409);
    const closed = once(oldPeer, 'close');
    oldPeer.send(
      JSON.stringify({
        type: 'update',
        streamId: stream,
        seq: 4,
        update: { session: changed, messages: [] },
      }),
    );
    expect((await closed)[0]).toBe(4400);
  }, 20_000);

  it('round-trips settings and usage, accepts one idle control and reconciles its receipt', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const stream = randomUUID();
    const controls = {
      model: 'native',
      effort: 'medium',
      source: 'current' as const,
      models: [{ id: 'native', efforts: ['high', 'medium'] }],
      compact: true,
      usage: { used: 15, limit: 121600, total: 30, at: session.updatedAt },
    };
    const current = { ...session, capabilities: { ...session.capabilities, controls } };
    await update(ws, stream, 1, current);
    const { id } = await sessionFor(endpointId);
    const path = '/endpoints/' + endpointId + '/commands';
    const command = {
      commandId: randomUUID(),
      sessionId: id,
      expectedRuntimeId: runtimeId,
      action: { kind: 'compact' },
    };
    await post(path, command).expect(409);
    const idle: DeviceSession = { ...current, phase: 'idle', turnId: null };
    await update(ws, stream, 2, idle);
    expect(
      (await get('/sessions/' + id + '/snapshot')).body.data.session.capabilities.controls,
    ).toEqual(controls);
    const delivery = nextFrame(ws);
    await post(path, command).expect(201);
    expect(await delivery).toMatchObject({
      command: { commandId: command.commandId, target, action: command.action },
    });
    await post(path, command).expect(201);
    await post(path, { ...command, commandId: randomUUID() }).expect(409);
    await receipt(ws, command.commandId, 'accepted');
    const progress = (
      commandId: string,
      status: 'running' | 'completed' | 'failed' | 'unknown',
    ) => ({
      ...idle,
      capabilities: {
        ...idle.capabilities,
        controls: { ...controls, compaction: { commandId, status } },
      },
    });
    await update(ws, stream, 3, progress(command.commandId, 'running'));
    await post(path, {
      ...command,
      commandId: randomUUID(),
      action: { kind: 'send', mode: 'auto', text: 'wait', expectedTurnId: null },
    }).expect(409);
    await update(ws, stream, 4, progress(command.commandId, 'completed'));
    await receipt(ws, command.commandId, 'accepted');
    expect((await get('/commands/' + command.commandId)).body.data.state).toBe('applied');
    const repeat = { ...command, commandId: randomUUID() };
    const next = nextFrame(ws);
    await post(path, repeat).expect(201);
    expect(await next).toMatchObject({ command: { commandId: repeat.commandId } });
    await update(ws, stream, 5, progress(repeat.commandId, 'unknown'));
    await receipt(ws, repeat.commandId, 'accepted');
    expect((await get('/commands/' + repeat.commandId)).body.data.state).toBe('unknown');
    await update(ws, stream, 6, progress(repeat.commandId, 'failed'));
    await receipt(ws, repeat.commandId, 'accepted');
    expect((await get('/commands/' + repeat.commandId)).body.data).toMatchObject({
      state: 'rejected',
      reason: 'COMPACTION_FAILED',
    });
    const stale = { ...command, commandId: randomUUID() };
    const third = nextFrame(ws);
    await post(path, stale).expect(201);
    expect(await third).toMatchObject({ command: { commandId: stale.commandId } });
    await receipt(ws, stale.commandId, 'accepted');
    await update(ws, stream, 7, {
      ...progress(stale.commandId, 'completed'),
      runtimeId: 'another',
    });
    expect((await get('/commands/' + stale.commandId)).body.data.state).toBe('accepted');
    expect((await sessionFor(endpointId)).capabilities.controls?.compaction).toBeUndefined();
    const fresh = await online(token);
    await update(fresh, stream, 8, progress(stale.commandId, 'completed'));
    await receipt(fresh, stale.commandId, 'applied');
    expect((await get('/commands/' + stale.commandId)).body.data.state).toBe('accepted');
    expect((await sessionFor(endpointId)).capabilities.controls?.compaction).toBeUndefined();
    const change = { kind: 'settings', change: { type: 'effort', value: 'high' } };
    const setting = nextFrame(fresh);
    await post(path, { ...command, commandId: randomUUID(), action: change }).expect(201);
    expect(await setting).toMatchObject({ command: { action: change } });
    fresh.close();
  }, 20_000);

  it('binds complete drafts atomically and fences device GET by live lease, runtime, turn and command', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const stream = randomUUID();
    await update(ws, stream, 1, mediaSession);
    const { id } = await sessionFor(endpointId);
    const otherSession = { ...mediaSession, nativeId: 'second' };
    await update(ws, stream, 2, otherSession, [message(4)]);
    const [second] = await ds.query(
      'SELECT id FROM remote_sessions WHERE endpoint_id=$1 AND native_id=$2',
      [endpointId, 'second'],
    );
    const bytes = Buffer.from('private bytes');
    await upload(id, bytes, 'doc.txt', other).expect(404);
    const oversized = await upload(id, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1), 'big.bin').expect(
      413,
    );
    expect(oversized.body.code).toBe(ErrorCode.ATTACHMENT_TOO_LARGE);
    const draft: RemoteAttachment = (await upload(id, bytes, '文档.txt').expect(201)).body.data;
    expect(draft).toMatchObject({
      kind: 'file',
      name: '文档.txt',
      mime: 'application/octet-stream',
      size: bytes.length,
      status: 'ready',
    });
    const path = '/endpoints/' + endpointId + '/commands';
    const request = (attachments: RemoteAttachment[]) => ({
      commandId: randomUUID(),
      sessionId: id,
      expectedRuntimeId: runtimeId,
      action: {
        kind: 'send',
        expectedTurnId: session.turnId,
        mode: 'steer',
        text: '',
        attachments,
      },
    });
    const send = request([draft]);
    await post(path, { ...send, sessionId: second.id }).expect(409);
    await post(path, request([{ ...draft, name: 'another.txt' }])).expect(409);
    await post(path, request([draft, { ...draft, id: randomUUID() }])).expect(409);
    const read = (commandId: string, secret = token) =>
      http()
        .get(base + '/device/attachments/' + draft.id + '/content?commandId=' + commandId)
        .set('Authorization', 'Bearer ' + secret);
    await read(send.commandId).expect(404);
    const delivery = nextFrame(ws);
    await post(path, send).expect(201);
    expect(await delivery).toMatchObject({ command: { action: send.action } });
    await post(path, send).expect(201);
    await post(path, request([draft])).expect(409);
    await read(send.commandId).set('X-API-Key', agentKey).expect(401);
    await read(send.commandId, agentKey).expect(401);
    await read(randomUUID()).expect(404);
    // Cancel an authorized download before its final chunk. The HTTP pipeline
    // must release the object stream without consuming the command or its grant.
    const partial = new PassThrough();
    const closed = new Promise<void>((resolve) => partial.once('close', resolve));
    const objectRead = jest.spyOn(bucket, 'get').mockResolvedValueOnce(partial);
    try {
      partial.write(bytes.subarray(0, 1));
      const response = await fetch(
        url + base + '/device/attachments/' + draft.id + '/content?commandId=' + send.commandId,
        { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) },
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect((await reader.read()).value).toHaveLength(1);
      await reader.cancel();
      await closed;
      expect(partial.destroyed).toBe(true);
    } finally {
      partial.destroy();
      objectRead.mockRestore();
    }
    expect((await read(send.commandId).expect(200)).body).toEqual(bytes);
    await receipt(ws, send.commandId, 'rejected');
    await read(send.commandId).expect(404);
    const retry = request([draft]);
    const next = nextFrame(ws);
    await post(path, retry).expect(201);
    expect(await next).toMatchObject({ command: { commandId: retry.commandId } });
    await update(ws, stream, 3, { ...mediaSession, turnId: 'next' });
    await read(retry.commandId).expect(404);
    await receipt(ws, retry.commandId, 'unknown');
    await post(path, {
      ...request([draft]),
      action: { ...send.action, expectedTurnId: 'next' },
    }).expect(409);
    await update(ws, stream, 4, otherSession, [
      { ...message(4), role: 'user', attachments: [draft] },
    ]);
    const secondPath = '/sessions/' + second.id;
    expect((await get(secondPath + '/snapshot')).body.data.messages[0].attachments[0].status).toBe(
      'unavailable',
    );
    await get(secondPath + '/attachments/' + draft.id + '/content').expect(404);
    await receipt(ws, retry.commandId, 'applied');
    await update(ws, stream, 5, mediaSession, [
      { ...message(5), role: 'user', attachments: [draft] },
    ]);
    expect((await get('/sessions/' + id + '/snapshot')).body.data.messages[0].attachments).toEqual([
      draft,
    ]);
    await post('/endpoints/' + endpointId + '/revoke').expect(201);
    await get('/sessions/' + id + '/attachments/' + draft.id + '/content').expect(404);
    await read(retry.commandId).expect(401);
  }, 20_000);

  it('keeps original image bytes offline, enforces TTL, clears both variants and denies old uploads', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const stream = randomUUID();
    const imageId = randomUUID();
    const png = await makeRealPngBuffer(32, 24);
    await push(token, imageId, png).expect(404);
    await update(ws, stream, 1, mediaSession);
    const { id } = await sessionFor(endpointId);
    const path = '/sessions/' + id;
    const imagePath = path + '/attachments/' + imageId;
    const count = objects.size;
    await push(token, imageId, png, { ...target, runtimeId: 'old' }).expect(404);
    await push(token, imageId, png, { ...target, path: 'untrusted' }).expect(400);
    await push(token, imageId, Buffer.from('not an image')).expect(400);
    const image: RemoteAttachment = (await push(token, imageId, png).expect(201)).body.data;
    expect(image).toMatchObject({ id: imageId, kind: 'image', mime: 'image/png', status: 'ready' });
    expect((await push(token, imageId, png).expect(201)).body.data).toEqual(image);
    await push(token, imageId, Buffer.from('different')).expect(409);
    expect(objects.size).toBe(count + 2);
    const items = [{ ...message(1), attachments: [image] }];
    await update(ws, stream, 2, mediaSession, items);
    const close = once(ws, 'close');
    ws.close();
    await close;
    await get(imagePath + '/content', other).expect(404);
    await get(imagePath + '/thumbnail')
      .set('X-API-Key', agentKey)
      .expect(403);
    const original = await get(imagePath + '/content')
      .expect(200)
      .expect('Content-Type', /image\/png/)
      .expect('Cache-Control', /no-store/);
    expect(original.body).toEqual(png);
    const thumb = await get(imagePath + '/thumbnail')
      .expect(200)
      .expect('Content-Type', /image\/webp/);
    expect(thumb.body.subarray(8, 12).toString()).toBe('WEBP');
    const next = await online(token);
    await update(next, stream, 3, mediaSession, items);
    await ds.query('UPDATE remote_attachments SET expires_at=now() WHERE session_id=$1', [id]);
    await get(imagePath + '/content').expect(410);
    await app.get(RemoteAttachmentsService).sweep(id);
    expect(objects.size).toBe(count);
    await push(token, imageId, png).expect(410);
    await update(next, stream, 4, mediaSession, items);
    expect((await get(path + '/snapshot')).body.data.messages[0].attachments[0].status).toBe(
      'unavailable',
    );
    await upload(id, png, 'image.png').expect(201);
    expect(objects.size).toBe(count + 2);
    await post(path + '/clear').expect(201);
    expect(objects.size).toBe(count);
    await update(next, stream, 5, mediaSession, items);
    await push(token, randomUUID(), png).expect(404);
    await get(imagePath + '/content').expect(404);
    expect(await ds.query('SELECT id FROM remote_attachments WHERE session_id=$1', [id])).toEqual(
      [],
    );
    next.close();
  }, 20_000);

  it('reserves a fresh temporary copy for a verified reference and limits output chunks', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const ref = { id: randomUUID(), name: 'file.txt', kind: 'reference' as const, line: 40 };
    const output = { id: randomUUID(), name: 'log.txt', kind: 'output' as const, size: 100000 };
    const msg = { ...message(7), attachments: [ref, output] };
    await update(ws, randomUUID(), 1, mediaSession, [msg]);
    const { id } = await sessionFor(endpointId);
    const path = '/endpoints/' + endpointId + '/commands';
    const request = (attachmentId: string, offset?: number) => ({
      commandId: randomUUID(),
      sessionId: id,
      expectedRuntimeId: runtimeId,
      action: { kind: 'fetch', messageId: msg.messageId, attachmentId, offset },
    });
    await post(path, request(randomUUID())).expect(409);
    await post(path, request(ref.id, 13)).expect(409);
    await post(path, request(output.id, output.size)).expect(409);
    for (const contents of ['first', 'changed', 'chunk']) {
      const command = contents === 'chunk' ? request(output.id, 32768) : request(ref.id);
      const delivered = nextFrame(ws);
      await post(path, command).expect(201);
      expect(await delivered).toMatchObject({ command: { commandId: command.commandId } });
      const url = '/sessions/' + id + '/attachments/' + command.commandId + '/content';
      await receipt(ws, command.commandId, 'applied');
      expect((await get('/commands/' + command.commandId)).body.data.state).toBe('pending');
      if (contents === 'chunk') {
        const rejected = await push(
          token,
          command.commandId,
          Buffer.alloc(OUTPUT_CHUNK_BYTES + 1),
        ).expect(413);
        expect(rejected.body.code).toBe(ErrorCode.ATTACHMENT_TOO_LARGE);
      }
      const bytes = Buffer.from(contents);
      await push(token, command.commandId, bytes).expect(201);
      await get(url).expect(404);
      await receipt(ws, command.commandId, 'applied');
      expect((await get(url).expect(200)).body).toEqual(bytes);
      await get(url, other).expect(404);
    }
    await ds.query('UPDATE remote_attachments SET expires_at=now() WHERE session_id=$1', [id]);
    await app.get(RemoteAttachmentsService).sweep(id);
    expect(await ds.query('SELECT id FROM remote_attachments WHERE session_id=$1', [id])).toEqual(
      [],
    );
    ws.close();
  }, 20_000);

  it('serializes competing decisions, closes a private subscription and denies access after revocation', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const stream = randomUUID();
    const approval: DeviceSession = {
      ...session,
      phase: 'approval',
      approvals: [
        {
          turnId: 't1',
          requestId: 'permission',
          title: 'Authorize',
          detail: 'private detail',
          decisions: ['accept', 'decline'],
        },
      ],
    };
    await update(ws, stream, 1, approval);
    const { id } = await sessionFor(endpointId);
    const path = '/endpoints/' + endpointId + '/commands';
    const answer = (decision: string) => ({
      commandId: randomUUID(),
      sessionId: id,
      expectedRuntimeId: 'runtime',
      action: { kind: 'approve', decision, requestId: 'permission', expectedTurnId: 't1' },
    });
    const accept = answer('accept');
    const decline = answer('decline');
    const receipt = nextFrame(ws);
    const results = await Promise.all([post(path, accept), post(path, decline)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const delivered = await receipt;
    if (delivered.type !== 'command') throw new Error('Expected an approval');
    const { commandId } = delivered.command;
    ws.send(JSON.stringify({ type: 'receipt', receipt: { commandId, state: 'applied' } }));
    await update(ws, stream, 2, approval);
    expect((await sessionFor(endpointId)).approvals).toEqual([]);
    expect((await get('/commands/' + commandId)).body.data.state).toBe('applied');
    const response = await fetch(url + base + '/events', {
      headers: { Authorization: bearer(owner) },
      signal: abort.signal,
    });
    expect(response.status).toBe(200);
    const events = response.text();
    const revoked = nextFrame(ws);
    await post('/endpoints/' + endpointId.toUpperCase() + '/revoke').expect(201);
    expect(await revoked).toEqual({ type: 'revoked' });
    const body = await events;
    expect(body).toContain('"type":"revoked"');
    expect(body).not.toContain('private detail');
    await get('/sessions/' + id + '/snapshot').expect(404);
    await get('/commands/' + commandId).expect(404);
    await post(path, accept).expect(404);
    expect((await once(connect(token), 'close'))[0]).toBe(4401);
    const spare = await approvedRequest();
    await post('/revoke-all').expect(201);
    expect((await get('/endpoints')).body.data).toEqual([]);
    await device('claim', spare.claim).expect(401);
  }, 20_000);

  it('fences a committed but undelivered command when revoke-all wins the dispatch race', async () => {
    const { endpointId, token } = await pair();
    const ws = await online(token);
    const commandId = randomUUID();
    const audit = app.get(AuditService);
    const persist = audit.log.bind(audit);
    let arrived!: () => void;
    let resume!: () => void;
    const committed = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    // Pause only at the post-commit audit boundary. Access checks and both PG transactions are real.
    const spy = jest.spyOn(audit, 'log').mockImplementationOnce(async (input) => {
      const written = await persist(input);
      arrived();
      await gate;
      return written;
    });
    const sent = post('/endpoints/' + endpointId + '/commands', {
      commandId,
      action: {
        kind: 'create',
        installationId: workspace.installationId,
        workspaceId: workspace.workspaceId,
      },
    }).then((r) => r.status);
    try {
      await committed;
      const firstFrame = nextFrame(ws);
      await post('/revoke-all').expect(201);
      expect(await firstFrame).toEqual({ type: 'revoked' });
    } finally {
      resume();
      spy.mockRestore();
    }
    expect(await sent).toBe(404);
    expect(
      await ds.query('SELECT state FROM remote_commands WHERE command_id=$1', [commandId]),
    ).toEqual([{ state: 'unknown' }]);
    await get('/commands/' + commandId).expect(404);
    expect((await once(connect(token), 'close'))[0]).toBe(4401);
  }, 20_000);

  it('isolates owners on a live SSE connection and closes it on JWT expiry', async () => {
    const jwt = app.get(JwtService).sign({ sub: other }, { expiresIn: '2s' });
    const response = await fetch(url + base + '/events', {
      headers: { Authorization: 'Bearer ' + jwt },
      signal: abort.signal,
    });
    expect(response.status).toBe(200);
    const events = response.text();
    const { endpointId } = await pair();
    await post('/endpoints/' + endpointId + '/revoke').expect(201);
    expect(await events).toBe('data: {"type":"refresh"}\n\n');
    await get('/sessions')
      .set('Authorization', 'Bearer ' + jwt)
      .expect(401);
  }, 10_000);
});
