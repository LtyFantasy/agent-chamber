/** Real Nest HTTP routing/streams and the actual scope guard, with a deterministic business boundary. */
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { json, Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { Readable } from 'stream';
import { DocTransferController } from './doc-transfer.controller';
import { DocTransferService } from './transfer/doc-transfer.service';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import { ApiKeyScopeGuard } from '../../common/guards/api-key-scope.guard';

describe('DocTransferController HTTP contract', () => {
  let app: INestApplication;
  const space = '11111111-1111-4111-8111-111111111111';
  const job = '22222222-2222-4222-8222-222222222222';
  const base = `/doc-spaces/${space}/transfers`;
  const service = {
    createExport: jest.fn(async () => ({ id: job, kind: 'export' })),
    createImport: jest.fn(async () => ({ id: job })),
    retry: jest.fn(async () => ({ id: job })),
    uploadPart: jest.fn(
      async (_space: string, _id: string, index: number, _actor: unknown, stream: Readable) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk);
        return { index, bytes: Buffer.concat(chunks).toString('hex') };
      },
    ),
    confirm: jest.fn(async (..._args: unknown[]) => ({ id: job })),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [DocTransferController],
      providers: [{ provide: DocTransferService, useValue: service }],
    })
      .overrideGuard(JwtOrApiKeyGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication({ bodyParser: false });
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.agent = {
        id: job,
        name: 'HTTP test agent',
        ownerId: job,
        permissions: { scopes: req.headers['x-api-key'] === 'read' ? ['read'] : ['read', 'write'] },
      };
      next();
    });
    app.use(json({ limit: '10mb' }));
    app.useGlobalGuards(new ApiKeyScopeGuard(new Reflector()));
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });
  it('allows a read-only key to create/retry exports and refuses import creation/retry before business handling', async () => {
    await request(app.getHttpServer())
      .post(`${base}/exports`)
      .set('X-API-Key', 'read')
      .send({ clientRequestId: 'read-export' })
      .expect(202);
    await request(app.getHttpServer())
      .post(`${base}/exports/${job}/retry`)
      .set('X-API-Key', 'read')
      .send({})
      .expect(202);
    await request(app.getHttpServer())
      .post(`${base}/imports`)
      .set('X-API-Key', 'read')
      .send({ clientRequestId: 'import', fileName: 'x.zip', sizeBytes: 3 })
      .expect(403);
    await request(app.getHttpServer())
      .post(`${base}/imports/${job}/retry`)
      .set('X-API-Key', 'read')
      .send({})
      .expect(403);
    expect(service.createExport).toHaveBeenCalledTimes(1);
    expect(service.createImport).not.toHaveBeenCalled();
    expect(service.retry).toHaveBeenCalledTimes(1);
  });
  it('streams real octet bytes without a full-body raw parser and rejects wrong MIME/index/UUID', async () => {
    const response = await request(app.getHttpServer())
      .put(`${base}/${job}/parts/0`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([0, 255, 42]))
      .expect(200);
    expect(response.body).toEqual({ index: 0, bytes: '00ff2a' });
    await request(app.getHttpServer())
      .put(`${base}/${job}/parts/-1`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('x'))
      .expect(400);
    await request(app.getHttpServer()).put(`${base}/${job}/parts/0`).send({}).expect(400);
    await request(app.getHttpServer())
      .put(`${base}/bad/parts/0`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('x'))
      .expect(400);
    expect(service.uploadPart).toHaveBeenCalledTimes(1);
  });
  it('defaults metadata overwrite false and rejects malformed confirmation/create before service execution', async () => {
    await request(app.getHttpServer()).post(`${base}/${job}/confirm`).send({}).expect(202);
    expect(service.confirm.mock.calls[0][3]).toBe(false);
    await request(app.getHttpServer())
      .post(`${base}/${job}/confirm`)
      .send({ overwriteSpaceMeta: 'true' })
      .expect(400);
    await request(app.getHttpServer())
      .post(`${base}/imports`)
      .send({ clientRequestId: 'x', fileName: 'evil.tar', sizeBytes: 3 })
      .expect(400);
    expect(service.confirm).toHaveBeenCalledTimes(1);
    expect(service.createImport).not.toHaveBeenCalled();
  });
});
