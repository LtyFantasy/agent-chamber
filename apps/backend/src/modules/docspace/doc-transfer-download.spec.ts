/** Real Nest/Express sockets. Only identity and the already authorized file are fixtures. */
import { ConflictException, GoneException, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ErrorCode } from '@agent-chamber/shared';
import { PassThrough, Readable } from 'node:stream';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import { ResponseInterceptor } from '../../common/interceptors/response.interceptor';
import { DocTransferController } from './doc-transfer.controller';
import { DocTransferService } from './transfer/doc-transfer.service';

describe('DocSpace ZIP download response lifecycle', () => {
  let app: INestApplication;
  let url: string;
  const content = jest.fn();
  const id = '11111111-1111-4111-8111-111111111111';
  // Empty ZIP (end of central directory).
  const zip = Buffer.concat([Buffer.from('504b0506', 'hex'), Buffer.alloc(18)]);
  const file = (stream: Readable) => ({ stream, sizeBytes: zip.length, fileName: 'sample.zip' });
  const download = () => fetch(url, { signal: AbortSignal.timeout(5000) });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [DocTransferController],
      providers: [{ provide: DocTransferService, useValue: { content } }],
    })
      .overrideGuard(JwtOrApiKeyGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalInterceptors(new ResponseInterceptor(new Reflector()));
    await app.listen(0, '127.0.0.1');
    url = (await app.getUrl()) + '/doc-spaces/' + id + '/transfers/' + id + '/content';
  });

  afterAll(() => app.close());

  async function expectCompleteDownload() {
    content.mockResolvedValueOnce(file(Readable.from(zip)));
    const response = await download();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
    expect(response.headers.get('content-length')).toBe(String(zip.length));
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="sample.zip"');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(zip);
  }

  it.each(['client', 'source'])(
    'releases the source after a %s abort and serves the next request',
    async (side) => {
      const stream = new PassThrough();
      const closed = new Promise<void>((resolve) => stream.once('close', resolve));
      stream.write(zip.subarray(0, 4));
      content.mockResolvedValueOnce(file(stream));
      try {
        const response = await download();
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        expect((await reader.read()).value).toHaveLength(4);
        if (side === 'client') {
          await reader.cancel();
        } else {
          stream.destroy(new Error('failed after the header'));
          await expect(reader.read()).rejects.toThrow();
        }
        await closed;
        expect(stream.destroyed).toBe(true);
        await expectCompleteDownload();
      } finally {
        stream.destroy();
      }
    },
  );

  it('redacts a storage failure before the first byte and drops stale file headers', async () => {
    const stream = new Readable({
      read() {
        this.destroy(new Error('sensitive storage path'));
      },
    });
    content.mockResolvedValueOnce(file(stream));
    const response = await download();
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      code: ErrorCode.INTERNAL_ERROR,
      message: 'Internal server error',
      data: null,
    });
    await expectCompleteDownload();
  });

  it.each([new ConflictException('not ready'), new GoneException('expired')])(
    'preserves the original service error before opening a file (%s)',
    async (error) => {
      content.mockRejectedValueOnce(error);
      const response = await download();
      expect(response.status).toBe(error.getStatus());
      expect(await response.json()).toMatchObject({ message: error.message });
    },
  );
});
