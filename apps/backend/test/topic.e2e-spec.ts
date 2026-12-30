import request = require('supertest');
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createTestingApp } from './test-setup';
import { ActorType, ErrorCode, SYSTEM_ACTOR_ID } from '@agent-chamber/shared';

describe('TopicController (e2e)', () => {
  let app: INestApplication;
  let mockRepos: Record<string, any>;
  let authToken: string;

  beforeEach(async () => {
    ({ app, mockRepos } = await createTestingApp());

    const jwtService = app.get(JwtService);
    authToken = jwtService.sign({
      sub: '00000000-0000-4000-8000-000000000005',
      email: 'test@example.com',
      role: 'observer',
    });

    // Support JwtStrategy validation for every request (Actor unified model)
    mockRepos.User.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000005',
      email: 'test@example.com',
      role: 'observer',
      status: 'active',
      deletedAt: null,
      actor: { status: 'active' },
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /topics - success', async () => {
    // AccessQueryService 会多次调用 createQueryBuilder 计算白名单，再进入 Service 主查询。
    // 提供一个支持完整链式调用的 mock，白名单查询返回空数组，最终返回空分页。
    mockRepos.Topic.createQueryBuilder.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      setParameter: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    });

    return request(app.getHttpServer())
      .get('/topics')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('items');
        expect(res.body.data).toHaveProperty('total', 0);
      });
  });

  it('GET /topics?mine=true - success（v1.70：mine 参数经 ValidationPipe 绑定为 boolean，缺省行为不变）', async () => {
    // mine=true 走 AccessQueryService.getMyTopicIds（creator+participant 去 open 源）。
    // mock 白名单返回空数组 → 空分页（证明参数被接受、管线不 500、响应契约不变）。
    mockRepos.Topic.createQueryBuilder.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      setParameter: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    });

    return request(app.getHttpServer())
      .get('/topics?mine=true')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('items');
        expect(res.body.data).toHaveProperty('total', 0);
      });
  });

  it('GET /topics?mine=oops - 400（非布尔值被 @IsBoolean 拒绝，不静默当 false）', async () => {
    return request(app.getHttpServer())
      .get('/topics?mine=oops')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(400);
  });

  it('POST /topics - success', async () => {
    mockRepos.Topic.create.mockReturnValue({ title: 'Test Topic' });
    mockRepos.Topic.save.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
    });
    mockRepos.TopicParticipant.create.mockReturnValue({});
    mockRepos.TopicParticipant.save.mockResolvedValue({});

    return request(app.getHttpServer())
      .post('/topics')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ title: 'Test Topic', description: 'A test topic' })
      .expect(201)
      .expect((res: any) => {
        // ResponseInterceptor reads statusCode before NestJS sets the default 201 for POST
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('id', '00000000-0000-4000-8000-000000000001');
      });
  });

  it('GET /topics/:id - success', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    return request(app.getHttpServer())
      .get('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('id', '00000000-0000-4000-8000-000000000001');
      });
  });

  it('GET /topics/:id - not found (404)', async () => {
    mockRepos.Topic.findOne.mockResolvedValue(null);

    return request(app.getHttpServer())
      .get('/topics/00000000-0000-0000-0000-000000000999')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(404)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.TOPIC_NOT_FOUND);
        expect(res.body.message).toContain('Topic not found');
      });
  });

  it.each([
    ['creator', '00000000-0000-4000-8000-000000000005', 400, ErrorCode.VALIDATION_ERROR],
    ['non-creator', '00000000-0000-4000-8000-000000000009', 403, ErrorCode.PERMISSION_DENIED],
  ] as const)(
    'PATCH /topics/:id rejects explicit null status from %s without a partial title change',
    async (_role, creatorId, status, code) => {
      const id = '00000000-0000-4000-8000-000000000001';
      mockRepos.Topic.findOne.mockResolvedValue({
        id,
        creatorId,
        status: 'active',
        title: 'before',
      });
      mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);
      const res = await request(app.getHttpServer())
        .patch('/topics/' + id)
        .set('Authorization', 'Bearer ' + authToken)
        .send({ title: 'after', status: null })
        .expect(status);
      expect(res.body.code).toBe(code);
      expect(mockRepos.Topic.save).not.toHaveBeenCalled();
    },
  );

  it('PATCH /topics/:id - success', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Old Title',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });
    mockRepos.Topic.save.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'New Title',
      status: 'active',
    });

    return request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ title: 'New Title' })
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('title', 'New Title');
      });
  });

  it('DELETE /topics/:id - success', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });
    mockRepos.Topic.softRemove.mockResolvedValue({});

    return request(app.getHttpServer())
      .delete('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toBe(true);
      });
  });

  it('GET /topics/:id/messages - success', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    const mockMsg1 = {
      id: 'msg-1',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'Hello',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:00Z'),
    };
    const mockMsg2 = {
      id: 'msg-2',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'World',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:01:00Z'),
    };

    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[mockMsg2, mockMsg1], 2]),
    });

    mockRepos.Actor.find.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000005',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
    ]);
    // 统一批 A1：公共解析服务（actor-profile.service）改走 createQueryBuilder withDeleted 路径
    mockRepos.Actor.createQueryBuilder.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      withDeleted: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([
        {
          id: '00000000-0000-4000-8000-000000000005',
          type: 'human',
          displayName: 'Test User',
          avatarUrl: null,
          deletedAt: null,
        },
      ]),
    });
    mockRepos.User.findBy.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000005', displayName: 'Test User', avatarUrl: null },
    ]);
    mockRepos.Agent.findBy.mockResolvedValue([]);

    return request(app.getHttpServer())
      .get('/topics/00000000-0000-4000-8000-000000000001/messages')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('messages');
        expect(res.body.data.messages).toHaveLength(2);
        // DESC + reverse → 正序 [msg-1, msg-2]
        expect(res.body.data.messages[0]).toHaveProperty('id', 'msg-1');
        expect(res.body.data.messages[0]).toHaveProperty('senderName', 'Test User');
        expect(res.body.data.messages[1]).toHaveProperty('id', 'msg-2');
      });
  });

  it('GET /topics/:id/messages?start=:msgId&limit=1 - returns start message', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    const startMsg = {
      id: '00000000-0000-4000-8000-000000000010',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'Start message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:02Z'),
    };
    mockRepos.Message.findOne.mockResolvedValue(startMsg);

    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[startMsg], 1]),
    });

    mockRepos.Actor.find.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000005',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
    ]);
    mockRepos.User.findBy.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000005', displayName: 'Test User', avatarUrl: null },
    ]);
    mockRepos.Agent.findBy.mockResolvedValue([]);

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?start=00000000-0000-0000-0000-000000000010&limit=1',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data.messages).toHaveLength(1);
        expect(res.body.data.messages[0]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000010',
        );
      });
  });

  it('GET /topics/:id/messages?start=:msgId&limit=2 - returns start and next message', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    const startMsg = {
      id: '00000000-0000-4000-8000-000000000010',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'Start message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:02Z'),
    };
    const nextMsg = {
      id: '00000000-0000-4000-8000-000000000011',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'Next message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:03Z'),
    };
    mockRepos.Message.findOne.mockResolvedValue(startMsg);

    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[startMsg, nextMsg], 2]),
    });

    mockRepos.Actor.find.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000005',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
    ]);
    mockRepos.User.findBy.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000005', displayName: 'Test User', avatarUrl: null },
    ]);
    mockRepos.Agent.findBy.mockResolvedValue([]);

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?start=00000000-0000-0000-0000-000000000010&limit=2',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data.messages).toHaveLength(2);
        expect(res.body.data.messages[0]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000010',
        );
        expect(res.body.data.messages[1]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000011',
        );
      });
  });

  it('GET /topics/:id/messages?start=:msgId&after=:anotherId - returns 400', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?start=00000000-0000-0000-0000-000000000010&after=00000000-0000-4000-8000-000000000011',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(400)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.VALIDATION_ERROR);
      });
  });

  it('GET /topics/:id/messages?start=:nonexistentId - returns 404', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });
    mockRepos.Message.findOne.mockResolvedValue(null);

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?start=00000000-0000-4000-8000-000000000099&limit=1',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(404)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.TOPIC_MESSAGE_NOT_FOUND);
      });
  });

  it('GET /topics/:id/messages?end=:msgId&limit=1 - returns end message', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    const endMsg = {
      id: '00000000-0000-4000-8000-000000000020',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'End message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:02Z'),
    };
    mockRepos.Message.findOne.mockResolvedValue(endMsg);

    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[endMsg], 1]),
    });

    mockRepos.Actor.find.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000005',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
    ]);
    mockRepos.User.findBy.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000005', displayName: 'Test User', avatarUrl: null },
    ]);
    mockRepos.Agent.findBy.mockResolvedValue([]);

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?end=00000000-0000-0000-0000-000000000020&limit=1',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data.messages).toHaveLength(1);
        expect(res.body.data.messages[0]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000020',
        );
      });
  });

  it('GET /topics/:id/messages?end=:msgId&limit=2 - returns end and previous message', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    const endMsg = {
      id: '00000000-0000-4000-8000-000000000020',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'End message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:02Z'),
    };
    const prevMsg = {
      id: '00000000-0000-4000-8000-000000000019',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'Previous message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:01Z'),
    };
    mockRepos.Message.findOne.mockResolvedValue(endMsg);

    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[endMsg, prevMsg], 2]),
    });

    mockRepos.Actor.find.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000005',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
    ]);
    mockRepos.User.findBy.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000005', displayName: 'Test User', avatarUrl: null },
    ]);
    mockRepos.Agent.findBy.mockResolvedValue([]);

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?end=00000000-0000-0000-0000-000000000020&limit=2',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data.messages).toHaveLength(2);
        expect(res.body.data.messages[0]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000019',
        );
        expect(res.body.data.messages[1]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000020',
        );
      });
  });

  it('GET /topics/:id/messages?start=:startId&end=:endId - returns closed interval', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    const startMsg = {
      id: '00000000-0000-4000-8000-000000000010',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'Start message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:02Z'),
    };
    const endMsg = {
      id: '00000000-0000-4000-8000-000000000020',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'End message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:04Z'),
    };
    const middleMsg = {
      id: '00000000-0000-4000-8000-000000000015',
      topicId: '00000000-0000-4000-8000-000000000001',
      senderId: '00000000-0000-4000-8000-000000000005',
      senderType: 'human',
      content: 'Middle message',
      replyToId: null,
      createdAt: new Date('2024-01-01T00:00:03Z'),
    };
    mockRepos.Message.query.mockResolvedValueOnce([{ reversed: false }]);

    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[startMsg, middleMsg, endMsg], 3]),
    });

    mockRepos.Actor.find.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000005',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
    ]);
    mockRepos.User.findBy.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000005', displayName: 'Test User', avatarUrl: null },
    ]);
    mockRepos.Agent.findBy.mockResolvedValue([]);

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?start=00000000-0000-0000-0000-000000000010&end=00000000-0000-0000-0000-000000000020&limit=10',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data.messages).toHaveLength(3);
        expect(res.body.data.messages[0]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000010',
        );
        expect(res.body.data.messages[2]).toHaveProperty(
          'id',
          '00000000-0000-4000-8000-000000000020',
        );
      });
  });

  it('GET /topics/:id/messages?end=:nonexistentId - returns 404', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });
    mockRepos.Message.findOne.mockResolvedValue(null);

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?end=00000000-0000-4000-8000-000000000099&limit=1',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(404)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.TOPIC_MESSAGE_NOT_FOUND);
      });
  });

  it('GET /topics/:id/messages?end=:msgId&before=:anotherId - returns 400', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    return request(app.getHttpServer())
      .get(
        '/topics/00000000-0000-4000-8000-000000000001/messages?end=00000000-0000-0000-0000-000000000020&before=00000000-0000-4000-8000-000000000019',
      )
      .set('Authorization', `Bearer ${authToken}`)
      .expect(400)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.VALIDATION_ERROR);
      });
  });

  it('POST /topics/:id/messages - success', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });
    mockRepos.Message.create.mockReturnValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      content: 'Hello',
    });
    mockRepos.Message.save.mockResolvedValue({
      id: 'msg-1',
      topicId: '00000000-0000-4000-8000-000000000001',
      content: 'Hello',
    });

    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/messages')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ content: 'Hello' })
      .expect(201)
      .expect((res: any) => {
        // ResponseInterceptor reads statusCode before NestJS sets the default 201 for POST
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('id', 'msg-1');
      });
  });

  it('POST /topics/:id/messages - failure when topic is closed (400)', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'closed',
    });

    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/messages')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ content: 'Hello' })
      .expect(400)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.TOPIC_CLOSED);
        expect(res.body.message).toContain('Topic is closed');
      });
  });

  // ==================== Batch E3：已读游标（human JWT 路径） ====================

  it('GET /topics/:id/messages/unread - 增量消息形状 + hasMore', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
      messageCount: 10,
    });

    mockRepos.TopicParticipant.findOne.mockResolvedValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      lastReadMessageId: 'msg-5',
    });

    mockRepos.Message.findOne.mockResolvedValue({
      id: 'msg-5',
      createdAt: new Date('2024-01-01T10:00:00Z'),
    });

    const unreadMsg1 = {
      id: 'msg-6',
      topicId: '00000000-0000-4000-8000-000000000001',
      // 他人（≠ 请求者 ...005）发送：v1.85 未读语义下自发消息不计未读，
      // 夹具若把 self 消息摆成未读形态，等于把已废语义固化为期望形态
      senderId: '00000000-0000-4000-8000-000000000006',
      senderType: 'human',
      content: 'unread-1',
      replyToId: null,
      type: 'chat',
      createdAt: new Date('2024-01-01T11:00:00Z'),
    };
    const unreadMsg2 = { ...unreadMsg1, id: 'msg-7', content: 'unread-2' };

    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(3),
      getMany: jest.fn().mockResolvedValue([unreadMsg1, unreadMsg2]),
    });

    mockRepos.Actor.find.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000005',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
      {
        id: '00000000-0000-4000-8000-000000000006',
        type: 'human',
        displayName: 'Test User',
        avatarUrl: null,
      },
    ]);
    // 统一批 A1：公共解析服务（actor-profile.service）改走 createQueryBuilder withDeleted 路径
    mockRepos.Actor.createQueryBuilder.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      withDeleted: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([
        {
          id: '00000000-0000-4000-8000-000000000005',
          type: 'human',
          displayName: 'Test User',
          avatarUrl: null,
          deletedAt: null,
        },
        // 未读消息发送者（≠ 请求者 ...005）：profile 解析出真名，senderName 断言不随夹具改动
        {
          id: '00000000-0000-4000-8000-000000000006',
          type: 'human',
          displayName: 'Test User',
          avatarUrl: null,
          deletedAt: null,
        },
      ]),
    });
    mockRepos.User.findBy.mockResolvedValue([
      { id: '00000000-0000-4000-8000-000000000005', displayName: 'Test User', avatarUrl: null },
    ]);
    mockRepos.Agent.findBy.mockResolvedValue([]);

    return request(app.getHttpServer())
      .get('/topics/00000000-0000-4000-8000-000000000001/messages/unread?limit=20')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        const data = res.body.data;
        expect(data.topicId).toBe('00000000-0000-4000-8000-000000000001');
        expect(data.unreadCount).toBe(3);
        expect(data.lastReadMessageId).toBe('msg-5');
        expect(data.messages).toHaveLength(2);
        expect(data.messages[0]).toHaveProperty('senderName', 'Test User');
        expect(data.hasMore).toBe(true); // 3 unread > 2 returned
      });
  });

  it('GET /topics/:id/messages/unread?limit=51 - 超过上限返回 400', async () => {
    return request(app.getHttpServer())
      .get('/topics/00000000-0000-4000-8000-000000000001/messages/unread?limit=51')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(400);
  });

  // ==================== v1.96.0-dev D5：PATCH notification-settings ====================

  it('PATCH /topics/:id/notification-settings - 未知键 mute → 400（forbidNonWhitelisted，mute 未接线）', async () => {
    return request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001/notification-settings')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ mentionsOnly: true, mute: true })
      .expect(400);
  });

  it('PATCH /topics/:id/notification-settings - 缺 mentionsOnly / 字符串 true → 400（必填布尔，边界层拦截）', async () => {
    const url = '/topics/00000000-0000-4000-8000-000000000001/notification-settings';
    await request(app.getHttpServer())
      .patch(url)
      .set('Authorization', `Bearer ${authToken}`)
      .send({})
      .expect(400);
    await request(app.getHttpServer())
      .patch(url)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ mentionsOnly: 'true' })
      .expect(400);
  });

  it('PATCH /topics/:id/notification-settings - OPEN 话题 + 非参与者 → 403 + AGENT_NOT_IN_TOPIC(1006)', async () => {
    // 可见性分岔（D5）：OPEN 话题存在性不是秘密 → 明说"你不是成员"，message 指向 join
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Open Topic',
      settings: { visibility: 'open' },
      status: 'active',
      creatorId: '00000000-0000-4000-8000-0000000000aa',
      creatorType: 'agent',
    });
    // 非参与者：无参与行（hasTopicAccess=false；OPEN read 仍然放行 → 落到 service 领域校验）
    mockRepos.TopicParticipant.findOne.mockResolvedValue(null);
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);

    return request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001/notification-settings')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ mentionsOnly: true })
      .expect(403)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.AGENT_NOT_IN_TOPIC);
        expect(res.body.code).toBe(1006);
        expect(String(res.body.message)).toContain('POST /topics/:id/join');
        // 非参与者路径绝不写库
        expect(mockRepos.TopicParticipant.query).not.toHaveBeenCalled();
      });
  });

  it('PATCH /topics/:id/notification-settings - PRIVATE 话题 + 非参与者 → 404 + TOPIC_NOT_FOUND(2000)', async () => {
    // 安全隐没（D5）：PRIVATE 话题对非成员不泄露存在性；HTTP 路径上由权限层
    // （ensureCan(read) → 404/2000）先命中，状态码/错误码与 service 侧契约一致
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Agent Private Topic',
      creatorId: '00000000-0000-4000-8000-0000000000aa',
      creatorType: 'agent',
      settings: { visibility: 'private' },
      status: 'active',
    });
    mockRepos.TopicParticipant.findOne.mockResolvedValue(null);
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);

    return request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001/notification-settings')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ mentionsOnly: true })
      .expect(404)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.TOPIC_NOT_FOUND);
        expect(res.body.code).toBe(2000);
        expect(mockRepos.TopicParticipant.query).not.toHaveBeenCalled();
      });
  });

  it('PATCH /topics/:id/notification-settings - 合法 body 走到业务层（键名读回 mentionsOnly）', async () => {
    // 业务路径的完整断言在 unread-cursor.e2e-spec.ts（真 PG）；此处只锁 HTTP 线缆：
    // 路由注册 + 校验放行 + 响应形状 { topicId, mentionsOnly }
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'T',
      settings: {},
      status: 'active',
      creatorId: '00000000-0000-4000-8000-000000000005',
    });
    const row = {
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      status: 'active',
      role: 'member',
      notificationSettings: { mute: false, mentions_only: false },
      lastReadMessageId: null,
    };
    const updated = { ...row, notificationSettings: { mute: false, mentions_only: true } };
    mockRepos.TopicParticipant.findOne
      .mockResolvedValueOnce(row) // 前置条件
      .mockResolvedValueOnce(updated) // 写后读回
      .mockResolvedValue(updated); // resolveUnreadContext
    mockRepos.TopicParticipant.query.mockResolvedValue(undefined);
    mockRepos.Message.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(0),
    });

    const res = await request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001/notification-settings')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ mentionsOnly: true })
      .expect(200);

    expect(res.body.data.mentionsOnly).toBe(true);
    expect(res.body.data.topicId).toBe('00000000-0000-4000-8000-000000000001');
    // 模式 true → hiddenUnreadCount 恒附（0 − 0 = 0，键在但值为 0）
    expect(res.body.data.hiddenUnreadCount).toBe(0);
    // 写走 SQL 侧 jsonb 合并（键名常量插值 + 值绑定）
    const [sql, params] = mockRepos.TopicParticipant.query.mock.calls[0];
    expect(sql).toContain("jsonb_build_object('mentions_only', $3::boolean)");
    expect(params).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000005',
      true,
    ]);
  });

  it('POST /topics/:id/read - 防回退：目标更旧 → advanced=false 且游标不动', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    // findOne: target 校验（旧消息 10:00）
    mockRepos.Message.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000010',
      createdAt: new Date('2024-01-01T10:00:00Z'),
    });

    // DB 内行值比较：新目标更旧 → newer=false
    mockRepos.Message.query.mockResolvedValue([{ newer: false }]);

    mockRepos.TopicParticipant.findOne.mockResolvedValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      lastReadMessageId: 'msg-99',
    });

    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/read')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ messageId: '00000000-0000-4000-8000-000000000010' })
      .expect(201)
      .expect((res: any) => {
        expect(res.body.data.advanced).toBe(false);
        expect(res.body.data.lastReadMessageId).toBe('msg-99'); // 游标不动
        expect(mockRepos.TopicParticipant.save).not.toHaveBeenCalled();
      });
  });

  it('POST /topics/:id/read - 推进：目标更新 → advanced=true 且写库', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Test Topic',
      creatorId: '00000000-0000-4000-8000-000000000005',
      creatorType: 'human',
      settings: { visibility: 'open' },
      status: 'active',
    });

    // findOne: target 校验（新消息 14:00）
    mockRepos.Message.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000020',
      createdAt: new Date('2024-01-01T14:00:00Z'),
    });

    // DB 内行值比较：新目标更新 → newer=true
    mockRepos.Message.query.mockResolvedValue([{ newer: true }]);

    const existingParticipant = {
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      lastReadMessageId: 'msg-99',
      role: 'owner',
    };
    mockRepos.TopicParticipant.findOne.mockResolvedValue(existingParticipant);
    mockRepos.TopicParticipant.update.mockResolvedValue({ affected: 1 });

    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/read')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ messageId: '00000000-0000-4000-8000-000000000020' })
      .expect(201)
      .expect((res: any) => {
        expect(res.body.data.advanced).toBe(true);
        expect(res.body.data.lastReadMessageId).toBe('00000000-0000-4000-8000-000000000020');
        // D9（v1.96.0-dev）：既有行分支从整行 save() 改**定点 update()**——载荷只含
        // lastReadMessageId，结构上不可能回写 notification_settings / role / joinedAt。
        // 旧断言 `save` 已废（整行 save 会把并发的设置写入静默翻回）。
        expect(mockRepos.TopicParticipant.update).toHaveBeenCalledWith(
          {
            topicId: '00000000-0000-4000-8000-000000000001',
            participantId: '00000000-0000-4000-8000-000000000005',
          },
          { lastReadMessageId: '00000000-0000-4000-8000-000000000020' },
        );
        expect(Object.keys(mockRepos.TopicParticipant.update.mock.calls[0][1])).toEqual([
          'lastReadMessageId',
        ]);
        expect(mockRepos.TopicParticipant.save).not.toHaveBeenCalled();
        // upsert bug 守卫：role 不被降级（内存对象也不被就地改写）
        expect(existingParticipant.role).toBe('owner');
      });
  });

  // ==================== v1.37 owner 代理权限（agent 创建 → owner 人类全通） ====================

  const agentCreatorId = '00000000-0000-0000-0000-0000000000aa';
  const ownerHumanId = '00000000-0000-4000-8000-000000000005';

  it('GET /topics/:id - owner human can read agent-created private topic (owner proxy)', async () => {
    // 模拟 agent（API Key）创建的 private 话题
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(true);
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Agent Private Topic',
      creatorId: agentCreatorId,
      creatorType: 'agent',
      settings: { visibility: 'private' },
      status: 'active',
    });

    return request(app.getHttpServer())
      .get('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('creatorId', agentCreatorId);
        // owner 代理命中：确认查了 agents 表
        expect(mockRepos.Agent.exists).toHaveBeenCalledWith({
          where: { id: agentCreatorId, ownerId: ownerHumanId },
        });
      });
  });

  it('GET /topics/:id - non-owner human gets 404 for agent-created private topic', async () => {
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Agent Private Topic',
      creatorId: agentCreatorId,
      creatorType: 'agent',
      settings: { visibility: 'private' },
      status: 'active',
    });

    return request(app.getHttpServer())
      .get('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(404)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.TOPIC_NOT_FOUND);
      });
  });

  it('POST /topics/:id/messages - owner human can send to agent-created private topic (owner proxy)', async () => {
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(true);
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Agent Private Topic',
      creatorId: agentCreatorId,
      creatorType: 'agent',
      settings: { visibility: 'private' },
      status: 'active',
    });
    // 非参与者（owner 人类不在 participant 表，靠 owner 代理放行）
    mockRepos.TopicParticipant.findOne.mockResolvedValue(null);
    mockRepos.Message.create.mockReturnValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      content: 'Hello from owner',
    });
    mockRepos.Message.save.mockResolvedValue({
      id: 'msg-owner-1',
      topicId: '00000000-0000-4000-8000-000000000001',
      content: 'Hello from owner',
    });

    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/messages')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ content: 'Hello from owner' })
      .expect(201)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('id', 'msg-owner-1');
      });
  });

  it('POST /topics/:id/messages - non-owner human gets 404 sending to agent-created private topic (read gate first)', async () => {
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);
    mockRepos.Topic.findOne.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Agent Private Topic',
      creatorId: agentCreatorId,
      creatorType: 'agent',
      settings: { visibility: 'private' },
      status: 'active',
    });
    mockRepos.TopicParticipant.findOne.mockResolvedValue(null);

    // 非 owner：controller 的 read 门禁（ensureCan）先行拦截 → 404，不泄露存在性
    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/messages')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ content: 'Hello' })
      .expect(404)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.TOPIC_NOT_FOUND);
      });
  });

  // ==================== v1.46 TOPIC-PERM：editor 参与方 + 结构端点收口 ====================

  const otherCreatorTopic = () => ({
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Shared Topic',
    creatorId: '00000000-0000-4000-8000-000000000009', // 非当前用户
    creatorType: 'human',
    settings: { visibility: 'private' },
    status: 'active',
  });

  it('PATCH /topics/:id - editor 参与方（role=editor, status=active）改 description → 200 回读生效（D4）', async () => {
    mockRepos.Topic.findOne.mockResolvedValue(otherCreatorTopic());
    // TopicPolicy.write 自查 participant 行：editor + active → 放行（invited/active 语义）
    mockRepos.TopicParticipant.findOne.mockResolvedValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      role: 'editor',
      status: 'active',
    });
    mockRepos.Topic.save.mockResolvedValue({
      ...otherCreatorTopic(),
      description: 'Edited by editor',
    });

    return request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ description: 'Edited by editor' })
      .expect(200)
      .expect((res: any) => {
        expect(res.body.code).toBe(200);
        expect(res.body.data).toHaveProperty('description', 'Edited by editor');
      });
  });

  it('PATCH /topics/:id - editor 含结构字段 visibility → 整体 403，消息列出字段名（D3）', async () => {
    mockRepos.Topic.findOne.mockResolvedValue(otherCreatorTopic());
    mockRepos.TopicParticipant.findOne.mockResolvedValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      role: 'editor',
      status: 'active',
    });
    // 结构字段路径走 isCreatorOf → owner 代理查询（非 owner → false）
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);

    return request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ visibility: 'open' })
      .expect(403)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.PERMISSION_DENIED);
        expect(res.body.message).toContain('visibility');
      });
  });

  it('PATCH /topics/:id - member（非 editor）改 description → 403（write 未放宽给 member）', async () => {
    mockRepos.Topic.findOne.mockResolvedValue(otherCreatorTopic());
    mockRepos.TopicParticipant.findOne.mockResolvedValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      role: 'member',
      status: 'active',
    });
    // member 非 creator 级 → policy write 拒绝（不触发 ownerProxy；agent 非候选，兜底 mock）
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);

    return request(app.getHttpServer())
      .patch('/topics/00000000-0000-4000-8000-000000000001')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ description: 'Hijack attempt' })
      .expect(403)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.PERMISSION_DENIED);
      });
  });

  it('POST /topics/:id/close - editor → 403（结构端点收口 D2，editor 不能状态流转）', async () => {
    mockRepos.Topic.findOne.mockResolvedValue(otherCreatorTopic());
    mockRepos.TopicParticipant.findOne.mockResolvedValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      role: 'editor',
      status: 'active',
    });
    // 结构端点走 ensureCreatorOrAdmin → owner 代理查询（非 owner → false）
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);

    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/close')
      .set('Authorization', `Bearer ${authToken}`)
      .expect(403)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.PERMISSION_DENIED);
      });
  });

  const targetId = 'ab12cd34-0000-4000-8000-000000000003';
  function asCreatorWithTarget(type: ActorType) {
    mockRepos.Topic.findOne.mockResolvedValue({
      ...otherCreatorTopic(),
      creatorId: '00000000-0000-4000-8000-000000000005',
    });
    // 实际 ActorProfileService 通过 getMany 解析真实类型及软删状态。
    mockRepos.Actor.createQueryBuilder.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      withDeleted: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getMany: jest
        .fn()
        .mockResolvedValue([{ id: targetId, type, displayName: 'Target', deletedAt: null }]),
    });
  }

  const editorRequest = (action: 'add-editor' | 'remove-editor', body: object) =>
    request(app.getHttpServer())
      .post(`/topics/${otherCreatorTopic().id}/${action}`)
      .set('Authorization', `Bearer ${authToken}`)
      .send(body);

  it('POST add-editor - requireExisting 防止重建已撤销邀请，省略时兼容邀请 Agent', async () => {
    asCreatorWithTarget(ActorType.AGENT);
    mockRepos.TopicParticipant.findOne.mockResolvedValue(null);
    const conflict = await editorRequest('add-editor', {
      agentId: targetId,
      requireExisting: true,
    }).expect(409);
    expect(conflict.body.code).toBe(ErrorCode.RESOURCE_CONFLICT);
    expect(mockRepos.TopicParticipant.insert).not.toHaveBeenCalled();
    const created = await editorRequest('add-editor', { agentId: targetId }).expect(201);
    expect(created.body.code).toBe(200);
    expect(created.body.data.id).toBe(otherCreatorTopic().id);
    expect(mockRepos.TopicParticipant.insert).toHaveBeenCalledWith([
      expect.objectContaining({ participantId: targetId, role: 'editor', status: 'invited' }),
    ]);
  });

  it('POST remove-editor - creator 通过兼容键撤销人类编辑者，不走 Agent 表校验', async () => {
    asCreatorWithTarget(ActorType.HUMAN);
    mockRepos.TopicParticipant.findOne.mockResolvedValue({ role: 'editor', status: 'active' });
    await editorRequest('remove-editor', { agentId: targetId.toUpperCase() }).expect(201);
    expect(mockRepos.TopicParticipant.update).toHaveBeenCalledWith(
      { topicId: otherCreatorTopic().id, participantId: targetId },
      { role: 'member' },
    );
  });

  it('编辑者接口拒绝系统身份、伪造类型、非法 UUID 及非布尔前置条件', async () => {
    for (const action of ['add-editor', 'remove-editor'] as const) {
      await editorRequest(action, { agentId: SYSTEM_ACTOR_ID }).expect(400);
      await editorRequest(action, { agentId: 'bad' }).expect(400);
      await editorRequest(action, { agentId: targetId, participantType: 'agent' }).expect(400);
    }
    for (const requireExisting of [null, 'false', 0]) {
      await editorRequest('add-editor', { agentId: targetId, requireExisting }).expect(400);
    }
    await editorRequest('remove-editor', { agentId: targetId, requireExisting: true }).expect(400);
    expect(mockRepos.Topic.findOne).not.toHaveBeenCalled();
  });

  it('普通成员不能自提权或撤销他人角色，先鉴权再检查终态', async () => {
    mockRepos.Topic.findOne.mockResolvedValue({ ...otherCreatorTopic(), status: 'closed' });
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);
    await editorRequest('add-editor', { agentId: '00000000-0000-4000-8000-000000000005' }).expect(
      403,
    );
    await editorRequest('remove-editor', { agentId: targetId }).expect(403);
    expect(mockRepos.Actor.createQueryBuilder).not.toHaveBeenCalled();
    expect(mockRepos.TopicParticipant.update).not.toHaveBeenCalled();
  });

  it('POST /topics/:id/add-editor - editor（非 creator）→ 403（成员管理 creator-only）', async () => {
    mockRepos.Topic.findOne.mockResolvedValue(otherCreatorTopic());
    mockRepos.TopicParticipant.findOne.mockResolvedValue({
      topicId: '00000000-0000-4000-8000-000000000001',
      participantId: '00000000-0000-4000-8000-000000000005',
      role: 'editor',
      status: 'active',
    });
    // 成员管理走 ensureCreatorOrAdmin → owner 代理查询（非 owner → false）
    mockRepos.Agent.exists = jest.fn().mockResolvedValue(false);

    return request(app.getHttpServer())
      .post('/topics/00000000-0000-4000-8000-000000000001/add-editor')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ agentId: '00000000-0000-4000-8000-000000000003' })
      .expect(403)
      .expect((res: any) => {
        expect(res.body.code).toBe(ErrorCode.PERMISSION_DENIED);
      });
  });
});
