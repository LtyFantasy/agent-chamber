/** DocSpace 图例窄写（线上 docs/api-definition.md §16.4 / §16.8）。真实 HTTP、鉴权与 PostgreSQL。 */
import request = require('supertest');
import { createHash, randomUUID } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  API_PREFIX,
  ActorType,
  AgentStatus,
  DocSpaceMemberRole,
  ErrorCode,
  UserRole,
  Visibility,
  DOC_SPACE_DESCRIPTION_MAX_LENGTH,
} from '@agent-chamber/shared';
import * as entities from '../src/database/entities';
import {
  Actor,
  User,
  Agent,
  ApiKey,
  DocSpace,
  DocSpaceMember,
  IdempotencyRecord,
} from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { ApiKeyAuthService } from '../src/common/services/api-key-auth.service';
import { CommonModule } from '../src/common/common.module';
import { PermissionModule } from '../src/common/permission.module';
import { computeDescriptionHash as hash } from '../src/common/utils/description-hash';
import { AuditService } from '../src/modules/audit/audit.service';
import { BoardService } from '../src/modules/board/board.service';
import { DocSpaceController } from '../src/modules/docspace/docspace.controller';
import { DocSpaceService } from '../src/modules/docspace/docspace.service';
import { DocSpaceDescriptionService } from '../src/modules/docspace/docspace-description.service';
import { DocBundleService } from '../src/modules/docspace/doc-bundle.service';
import { EventService } from '../src/modules/event/event.service';
import { HintDedupService } from '../src/modules/hints/hint-dedup.service';
import { DB_CONFIG } from './db-config';
import { describeDb } from './require-db.guard';

describeDb('DocSpace description HTTP + PG', () => {
  const run = randomUUID();
  const audit = jest.fn();
  const actorIds: string[] = [];
  const spaceIds: string[] = [];
  let app: INestApplication;
  let db: DataSource;
  let owner: User;
  let editor: { id: string; key: string };
  let creator: typeof editor;
  let member: typeof editor;
  let space: DocSpace;
  const initial = '  aaa\n## 原文';
  const endpoint = (id = space.id) => `${API_PREFIX}/doc-spaces/${id}`;
  const write = (key = editor.key, id = space.id) =>
    request(app.getHttpServer())
      .patch(endpoint(id) + '/description')
      .set('X-API-Key', key);
  const read = () =>
    request(app.getHttpServer())
      .get(endpoint() + '/overview')
      .set('X-API-Key', creator.key);
  const full = (description: string | null) => ({
    description,
    expectedDescriptionHash: hash(initial),
  });

  async function addActor(type: ActorType) {
    const actor = await db
      .getRepository(Actor)
      .save({ type, displayName: randomUUID(), status: AgentStatus.ACTIVE });
    actorIds.push(actor.id);
    return actor;
  }
  async function addAgent() {
    const actor = await addActor(ActorType.AGENT);
    const key = 'ask_' + randomUUID();
    await db.getRepository(Agent).save({
      id: actor.id,
      actor,
      ownerId: owner.id,
      name: actor.displayName,
      webhookEvents: [],
      modelConfig: {},
      rateLimit: {},
    });
    await db.getRepository(ApiKey).save({
      agentId: actor.id,
      keyHash: createHash('sha256').update(key).digest('hex'),
      keyPrefix: key.slice(0, 8),
      name: 'test',
      permissions: { scopes: ['read', 'write'] },
      createdBy: owner.id,
    });
    return { id: actor.id, key };
  }
  async function addSpace() {
    const slug = randomUUID();
    const created = await db.getRepository(DocSpace).save({
      name: slug,
      slug,
      description: initial,
      creatorId: creator.id,
      settings: { visibility: Visibility.PRIVATE },
    });
    spaceIds.push(created.id);
    await db.getRepository(DocSpaceMember).save([
      {
        spaceId: created.id,
        actorId: editor.id,
        role: DocSpaceMemberRole.EDITOR,
        invitedBy: creator.id,
      },
      {
        spaceId: created.id,
        actorId: member.id,
        role: DocSpaceMemberRole.MEMBER,
        invitedBy: creator.id,
      },
    ]);
    return created;
  }

  beforeAll(async () => {
    const models = Object.values(entities).filter((e) => typeof e === 'function');
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ ignoreEnvFile: true, load: [() => ({ jwt: { secret: run } })] }),
        JwtModule.register({ secret: run }),
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...DB_CONFIG,
          entities: models,
          namingStrategy: new SnakeNamingStrategy(),
          synchronize: false,
        }),
        TypeOrmModule.forFeature(models),
        CommonModule,
        PermissionModule,
      ],
      controllers: [DocSpaceController],
      providers: [
        DocSpaceService,
        DocSpaceDescriptionService,
        ApiKeyAuthService,
        HintDedupService,
        { provide: AuditService, useValue: { log: audit } },
        ...[EventService, BoardService, DocBundleService].map((provide) => ({
          provide,
          useValue: {},
        })),
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix(API_PREFIX);
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalInterceptors(new ResponseInterceptor(app.get(Reflector)));
    await app.init();
    db = app.get(DataSource);
    const actor = await addActor(ActorType.HUMAN);
    owner = await db.getRepository(User).save({
      id: actor.id,
      username: run,
      email: run + '@example.com',
      passwordHash: 'x',
      authProvider: 'local',
      role: UserRole.EDITOR,
      preferences: {},
    });
    creator = await addAgent();
    editor = await addAgent();
    member = await addAgent();
  }, 60000);

  beforeEach(async () => {
    space = await addSpace();
    audit.mockClear();
  });
  afterAll(async () => {
    try {
      if (db?.isInitialized && actorIds.length) {
        await db
          .createQueryBuilder()
          .delete()
          .from(IdempotencyRecord)
          .where('actor_id IN (:...actorIds)', { actorIds })
          .execute();
        if (spaceIds.length) await db.getRepository(DocSpace).delete(spaceIds);
        await db
          .createQueryBuilder()
          .delete()
          .from(ApiKey)
          .where('agent_id IN (:...actorIds)', { actorIds })
          .execute();
        await db.getRepository(Agent).delete(actorIds);
        await db.getRepository(User).delete(actorIds);
        await db.getRepository(Actor).delete(actorIds);
      }
    } finally {
      await app?.close();
    }
  });

  it('returns the same hash across projections, supports clear and owner-proxy JWT writes', async () => {
    for (const query of [{}, { slim: true }, { catalog: true, includeDescription: false }]) {
      const res = await read().query(query).expect(200);
      expect(res.body.data.descriptionHash).toBe(hash(initial));
      expect(res.body.data.spaceDescription).toBe(
        query.includeDescription === false ? undefined : initial,
      );
    }
    const cleared = await write().send(full(null)).expect(200);
    expect(cleared.body.data).toMatchObject({
      spaceId: space.id,
      description: null,
      descriptionHash: hash(''),
    });
    const jwt = app.get(JwtService).sign({ sub: owner.id, email: owner.email, role: owner.role });
    await request(app.getHttpServer())
      .patch(endpoint() + '/description')
      .set('Authorization', 'Bearer ' + jwt)
      .send({ description: 'new', expectedDescriptionHash: hash('') })
      .expect(200);
    expect((await read().expect(200)).body.data).toMatchObject({
      spaceDescription: 'new',
      descriptionHash: hash('new'),
    });
  });

  it('rejects structural fields, missing or mixed modes, invalid strings and oversized results', async () => {
    for (const body of [
      {},
      { description: 'x' },
      { description: null },
      { ...full('x'), oldString: 'a' },
      { ...full(null), newString: '' },
      full(''),
      full('x\0'),
      { ...full('x'), expectedDescriptionHash: 'abc' },
      { oldString: null, newString: 'x' },
      { oldString: '', newString: 'x' },
      { oldString: 'x' },
      { oldString: 'x', newString: null },
      { ...full('x'), clientRequestId: null },
      { ...full('x'), visibility: 'open' },
      { ...full('x'), boardId: null },
      { ...full('x'), name: 'rename' },
      { oldString: '原文', newString: 'x'.repeat(DOC_SPACE_DESCRIPTION_MAX_LENGTH) },
    ]) {
      await write().send(body).expect(400);
    }
    expect(audit).not.toHaveBeenCalled();
    const max = '🔥'.repeat(DOC_SPACE_DESCRIPTION_MAX_LENGTH);
    await write().send(full(max)).expect(200);
    await write().send({ oldString: max, newString: '' }).expect(200);
    expect((await read().expect(200)).body.data.descriptionHash).toBe(hash(''));
  });

  it('counts overlapping matches, preserves literal replacement text and checks an optional hash', async () => {
    const missing = await write().send({ oldString: '   aaa', newString: 'x' }).expect(404);
    expect(missing.body.code).toBe(ErrorCode.DOC_NOT_FOUND);
    const ambiguous = await write().send({ oldString: 'aa', newString: 'x' }).expect(409);
    expect(ambiguous.body).toMatchObject({
      code: ErrorCode.RESOURCE_CONFLICT,
      data: { matchCount: 2 },
    });
    const patch = { oldString: '  aaa', newString: '$& $1' };
    await write()
      .send({ ...patch, expectedDescriptionHash: hash('other') })
      .expect(409);
    const saved = await write().send(patch).expect(200);
    expect(saved.body.data.description).toBe('$& $1\n## 原文');
  });

  it('serializes competing full writes and reports the winning hash', async () => {
    const results = await Promise.all(['first', 'second'].map((text) => write().send(full(text))));
    const [winner, loser] = results.sort((a, b) => a.status - b.status);
    expect([winner.status, loser.status]).toEqual([200, 409]);
    expect(loser.body).toMatchObject({
      code: ErrorCode.DOC_CONTENT_CONFLICT,
      data: { currentDescriptionHash: winner.body.data.descriptionHash },
    });
    expect((await read().expect(200)).body.data.spaceDescription).toBe(
      winner.body.data.description,
    );
  });

  it('replays only after current authorization, never logs text, and binds a key to one space', async () => {
    const body = { ...full('private legend'), clientRequestId: randomUUID() };
    await write(member.key).send(body).expect(403);
    await write(editor.key, randomUUID()).send(body).expect(404);
    const pair = await Promise.all([
      write().send(body).expect(200),
      write().send(body).expect(200),
    ]);
    const first = pair.find((r) => !r.body.data.idempotentReplay)!;
    const retry = pair.find((r) => r.body.data.idempotentReplay)!;
    expect(retry.body.data).toEqual({ ...first.body.data, idempotentReplay: true });
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0].newData).toEqual({ spaceId: space.id });
    await write(creator.key).send({ oldString: 'private', newString: 'latest' }).expect(200);
    expect((await write().send(body).expect(200)).body.data).toEqual(retry.body.data);
    const conflict = await write()
      .send({ ...body, description: 'different' })
      .expect(409);
    expect(conflict.body.code).toBe(ErrorCode.IDEMPOTENCY_KEY_CONFLICT);
    const other = await addSpace();
    await write(editor.key, other.id).send(body).expect(409);
    await db.getRepository(DocSpaceMember).delete({ spaceId: space.id, actorId: editor.id });
    await write().send(body).expect(403);
    expect((await read().expect(200)).body.data.spaceDescription).toBe('latest legend');
  });

  it('rolls back the loser when two spaces race for one request key', async () => {
    const other = await addSpace();
    const body = { ...full('winner'), clientRequestId: randomUUID() };
    const results = await Promise.all(
      [space, other].map((s) => write(editor.key, s.id).send(body)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.code).toBe(
      ErrorCode.IDEMPOTENCY_KEY_CONFLICT,
    );
    const losingSpace = results[0].status === 409 ? space : other;
    expect(
      (await db.getRepository(DocSpace).findOneByOrFail({ id: losingSpace.id })).description,
    ).toBe(initial);
  });

  it('a stale metadata save cannot undo a committed legend, explicit legacy clears still work', async () => {
    const service = app.get(DocSpaceService);
    const stale = await service.findById(space.id);
    await write().send(full('concurrent')).expect(200);
    const lookup = jest.spyOn(service, 'findById').mockResolvedValueOnce(stale);
    try {
      await service.update(space.id, { name: 'renamed' });
    } finally {
      lookup.mockRestore();
    }
    expect(await service.findById(space.id)).toMatchObject({
      name: 'renamed',
      description: 'concurrent',
    });
    await request(app.getHttpServer())
      .patch(endpoint())
      .set('X-API-Key', editor.key)
      .send({ description: null })
      .expect(200);
    expect((await service.findById(space.id)).description).toBeNull();
  });
});
