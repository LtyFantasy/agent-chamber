import request = require('supertest');
import { AttachmentStorageService } from '../src/modules/attachments/storage.service';
import { UsageStatsBufferService } from '../src/modules/usage-stats/usage-stats-buffer.service';
import { createTestingApp } from './test-setup';

describe('createTestingApp external dependency isolation', () => {
  afterEach(() => jest.restoreAllMocks());

  it('records the HTTP observation without bootstrapping object storage or scheduling SQL', async () => {
    // 即使替身接线回退，哨兵也不能实际连接开发者配置的对象存储。
    const storageInit = jest
      .spyOn(AttachmentStorageService.prototype, 'onModuleInit')
      .mockResolvedValue(undefined);
    const shutdown = jest
      .spyOn(UsageStatsBufferService.prototype, 'beforeApplicationShutdown')
      .mockResolvedValue(undefined);
    const { app } = await createTestingApp();
    try {
      expect(storageInit).not.toHaveBeenCalled();
      const storage = app.get(AttachmentStorageService);
      expect(() => storage.getBucket()).toThrow('no object storage');
      const buffer = app.get(UsageStatsBufferService);
      await request(app.getHttpServer()).get('/health').expect(200);
      expect(buffer.recordHttpCall).toHaveBeenCalledTimes(1);
      expect(buffer.recordHttpCall).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', route: '/health' }),
      );
    } finally {
      await app.close();
    }
    expect(shutdown).not.toHaveBeenCalled();
  });
});
