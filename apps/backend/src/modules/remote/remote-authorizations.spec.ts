import { randomBytes, randomUUID } from 'node:crypto';
import { UnauthorizedException, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request = require('supertest');
import { RemoteAuthorizationsController } from './remote.controller';
import { RemoteAuthorizationsService } from './remote-authorizations.service';
import { RemoteTransaction } from './remote.store';

describe('Remote authorization route limits', () => {
  let app: INestApplication;
  // Use the real handler metadata and production buckets. PostgreSQL/JWT are exercised in remote.e2e.
  const service = {
    start: jest.fn(() => ({})),
    preview: jest.fn(() => ({})),
    status: jest.fn(() => ({ status: 'approved' })),
    poll: jest.fn(() => ({ status: 'pending' })),
  };
  const route = (action: string) =>
    request(app.getHttpServer()).post('/remote/authorizations/' + action);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          { ttl: 60_000, limit: 100_000 },
          { name: 'actor', ttl: 60_000, limit: 100_000 },
        ]),
      ],
      controllers: [RemoteAuthorizationsController],
      providers: [
        { provide: RemoteAuthorizationsService, useValue: service },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.use(
      (
        req: { headers: { authorization?: string }; user?: { userId: string } },
        _res: unknown,
        next: () => void,
      ) => {
        if (req.headers.authorization) req.user = { userId: req.headers.authorization.slice(7) };
        next();
      },
    );
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });

  it('limits anonymous starts by IP without reducing the independent poll allowance', async () => {
    const start = () =>
      route('start').send({
        name: 'Desk',
        workspaces: [
          {
            installationId: randomUUID(),
            workspaceId: randomUUID(),
            harness: 'test',
            label: 'Project',
            create: true,
          },
        ],
      });
    for (let i = 0; i < 10; i++) await start().expect(201);
    await start().expect(429).expect('Retry-After', /\d+/);
    expect(service.start).toHaveBeenCalledTimes(10);
    const deviceCode = randomBytes(32).toString('base64url');
    for (let i = 0; i < 21; i++) await route('poll').send({ deviceCode }).expect(201);
    expect(service.poll).toHaveBeenCalledTimes(21);
  }, 10_000);

  it('lets owners follow claims independently of the short-code limit', async () => {
    const requestId = randomUUID();
    const owner = randomUUID();
    const status = (id: string) =>
      route('status')
        .set('Authorization', 'Bearer ' + id)
        .send({ requestId });
    for (let i = 0; i < 60; i++) await status(owner).expect(201);
    expect(service.status).toHaveBeenCalledWith(owner, requestId);
    await status(owner).expect(429).expect('Retry-After-actor', /\d+/);
    await status(randomUUID()).expect(201);
  }, 10_000);

  it('counts six-character lookups independently per user and caps the whole IP', async () => {
    const preview = (id: string) =>
      route('preview')
        .set('Authorization', 'Bearer ' + id)
        .send({ userCode: 'abc-def' });
    const first = randomUUID();
    for (let i = 0; i < 10; i++) await preview(first).expect(201);
    expect(service.preview).toHaveBeenCalledWith({ userCode: 'ABCDEF' });
    await preview(first).expect(429).expect('Retry-After-actor', /\d+/);
    for (let i = 0; i < 19; i++) await preview(randomUUID()).expect(201);
    await preview(randomUUID()).expect(429).expect('Retry-After', /\d+/);
    expect(service.preview).toHaveBeenCalledTimes(29);
  }, 10_000);
});

describe('Remote credential renewal boundary', () => {
  const lease = { ownerId: 'user', endpointId: 'endpoint', leaseId: 'active' };
  const token = 'rh1_' + randomBytes(32).toString('base64url');
  it.each([true, false])(
    'only a matching authenticated ping can extend a due token (due=%s)',
    async (due) => {
      const query = jest
        .fn()
        .mockResolvedValueOnce({ rows: [{ leaseId: lease.leaseId, live: true }] })
        .mockResolvedValueOnce({ rows: [{ id: lease.endpointId }] })
        .mockResolvedValueOnce({ rows: [{ id: 'credential', due }] })
        .mockResolvedValueOnce({ rows: [{ id: 'credential' }] });
      await new RemoteTransaction({ query }).renew(lease, token);
      expect(query).toHaveBeenCalledTimes(due ? 4 : 3);
      expect(JSON.stringify(query.mock.calls)).not.toContain(token);
    },
  );
  it.each([
    { leaseId: 'replaced', live: true },
    { leaseId: lease.leaseId, live: false },
  ])('never touches a credential for a stale lease %j', async (row) => {
    const query = jest.fn().mockResolvedValueOnce({ rows: [row] });
    await expect(new RemoteTransaction({ query }).renew(lease, token)).rejects.toThrow(
      'Stale remote lease',
    );
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('does not treat a zero-row conditional refresh as success', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rows: [{ id: 'credential', due: true }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      new RemoteTransaction({ query }).refreshCredential(lease.endpointId, token),
    ).rejects.toThrow(UnauthorizedException);
  });
});
