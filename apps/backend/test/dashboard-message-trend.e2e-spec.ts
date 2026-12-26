import { randomUUID } from 'node:crypto';
import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryRunner } from 'typeorm';
import request from 'supertest';
import { ErrorCode, type DashboardMessageTrend } from '@agent-chamber/shared';
import { DB_CONFIG } from './db-config';
import { describeDb } from './require-db.guard';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { User, Agent, Topic, Task, Message, Board, DocSpace, Doc } from '../src/database/entities';
import { DashboardController } from '../src/modules/dashboard/dashboard.controller';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';

/** 真表和真实守卫。全部样本及 SELECT 均通过同一事务的 manager，结束后回滚。
 * 固定遥远的 UTC 区间只用于隔离其他测试/开发数据，不清表，也不修改全局系统时间。 */
describeDb('Dashboard message trend (HTTP + PostgreSQL)', () => {
  let app: INestApplication;
  let source: DataSource;
  let runner: QueryRunner;
  const now = '2400-05-10T18:30:00.000Z';
  const human = randomUUID(),
    agent = randomUUID(),
    system = randomUUID();
  const a = randomUUID(),
    b = randomUUID(),
    c = randomUUID(),
    deleted = randomUUID();
  const url = '/dashboard/message-trend';

  beforeAll(async () => {
    source = await new DataSource({ type: 'postgres', ...DB_CONFIG }).initialize();
    runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query("SET LOCAL TIME ZONE 'Pacific/Auckland'");
    await runner.query(
      "INSERT INTO actors (id,type,deleted_at) VALUES ($1,'human',NULL),($2,'agent',now()),($3,'system',NULL)",
      [human, agent, system],
    );
    for (const id of [a, b, c, deleted]) {
      await runner.query(
        'INSERT INTO topics (id,title,creator_id,deleted_at) VALUES ($1,$2,$3,$4)',
        [id, 'Trend E2E', human, id === deleted ? new Date() : null],
      );
    }
    const rows = [
      [a, human, 'chat', '04T00:00:00'],
      [a, human, 'task', '09T19:00:00'],
      [a, agent, 'proposal', '10T03:00:00'],
      [a, human, 'chat', '10T18:29:59'],
      [b, agent, 'chat', '05T01:00:00'],
      [b, human, 'chat', '06T02:00:00'],
      [c, agent, 'chat', '10T18:00:00'],
      [c, human, 'chat', '10T18:30:00'], // asOf 本身不在半开区间中
      [a, agent, 'chat', '03T23:59:59'], // 上一周末尾
      [c, human, 'thinking', '10T16:00:00'],
      [c, human, 'system', '10T16:00:00'],
      [c, system, 'chat', '10T17:00:00'],
      [deleted, human, 'chat', '10T17:00:00'],
      [deleted, agent, 'chat', '10T17:00:00'],
    ];
    for (const [topic, sender, type, time] of rows) {
      await runner.query(
        'INSERT INTO messages (topic_id,sender_id,type,content,created_at) VALUES ($1,$2,$3,$4,$5)',
        [topic, sender, type, 'test', `2400-05-${time}Z`],
      );
    }
    await runner.query(
      "INSERT INTO messages (topic_id,sender_id,type,content,created_at,deleted_at) VALUES ($1,$2,'chat','deleted',$3,now())",
      [c, human, '2400-05-10T15:00:00Z'],
    );
    const module = await Test.createTestingModule({
      controllers: [DashboardController],
      providers: [
        DashboardService,
        ...[User, Agent, Topic, Task, Message, Board, DocSpace, Doc].map((entity) => ({
          provide: getRepositoryToken(entity),
          useValue: { manager: runner.manager },
        })),
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          const req = ctx.switchToHttp().getRequest();
          const role = req.headers['test-role'];
          if (!role) throw new UnauthorizedException();
          if (role === 'agent') req.agent = { id: agent };
          else req.user = { role };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(Date.parse(now)));
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await app?.close();
    if (runner?.isTransactionActive) await runner.rollbackTransaction();
    if (runner && !runner.isReleased) await runner.release();
    if (source?.isInitialized) await source.destroy();
  });

  async function read(query = ''): Promise<DashboardMessageTrend> {
    const { body } = await request(app.getHttpServer())
      .get(url + query)
      .set('test-role', 'admin')
      .expect(200);
    return body;
  }

  it('counts visible discussion by UTC day and deduplicates mixed topics over the full window', async () => {
    const data = await read();
    expect(data).toMatchObject({
      window: '7d',
      offset: 0,
      from: '2400-05-04T00:00:00.000Z',
      to: '2400-05-11T00:00:00.000Z',
      asOf: now,
      mixedTopicCount: 2,
    });
    expect(data.buckets.map((bucket) => [bucket.human, bucket.agent])).toEqual([
      [1, 0],
      [0, 1],
      [1, 0],
      [0, 0],
      [0, 0],
      [1, 0],
      [1, 2],
    ]);
    const previous = await read('?window=7d&offset=1');
    expect(previous.to).toBe(data.from);
    expect(previous.mixedTopicCount).toBe(0);
    expect(previous.buckets[6].agent).toBe(1);
  });

  it('returns 24 dense UTC hours, independent mixed count, exclusive asOf and an empty earlier window', async () => {
    const day = await read('?window=24h&offset=0');
    expect(day.buckets).toHaveLength(24);
    expect(day.from).toBe('2400-05-09T19:00:00.000Z');
    expect(day.buckets[0]).toMatchObject({ start: day.from, human: 1, agent: 0 });
    expect(day.buckets[23]).toMatchObject({ human: 1, agent: 1 });
    expect(day.buckets.reduce((sum, row) => sum + row.human + row.agent, 0)).toBe(4);
    expect(day.mixedTopicCount).toBe(1);
    const empty = await read('?window=24h&offset=1');
    expect(empty.to).toBe(day.from);
    expect(empty.buckets).toHaveLength(24);
    expect(empty.buckets.every((row) => row.human === 0 && row.agent === 0)).toBe(true);
    expect(empty.mixedTopicCount).toBe(0);
  });

  it.each([
    'window=3d',
    'offset=-1',
    'offset=521',
    'offset=1.5',
    'offset=',
    'offset=1e2',
    'offset=1&offset=2',
    'before=future',
  ])('validates %s', async (query) => {
    await request(app.getHttpServer())
      .get(url + '?' + query)
      .set('test-role', 'admin')
      .expect(400);
  });
  it('requires authenticated admin access', async () => {
    await request(app.getHttpServer()).get(url).expect(401);
    for (const role of ['editor', 'agent']) {
      const res = await request(app.getHttpServer()).get(url).set('test-role', role).expect(403);
      expect(res.body.code).toBe(ErrorCode.PERMISSION_DENIED);
    }
  });
});
