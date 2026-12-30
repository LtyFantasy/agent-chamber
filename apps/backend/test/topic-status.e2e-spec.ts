/** Real PostgreSQL contract for topic transitions, rollback, and post-commit events. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ValidationPipe } from '@nestjs/common';
import { AccessQueryService } from '../src/common/services/access-query.service';
import { TopicPolicy } from '../src/common/policies/topic.policy';
import { CreateTopicDto } from '../src/modules/topic/dto/create-topic.dto';
import { UpdateTopicDto } from '../src/modules/topic/dto/update-topic.dto';
import { IdempotencyRecord } from '../src/database/entities/idempotency-record.entity';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ActorType,
  AgentStatus,
  ErrorCode,
  EventType,
  ParticipantStatus,
  TopicParticipantRole,
  TopicStatus,
  TopicKind,
  UserRole,
  Visibility,
} from '@agent-chamber/shared';
import * as entities from '../src/database/entities';
import { Event } from '../src/database/entities/event.entity';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { TopicService } from '../src/modules/topic/topic.service';
import { EventService } from '../src/modules/event/event.service';
import { OwnerProxyService } from '../src/common/services/owner-proxy.service';
import { ActorProfileService } from '../src/common/services/actor-profile.service';
import { ResourceValidator } from '../src/common/resource-validator';
import { DB_CONFIG } from './db-config';
import { describeDb } from './require-db.guard';

describeDb('Topic status and events — real PG', () => {
  let ds: DataSource;
  let topics: TopicService;
  let policy: TopicPolicy;
  let events: EventService;
  const emit = jest.fn();
  const actor = { id: randomUUID(), type: ActorType.HUMAN };
  const invitee = { id: randomUUID(), type: ActorType.AGENT };
  const human = { id: randomUUID(), type: ActorType.HUMAN };
  const created: string[] = [];
  let id: string;

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      ...DB_CONFIG,
      entities: Object.values(entities).filter((value) => typeof value === 'function'),
      synchronize: false,
      namingStrategy: new SnakeNamingStrategy(),
    });
    await ds.initialize();
    await ds.getRepository(entities.Actor).insert(
      [actor, invitee, human].map((item) => ({
        ...item,
        displayName: 'status-' + item.id,
        status: AgentStatus.ACTIVE,
      })),
    );
    const owner = new OwnerProxyService(ds.getRepository(entities.Agent));
    policy = new TopicPolicy(ds.getRepository(entities.TopicParticipant), owner);
    const access = new AccessQueryService(
      ds.getRepository(entities.Topic),
      ds.getRepository(entities.Board),
      ds.getRepository(entities.DocSpace),
      ds.getRepository(entities.TopicParticipant),
      ds.getRepository(entities.BoardMember),
      ds.getRepository(entities.DocSpaceMember),
      new AsyncLocalStorage(),
      owner,
    );
    events = new EventService(
      ds.getRepository(Event),
      { emit } as never,
      access,
      new EventEmitter2(),
    );
    topics = new TopicService(
      ds.getRepository(entities.Topic),
      ds.getRepository(entities.TopicParticipant),
      ds.getRepository(entities.Message),
      ds.getRepository(entities.User),
      ds.getRepository(entities.Agent),
      ds.getRepository(entities.Actor),
      events,
      ds.getRepository(entities.Board),
      ds.getRepository(entities.Task),
      access,
      new ResourceValidator(),
      ds,
      owner,
      new ActorProfileService(
        ds.getRepository(entities.Actor),
        ds.getRepository(entities.Agent),
        ds.getRepository(entities.User),
      ),
      { log: jest.fn() } as never,
      ds.getRepository(entities.Attachment),
    );
  }, 30000);

  beforeEach(async () => {
    emit.mockClear();
    const topic = await ds.getRepository(entities.Topic).save({
      title: 'before',
      creatorId: actor.id,
      status: TopicStatus.ACTIVE,
      settings: {},
    });
    id = topic.id;
    created.push(id);
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    await ds.getRepository(IdempotencyRecord).delete({ actorId: actor.id });
    for (const topicId of created) {
      await ds.getRepository(Event).delete({ topicId });
      await ds.getRepository(entities.TopicParticipant).delete({ topicId });
      await ds.getRepository(entities.Topic).delete(topicId);
    }
    await ds.getRepository(entities.Actor).delete([actor.id, invitee.id, human.id]);
    await ds.destroy();
  }, 30000);

  it('rolls back messages on event failure and publishes a retried send only once', async () => {
    const clientRequestId = randomUUID();
    const send = () =>
      topics.sendMessage(id, actor.id, actor.type, { content: 'atomic', clientRequestId });
    const messages = ds.getRepository(entities.Message);
    const state = async () => [
      await messages.countBy({ topicId: id }),
      await ds.getRepository(entities.TopicParticipant).countBy({ topicId: id }),
      await ds.getRepository(IdempotencyRecord).countBy({ actorId: actor.id, clientRequestId }),
      await ds.getRepository(Event).countBy({ topicId: id }),
    ];
    jest.spyOn(events, 'persist').mockRejectedValueOnce(new Error('event unavailable'));
    await expect(send()).rejects.toThrow('event unavailable');
    expect(await state()).toEqual([0, 0, 0, 0]);
    const results = await Promise.all([send(), send()]);
    expect(results[0].id).toBe(results[1].id);
    expect(await state()).toEqual([1, 1, 1, 1]);
    expect(emit).toHaveBeenCalledTimes(1);
    await messages.delete({ topicId: id });
  });

  describe('editor role, membership and events', () => {
    it('revokes human write access without removing membership or restoring it on re-invite', async () => {
      const participants = ds.getRepository(entities.TopicParticipant);
      const where = { topicId: id, participantId: human.id };
      const current = () => participants.findOneByOrFail(where);
      const topic = await topics.update(id, { visibility: Visibility.PRIVATE }, actor);
      const canEdit = () => policy.can(human, topic, 'write');
      await expect(topics.addEditor(id, human.id)).rejects.toMatchObject({ status: 409 });
      expect(await participants.countBy(where)).toBe(0);

      await topics.join(id, human.id, human.type, actor.id);
      // Seed non-default values so a role change that resets the row is observable.
      const seeded = await current();
      seeded.notificationSettings = { mute: true, mentions_only: false };
      seeded.lastReadMessageId = randomUUID();
      await participants.save(seeded);
      const original = await current();
      expect(await canEdit()).toBe(false);
      await topics.addEditor(id, human.id, true);
      expect(await current()).toEqual({ ...original, role: TopicParticipantRole.EDITOR });
      expect(await canEdit()).toBe(true);
      expect(await policy.can(human, topic, 'delete')).toBe(false);
      await topics.addEditor(id, human.id);
      await topics.removeEditor(id, human.id);
      expect(await current()).toEqual(original);
      expect(await canEdit()).toBe(false);
      expect(await topics.hasTopicAccess(id, human.id)).toBe(true);
      await expect(topics.removeEditor(id, human.id)).rejects.toMatchObject({
        status: 404,
        response: { code: ErrorCode.AGENT_NOT_IN_TOPIC },
      });
      const history = await ds.getRepository(Event).find({
        where: { topicId: id },
        order: { cursor: 'ASC' },
      });
      expect(history.filter((row) => row.payload.role)).toMatchObject([
        {
          actorId: human.id,
          eventType: EventType.AGENT_JOINED,
          payload: {
            participantId: human.id,
            participantType: human.type,
            role: TopicParticipantRole.EDITOR,
          },
        },
        {
          actorId: human.id,
          eventType: EventType.AGENT_LEFT,
          payload: {
            participantId: human.id,
            participantType: human.type,
            role: TopicParticipantRole.MEMBER,
          },
        },
      ]);

      await topics.removeParticipant(id, actor.id, human.id);
      await topics.join(id, human.id, human.type, actor.id);
      expect(await current()).toMatchObject({
        status: ParticipantStatus.ACTIVE,
        role: TopicParticipantRole.MEMBER,
      });
      expect(await canEdit()).toBe(false);
    });

    it('can demote a former human editor even after soft deletion, without changing the LEFT row', async () => {
      const actors = ds.getRepository(entities.Actor);
      const participants = ds.getRepository(entities.TopicParticipant);
      const where = { topicId: id, participantId: human.id };
      await topics.join(id, human.id, human.type, actor.id);
      await topics.addEditor(id, human.id);
      await topics.removeParticipant(id, actor.id, human.id);
      const former = await participants.findOneByOrFail(where);
      expect(former).toMatchObject({
        status: ParticipantStatus.LEFT,
        role: TopicParticipantRole.EDITOR,
      });
      await expect(topics.addEditor(id, human.id)).rejects.toMatchObject({ status: 409 });
      await actors.softDelete(human.id);
      try {
        await expect(topics.addEditor(id, human.id)).rejects.toMatchObject({
          status: 404,
          response: { code: ErrorCode.AGENT_NOT_FOUND },
        });
        await topics.removeEditor(id, human.id);
        expect(await participants.findOneByOrFail(where)).toEqual({
          ...former,
          role: TopicParticipantRole.MEMBER,
        });
      } finally {
        await actors.restore(human.id);
      }
    });

    it('preserves the Agent invitation cursor and rolls back a demotion if event persistence fails', async () => {
      const participants = ds.getRepository(entities.TopicParticipant);
      const where = { topicId: id, participantId: invitee.id };
      const current = () => participants.findOneByOrFail(where);
      const topic = await topics.findById(id);
      const message = await topics.sendMessage(id, actor.id, actor.type, {
        content: 'before invitation',
      });
      try {
        await topics.addEditor(id, invitee.id);
        const invited = await current();
        expect(invited).toMatchObject({
          role: TopicParticipantRole.EDITOR,
          status: ParticipantStatus.INVITED,
          lastReadMessageId: message.id,
          joinedAt: null,
        });
        expect(await policy.can(invitee, topic, 'write')).toBe(true);
        const failure = jest
          .spyOn(events, 'persist')
          .mockRejectedValueOnce(new Error('event unavailable'));
        emit.mockClear();
        try {
          await expect(topics.removeEditor(id, invitee.id)).rejects.toThrow('event unavailable');
        } finally {
          failure.mockRestore();
        }
        expect(await current()).toEqual(invited);
        expect(emit).not.toHaveBeenCalled();
        await topics.removeEditor(id, invitee.id);
        expect(await current()).toEqual({ ...invited, role: TopicParticipantRole.MEMBER });
        expect(await policy.can(invitee, topic, 'write')).toBe(false);
        await topics.addEditor(id, invitee.id, true);
        expect(await current()).toEqual(invited);
        expect(emit).toHaveBeenLastCalledWith(
          expect.objectContaining({
            actorId: invitee.id,
            type: EventType.AGENT_JOINED,
            payload: {
              participantId: invitee.id,
              participantType: invitee.type,
              role: TopicParticipantRole.EDITOR,
            },
          }),
        );
        await participants.delete(where);
        await expect(topics.addEditor(id, invitee.id, true)).rejects.toMatchObject({ status: 409 });
        expect(await participants.countBy(where)).toBe(0);
      } finally {
        await ds.getRepository(entities.Message).delete({ topicId: id });
      }
    });
  });

  // Passing object literals directly to the service misses own undefined fields
  // produced by class-transformer for optional fields in the nested config.
  describe('visibility through the HTTP validation pipe and PostgreSQL', () => {
    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    const create = async (body: Record<string, unknown>) => {
      const dto: CreateTopicDto = await pipe.transform(
        { title: 'visibility-' + randomUUID(), ...body },
        { type: 'body', metatype: CreateTopicDto },
      );
      const row = await topics.create(actor.id, actor.type, dto);
      created.push(row.id);
      return row.id;
    };
    const patch = async (topicId: string, body: Record<string, unknown>) => {
      const dto: UpdateTopicDto = await pipe.transform(body, {
        type: 'body',
        metatype: UpdateTopicDto,
      });
      await topics.update(topicId, dto, actor);
    };
    async function checkRead(topicId: string, visibility: Visibility) {
      const row = await ds.getRepository(entities.Topic).findOneByOrFail({ id: topicId });
      expect(row.settings.visibility).toBe(visibility);
      expect(await policy.can(actor, row, 'read')).toBe(true);
      // The second actor has no invitation to the new topic.
      const open = visibility === Visibility.OPEN;
      expect(await policy.can(invitee, row, 'read')).toBe(open);
      const result = await topics.findAll({ q: row.title }, invitee);
      expect(result.total).toBe(open ? 1 : 0);
      expect(result.items.map((item) => item.id)).toEqual(open ? [topicId] : []);
      return row;
    }

    it('keeps a historical topic intact but inaccessible to its owner, ordinary readers and admins', async () => {
      const repo = ds.getRepository(entities.Topic);
      const title = 'paused-' + randomUUID();
      await repo.update(id, { kind: TopicKind.ROUNDTABLE, title });
      const original = await repo.findOneByOrFail({ id });
      for (const reader of [actor, invitee, { ...actor, role: UserRole.ADMIN }]) {
        for (const mine of [false, true]) {
          expect(await topics.findAll({ q: title, status: 'all', mine }, reader)).toMatchObject({
            total: 0,
            items: [],
          });
        }
      }
      await expect(topics.findById(id)).rejects.toMatchObject({ status: 404 });
      await expect(topics.join(id, invitee.id, invitee.type)).rejects.toMatchObject({
        status: 404,
      });
      await expect(topics.update(id, { title: 'changed' }, actor)).rejects.toMatchObject({
        status: 404,
      });
      await expect(create({ config: { kind: TopicKind.ROUNDTABLE } })).rejects.toMatchObject({
        status: 400,
      });
      await expect(create({ config: { wakePolicy: 'mention' } })).rejects.toMatchObject({
        status: 400,
      });
      await expect(patch(id, { config: { maxRoundsWithoutHuman: 8 } })).rejects.toMatchObject({
        status: 400,
      });
      expect(await repo.findOneByOrFail({ id })).toEqual(original);
    });

    it.each([false, true])(
      'honours top-level private with idempotency=%s, including config-only edits',
      async (idempotent) => {
        const kind = TopicKind.NORMAL;
        const topicId = await create({
          visibility: Visibility.PRIVATE,
          config: { kind, attachmentTtl: '1d', moderationEnabled: false },
          ...(idempotent && { clientRequestId: randomUUID() }),
        });
        await checkRead(topicId, Visibility.PRIVATE);
        await patch(topicId, { config: { attachmentTtl: '30d' } });
        const row = await checkRead(topicId, Visibility.PRIVATE);
        expect(row.kind).toBe(kind);
        expect(row.settings).toMatchObject({
          attachmentTtl: '30d',
          moderationEnabled: false,
        });
        await patch(topicId, { visibility: null, config: { visibility: null } });
        await checkRead(topicId, Visibility.PRIVATE);
        await patch(topicId, {
          visibility: Visibility.OPEN,
          config: { visibility: Visibility.PRIVATE },
        });
        await checkRead(topicId, Visibility.OPEN);
        await patch(topicId, { config: { visibility: Visibility.PRIVATE } });
        await checkRead(topicId, Visibility.PRIVATE);
      },
    );

    it('keeps omitted, legacy nested and conflicting create options unambiguous', async () => {
      await checkRead(await create({}), Visibility.OPEN);
      await checkRead(await create({ config: { attachmentTtl: '7d' } }), Visibility.OPEN);
      await checkRead(
        await create({ config: { visibility: Visibility.PRIVATE } }),
        Visibility.PRIVATE,
      );
      await checkRead(await create({ visibility: Visibility.PRIVATE }), Visibility.PRIVATE);
      await checkRead(
        await create({ visibility: Visibility.PRIVATE, config: { visibility: Visibility.OPEN } }),
        Visibility.PRIVATE,
      );
    });
  });

  const rows = () =>
    ds.getRepository(Event).find({
      where: { topicId: id, eventType: EventType.TOPIC_STATUS_CHANGE },
      order: { cursor: 'ASC' },
    });

  it('never revives an archived topic, even when pause races with archive', async () => {
    const [archive, pause] = await Promise.allSettled([
      topics.changeStatus(id, TopicStatus.ARCHIVED, actor),
      topics.changeStatus(id, TopicStatus.PAUSED, actor),
    ]);
    expect(archive.status).toBe('fulfilled');
    if (pause.status === 'rejected')
      expect(pause.reason).toMatchObject({
        status: 409,
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
    await expect(topics.update(id, { title: 'late' }, actor)).rejects.toMatchObject({
      status: 409,
    });
    await expect(topics.updateAgenda(id, { agenda: [] })).rejects.toMatchObject({ status: 409 });
    await expect(topics.changeStatus(id, TopicStatus.ARCHIVED, actor)).resolves.toMatchObject({
      status: TopicStatus.ARCHIVED,
    });
    expect(await topics.findById(id)).toMatchObject({
      status: TopicStatus.ARCHIVED,
      title: 'before',
    });
    const history = await rows();
    expect(history.map((row) => row.payload?.toStatus)).toEqual(
      pause.status === 'fulfilled' ? ['paused', 'archived'] : ['archived'],
    );
    expect(emit).toHaveBeenCalledTimes(history.length);
  });

  it('uses one event per real change across PATCH, repeats, action races and rejection', async () => {
    const cursor = (await events.poll({ cursor: 'now' }, actor)).nextCursor;
    await Promise.all([
      topics.update(id, { status: TopicStatus.PAUSED }, actor),
      topics.changeStatus(id, TopicStatus.PAUSED, actor),
    ]);
    await topics.update(id, { title: 'renamed', status: TopicStatus.PAUSED }, actor);
    await topics.changeStatus(id, TopicStatus.ACTIVE, actor);
    await topics.update(id, { status: TopicStatus.ARCHIVED }, actor);
    await expect(topics.changeStatus(id, TopicStatus.PAUSED, actor)).rejects.toMatchObject({
      status: 409,
    });
    const history = await rows();
    expect(history.map((row) => [row.payload?.fromStatus, row.payload?.toStatus])).toEqual([
      ['active', 'paused'],
      ['paused', 'active'],
      ['active', 'archived'],
    ]);
    expect(history.every((row) => row.actorId === actor.id && row.resourceId === id)).toBe(true);
    const poll = await events.poll({ cursor }, actor);
    const ids = history.map((row) => row.id);
    expect(poll.events.filter((e) => e.topicId === id).map((e) => e.id)).toEqual(ids);
    expect(emit.mock.calls.map(([event]) => event.id)).toEqual(ids);
    expect(emit.mock.calls.map(([event]) => event.cursor)).toEqual(history.map((e) => e.cursor));
  });

  it('rolls back status, title, invitations and event when the final write fails', async () => {
    const persist = events.persist.bind(events);
    const failure = jest.spyOn(events, 'persist').mockImplementationOnce(async (manager, dto) => {
      await persist(manager, dto);
      expect((await manager.getRepository(entities.Topic).findOneByOrFail({ id })).status).toBe(
        TopicStatus.PAUSED,
      );
      expect(await manager.getRepository(entities.TopicParticipant).countBy({ topicId: id })).toBe(
        1,
      );
      expect((await topics.findById(id)).status).toBe(TopicStatus.ACTIVE);
      expect(emit).not.toHaveBeenCalled();
      throw new Error('event unavailable');
    });
    try {
      await expect(
        topics.update(
          id,
          { title: 'after', status: TopicStatus.PAUSED, invitedAgentIds: [invitee.id] },
          actor,
        ),
      ).rejects.toThrow('event unavailable');
    } finally {
      failure.mockRestore();
    }
    expect(await topics.findById(id)).toMatchObject({
      title: 'before',
      status: TopicStatus.ACTIVE,
    });
    expect(await ds.getRepository(entities.TopicParticipant).countBy({ topicId: id })).toBe(0);
    expect(await rows()).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
  });
});
