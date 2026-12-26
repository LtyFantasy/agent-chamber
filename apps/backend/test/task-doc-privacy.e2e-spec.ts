/**
 * Doc-ID privacy at actual Task HTTP consumers: real JWT local guard, controller, TaskService,
 * DocSpace/Board/Task policies and repositories executed by these cases. Unused access-query/other
 * policies, TaskDependency/Milestone dependencies and event/audit sinks are doubles. This fixture
 * does not claim full AppModule/global scope-guard coverage; dedicated auth/scope suites cover those.
 * Owned PostgreSQL is mandatory; assertions include persisted comments/status/link cardinality.
 * 库不可用（或 REQUIRE_DB=0）时本套件报 **skipped** 而不是红：判定在收集期由 `describeDb`
 * 读 globalSetup 的探针结果完成（见 test/require-db.guard.ts）。
 * Contract: Agent Chamber / plans/security-batches-20261110.md §3, API §16.19c.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { randomUUID } from 'crypto';
import request = require('supertest');
import {
  ActorType,
  AgentStatus,
  ErrorCode,
  TaskStatus,
  UserRole,
  Visibility,
} from '@agent-chamber/shared';
import * as E from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { TaskService } from '../src/modules/task/task.service';
import { TaskController } from '../src/modules/task/task.controller';
import { TaskDependencyService } from '../src/modules/task/task-dependency.service';
import { MilestoneService } from '../src/modules/task/milestone.service';
import { ActorProfileService } from '../src/common/services/actor-profile.service';
import { OwnerProxyService } from '../src/common/services/owner-proxy.service';
import { ApiKeyAuthService } from '../src/common/services/api-key-auth.service';
import { JwtOrApiKeyGuard } from '../src/common/guards/jwt-or-api-key.guard';
import { BoardPolicy } from '../src/common/policies/board.policy';
import { TaskPolicy } from '../src/common/policies/task.policy';
import { DocSpacePolicy } from '../src/common/policies/doc-space.policy';
import { PermissionService } from '../src/common/services/permission.service';
import { ResourceValidator } from '../src/common/resource-validator';
import { AuditService } from '../src/modules/audit/audit.service';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { DB_CONFIG, dbTargetOf, describeDb } from './require-db.guard';

/** Non-production, suite-owned signing key. */
const SECRET = 'task-doc-privacy-local-test-only';

describeDb('Task Doc-ID privacy / real HTTP and PostgreSQL', () => {
  let ds: DataSource;
  let app: INestApplication;
  let jwt: JwtService;
  let ownerId: string;
  let strangerId: string;
  let ownerToken: string;
  let strangerToken: string;
  let listId: string;
  let boardId: string;
  const actorIds: string[] = [];
  const spaceIds: string[] = [];
  const docIds: string[] = [];
  const taskIds: string[] = [];
  const targets: Record<string, string> = {};
  const run = `task-doc-${randomUUID().slice(0, 8)}`;
  const events = { create: jest.fn(async () => ({})) };
  const audit = { log: jest.fn(async () => undefined) };

  /** Persist an actual active human used by the production JWT local guard. */
  async function human(name: string) {
    const actor = await ds
      .getRepository(E.Actor)
      .save({ type: ActorType.HUMAN, status: AgentStatus.ACTIVE, displayName: `${run}-${name}` });
    actorIds.push(actor.id);
    await ds.getRepository(E.User).save({
      id: actor.id,
      username: `${run}-${name}`,
      email: `${run}-${name}@test.invalid`,
      authProvider: 'local',
      role: UserRole.EDITOR,
    });
    return actor.id;
  }
  /** Unique target space/doc; deletion is separately applied by the caller. */
  async function document(creatorId: string) {
    const space = await ds.getRepository(E.DocSpace).save({
      name: `${run}-${spaceIds.length}`,
      slug: `${run}-${spaceIds.length}`,
      creatorId,
      settings: { visibility: Visibility.PRIVATE },
    });
    spaceIds.push(space.id);
    const doc = await ds
      .getRepository(E.Doc)
      .save({ spaceId: space.id, path: 'target.md', title: 'target', createdBy: creatorId });
    docIds.push(doc.id);
    return { space, doc };
  }
  /** Fresh persisted Task prevents a prior report status from affecting another matrix row. */
  async function task() {
    const row = await ds.getRepository(E.Task).save({
      listId,
      title: `${run}-${taskIds.length}`,
      status: TaskStatus.BACKLOG,
      position: taskIds.length,
    });
    taskIds.push(row.id);
    return row;
  }
  /** Send through the real controller and JWT guard, without forging request actors. */
  function authed(req: request.Test, token = ownerToken) {
    return req.set('Authorization', `Bearer ${token}`);
  }

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      ...DB_CONFIG,
      entities: Object.values(E).filter((e) => typeof e === 'function'),
      synchronize: false,
      namingStrategy: new SnakeNamingStrategy(),
    });
    try {
      await ds.initialize();
    } catch (err) {
      // 本套件只会在门探测为「可用」时才收集执行（见 describeDb）；走到这里说明探测之后
      // 库被摘掉/换了目标——保留原始错误并补上本套件视角，避免退化成一句裸 ECONNREFUSED。
      throw new Error(
        `[task-doc-privacy] 门探测为可用，本套件连接 ${dbTargetOf(DB_CONFIG)} 却失败：${(err as Error).message}`,
      );
    }
    ownerId = await human('owner');
    strangerId = await human('stranger');
    const proxy = new OwnerProxyService(ds.getRepository(E.Agent));
    const boardPolicy = new BoardPolicy(ds.getRepository(E.BoardMember), proxy);
    const taskPolicy = new TaskPolicy(ds.getRepository(E.BoardList), boardPolicy, proxy);
    const docPolicy = new DocSpacePolicy(ds.getRepository(E.DocSpaceMember), proxy);
    const permission = new PermissionService(
      {} as never,
      boardPolicy,
      docPolicy,
      taskPolicy,
      {} as never,
    );
    const profiles = new ActorProfileService(
      ds.getRepository(E.Actor),
      ds.getRepository(E.Agent),
      ds.getRepository(E.User),
    );
    const service = new TaskService(
      ds.getRepository(E.Task),
      ds.getRepository(E.TaskComment),
      ds.getRepository(E.TaskActivity),
      ds.getRepository(E.BoardList),
      ds.getRepository(E.Board),
      ds.getRepository(E.TaskDependency),
      ds.getRepository(E.Agent),
      ds.getRepository(E.User),
      ds.getRepository(E.Actor),
      events as never,
      { getAccessibleBoardIds: async () => null } as never,
      new ResourceValidator(),
      ds,
      ds.getRepository(E.TaskDocLink),
      ds.getRepository(E.Doc),
      ds.getRepository(E.DocSpace),
      docPolicy,
      profiles,
      audit as never,
      permission,
    );
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ jwt: { secret: SECRET } })],
        }),
        JwtModule.register({ secret: SECRET }),
      ],
      controllers: [TaskController],
      providers: [
        { provide: getRepositoryToken(E.Topic), useValue: ds.getRepository(E.Topic) },
        { provide: TaskService, useValue: service },
        { provide: TaskDependencyService, useValue: {} },
        { provide: MilestoneService, useValue: {} },
        { provide: PermissionService, useValue: permission },
        { provide: AuditService, useValue: audit },
        { provide: getRepositoryToken(E.User), useValue: ds.getRepository(E.User) },
        {
          provide: ApiKeyAuthService,
          useValue: new ApiKeyAuthService(ds.getRepository(E.ApiKey), ds.getRepository(E.Agent)),
        },
        JwtOrApiKeyGuard,
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalInterceptors(new ResponseInterceptor(app.get(Reflector)));
    await app.init();
    jwt = app.get(JwtService);
    ownerToken = jwt.sign({ sub: ownerId, role: UserRole.EDITOR });
    strangerToken = jwt.sign({ sub: strangerId, role: UserRole.EDITOR });
    const board = await ds
      .getRepository(E.Board)
      .save({ name: run, creatorId: ownerId, settings: { visibility: Visibility.PRIVATE } });
    boardId = board.id;
    const list = await ds
      .getRepository(E.BoardList)
      .save({ boardId, name: 'Tasks', position: 0, mappedStatus: null });
    listId = list.id;
    targets.visible = (await document(ownerId)).doc.id;
    targets.hidden = (await document(strangerId)).doc.id;
    targets.deleted = (await document(ownerId)).doc.id;
    await ds.getRepository(E.Doc).softDelete(targets.deleted);
    const parent = await document(ownerId);
    targets.deletedParent = parent.doc.id;
    await ds.getRepository(E.DocSpace).softDelete(parent.space.id);
    targets.missing = randomUUID();
  }, 30000);
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (ds?.isInitialized) {
        if (taskIds.length) {
          await ds.getRepository(E.TaskDocLink).delete({ taskId: In(taskIds) });
          await ds.getRepository(E.TaskComment).delete({ taskId: In(taskIds) });
          await ds.getRepository(E.TaskActivity).delete({ taskId: In(taskIds) });
          await ds.getRepository(E.Task).delete(taskIds);
        }
        if (listId) await ds.getRepository(E.BoardList).delete(listId);
        if (boardId) await ds.getRepository(E.Board).delete(boardId);
        if (docIds.length) await ds.getRepository(E.Doc).delete(docIds);
        if (spaceIds.length) await ds.getRepository(E.DocSpace).delete(spaceIds);
        if (actorIds.length) {
          await ds.getRepository(E.User).delete(actorIds);
          await ds.getRepository(E.Actor).delete(actorIds);
        }
      }
    } finally {
      if (ds?.isInitialized) await ds.destroy();
    }
  }, 30000);
  it.each(['hidden', 'deleted', 'deletedParent', 'missing'])(
    'add-link %s is canonical Doc404 and persists no link',
    async (state) => {
      const row = await task();
      const response = await authed(request(app.getHttpServer()).post(`/tasks/${row.id}/doc-links`))
        .send({ docId: targets[state] })
        .expect(404);
      expect(response.body).toMatchObject({
        code: ErrorCode.DOC_NOT_FOUND,
        message: 'Document not found',
        data: null,
      });
      expect(await ds.getRepository(E.TaskDocLink).count({ where: { taskId: row.id } })).toBe(0);
    },
  );
  it('task write denial precedes any doc lookup for add-link and report', async () => {
    const row = await task();
    const lookup = jest.spyOn(ds.getRepository(E.Doc), 'createQueryBuilder');
    try {
      await authed(request(app.getHttpServer()).post(`/tasks/${row.id}/doc-links`), strangerToken)
        .send({ docId: targets.visible })
        .expect(403);
      await authed(request(app.getHttpServer()).post(`/tasks/${row.id}/report`), strangerToken)
        .send({ status: TaskStatus.DONE, comment: 'denied', docIds: [targets.visible] })
        .expect(403);
      expect(lookup).not.toHaveBeenCalled();
      expect(await ds.getRepository(E.TaskComment).count({ where: { taskId: row.id } })).toBe(0);
      expect((await ds.getRepository(E.Task).findOneByOrFail({ id: row.id })).status).toBe(
        TaskStatus.BACKLOG,
      );
    } finally {
      lookup.mockRestore();
    }
  });
  it('mixed report persists comment/status and visible link, embeds hidden404, and duplicate visible link is idempotent', async () => {
    const row = await task();
    await authed(request(app.getHttpServer()).post(`/tasks/${row.id}/doc-links`))
      .send({ docId: targets.visible })
      .expect(201);
    const response = await authed(request(app.getHttpServer()).post(`/tasks/${row.id}/report`))
      .send({
        status: TaskStatus.DONE,
        comment: 'privacy report completed',
        docIds: [targets.visible, targets.hidden],
      })
      .expect(201);
    expect(response.body.data.docLinks).toEqual({
      succeeded: [targets.visible],
      failed: [
        {
          docId: targets.hidden,
          status: 404,
          code: ErrorCode.DOC_NOT_FOUND,
          error: 'Document not found',
        },
      ],
    });
    expect((await ds.getRepository(E.Task).findOneByOrFail({ id: row.id })).status).toBe(
      TaskStatus.DONE,
    );
    expect(await ds.getRepository(E.TaskComment).find({ where: { taskId: row.id } })).toEqual([
      expect.objectContaining({ content: 'privacy report completed' }),
    ]);
    expect(await ds.getRepository(E.TaskDocLink).find({ where: { taskId: row.id } })).toEqual([
      expect.objectContaining({ docId: targets.visible }),
    ]);
    await authed(request(app.getHttpServer()).post(`/tasks/${row.id}/doc-links`))
      .send({ docId: targets.visible })
      .expect(201);
    expect(
      await ds
        .getRepository(E.TaskDocLink)
        .count({ where: { taskId: row.id, docId: targets.visible } }),
    ).toBe(1);
  });
  it('removing a pre-existing hidden document association needs only task write access', async () => {
    const row = await task();
    await ds
      .getRepository(E.TaskDocLink)
      .save({ taskId: row.id, docId: targets.hidden, createdBy: ownerId });
    await authed(
      request(app.getHttpServer()).delete(`/tasks/${row.id}/doc-links/${targets.hidden}`),
    ).expect(200);
    expect(await ds.getRepository(E.TaskDocLink).count({ where: { taskId: row.id } })).toBe(0);
  });
});
