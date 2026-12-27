/** Real Nest routing, validation and RolesGuard. Neither GitHub nor a host is contacted. */
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { UserRole } from '@agent-chamber/shared';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { MonitoringModule } from '../src/modules/monitoring/monitoring.module';
import { SiteUpdateController } from '../src/modules/monitoring/site-update.controller';
import { SiteUpdateService } from '../src/modules/monitoring/site-update.service';

describe('Web site upgrades', () => {
  const path = '/system/update';
  const updates = {
    status: jest.fn().mockResolvedValue({}),
    upgrade: jest.fn().mockResolvedValue({}),
  };
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [SiteUpdateController],
      providers: [{ provide: SiteUpdateService, useValue: updates }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest();
          if (req.headers['x-api-key']) req.agent = { id: 'agent' };
          else req.user = { role: req.headers['x-role'] };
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
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('mounts in monitoring without advertising host controls to autoMCP', () => {
    expect(Reflect.getMetadata('controllers', MonitoringModule)).toContain(SiteUpdateController);
    const docs = SwaggerModule.createDocument(app, {
      openapi: '3.0.0',
      info: { title: 'test', version: '1' },
    });
    expect(Object.keys(docs.paths).filter((key) => key.startsWith(path))).toEqual([]);
  });

  it.each([{ 'x-role': UserRole.EDITOR }, { 'x-api-key': 'test', 'x-role': UserRole.ADMIN }])(
    'rejects non-admin credentials before reading release or host data (%p)',
    async (headers) => {
      const server = request(app.getHttpServer());
      await server.get(path).set(headers).expect(403);
      await server
        .post(path + '/check')
        .set(headers)
        .expect(403);
      await server.post(path).set(headers).send({ version: '2.0.3' }).expect(403);
      expect(updates.status).not.toHaveBeenCalled();
      expect(updates.upgrade).not.toHaveBeenCalled();
    },
  );

  it.each([
    {},
    { version: 'v2.0.3' },
    { version: '2.0.3-dev' },
    { version: '2.0.3\n' },
    { version: 3 },
    { version: '2.0.3', command: 'example' },
    { version: '2.0.3', url: 'https://example.org' },
  ])('rejects anything besides a confirmed stable version (%p)', async (body) => {
    await request(app.getHttpServer())
      .post(path)
      .set('x-role', UserRole.ADMIN)
      .send(body)
      .expect(400);
    expect(updates.upgrade).not.toHaveBeenCalled();
  });

  it('separates status, explicit refresh and a single accepted upgrade', async () => {
    const server = request(app.getHttpServer());
    await server.get(path).set('x-role', UserRole.ADMIN).expect(200);
    await server
      .post(path + '/check')
      .set('x-role', UserRole.ADMIN)
      .expect(200);
    expect(updates.status.mock.calls).toEqual([[], [true]]);
    expect(updates.upgrade).not.toHaveBeenCalled();
    await server.post(path).set('x-role', UserRole.ADMIN).send({ version: '2.0.3' }).expect(202);
    expect(updates.upgrade.mock.calls).toEqual([['2.0.3']]);
  });
});
