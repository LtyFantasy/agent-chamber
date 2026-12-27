import { SiteUpdateService } from './site-update.service';
import * as host from './site-update-host';
import * as site from '../../common/site-version';

const latest = { tag_name: 'v2.0.10', draft: false, prerelease: false, body: 'See **changes**' };
const reply = (data: unknown = latest) => new Response(JSON.stringify(data));

describe('SiteUpdateService', () => {
  let service: SiteUpdateService;
  let fetchRelease: jest.SpiedFunction<typeof fetch>;
  let socket: jest.SpiedFunction<typeof host.queryHost>;

  function at(version: string) {
    jest.spyOn(site, 'resolveVersionInfo').mockReturnValue({ version });
    return new SiteUpdateService();
  }

  beforeEach(() => {
    fetchRelease = jest.spyOn(global, 'fetch').mockImplementation(async () => reply());
    socket = jest.spyOn(host, 'queryHost').mockResolvedValue({ state: 'idle', version: null });
    service = at('2.0.9');
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ['2.0.9', 'newer'],
    ['2.0.9-dev', 'newer'],
    ['2.0.10', 'current'],
    ['2.0.10-dev', 'current'],
    ['2.1.0-dev', 'ahead'],
    ['3.0.0', 'ahead'],
    ['unknown', 'unknown'],
    ['2.0.8-preview', 'unknown'],
  ])('compares %s to the numeric stable version', async (currentVersion, comparison) => {
    service = at(currentVersion);
    expect(await service.status()).toMatchObject({
      currentVersion,
      comparison,
      release: {
        version: '2.0.10',
        notes: latest.body,
        url: 'https://github.com/LtyFantasy/agent-chamber/releases/tag/v2.0.10',
      },
    });
    if (comparison !== 'newer') {
      await expect(service.upgrade('2.0.10')).rejects.toMatchObject({ status: 409 });
    }
    expect(socket.mock.calls.every((args) => args.length === 1)).toBe(true);
  });

  it('shares a single daily check and still reads the active run on every poll', async () => {
    jest.useFakeTimers();
    await Promise.all([service.status(), service.status(true), service.status()]);
    expect(fetchRelease).toHaveBeenCalledTimes(1);
    expect(fetchRelease).toHaveBeenCalledWith(
      'https://api.github.com/repos/LtyFantasy/agent-chamber/releases/latest',
      expect.anything(),
    );
    socket.mockResolvedValue({ state: 'building', version: '2.0.10' });
    expect((await service.status()).host?.state).toBe('building');
    await jest.advanceTimersByTimeAsync(86_400_000);
    expect(fetchRelease).toHaveBeenCalledTimes(2);
    await service.status(true);
    expect(fetchRelease).toHaveBeenCalledTimes(3);
    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(86_400_000);
    expect(fetchRelease).toHaveBeenCalledTimes(3);
  });

  it.each([
    { draft: true },
    { prerelease: true },
    { tag_name: 'v2.1.0-rc1' },
    { tag_name: 'v02.1.0' },
    { tag_name: 'v2.1.0\nstart' },
    { tag_name: '2.1.0' },
    { tag_name: 'v999999999999999999999.0.1' },
  ])('rejects unofficial targets %p', async (value) => {
    fetchRelease.mockResolvedValueOnce(reply({ ...latest, ...value }));
    expect(await service.status()).toMatchObject({ comparison: 'unavailable', release: null });
    await expect(service.upgrade('2.0.10')).rejects.toMatchObject({ status: 503 });
  });

  it('keeps progress when offline or rate limited and lets the admin retry', async () => {
    socket.mockResolvedValue({ state: 'verifying', version: '2.0.10' });
    fetchRelease
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response('', { status: 429 }));
    expect(await service.status()).toMatchObject({
      comparison: 'unavailable',
      host: { state: 'verifying' },
    });
    expect((await service.status(true)).release).toBeNull();
    expect((await service.status(true)).comparison).toBe('newer');
  });

  it('locks the confirmed version, refusing changes, active runs and lost acknowledgements', async () => {
    await expect(service.upgrade('2.1.0')).rejects.toMatchObject({ status: 409 });
    socket.mockResolvedValueOnce(null);
    await expect(service.upgrade('2.0.10')).rejects.toMatchObject({ status: 503 });
    socket.mockResolvedValueOnce({ state: 'backup', version: '2.0.10' });
    await expect(service.upgrade('2.0.10')).rejects.toMatchObject({ status: 409 });
    expect(socket.mock.calls.every((args) => args.length === 1)).toBe(true);

    for (const [result, status] of [
      ['conflict', 409],
      [null, 503],
    ] as const) {
      socket.mockResolvedValueOnce({ state: 'idle', version: null }).mockResolvedValueOnce(result);
      await expect(service.upgrade('2.0.10')).rejects.toMatchObject({ status });
    }
    socket
      .mockResolvedValueOnce({ state: 'idle', version: null })
      .mockResolvedValueOnce({ state: 'checking', version: '2.0.10' });
    expect((await service.upgrade('2.0.10')).host).toEqual({
      state: 'checking',
      version: '2.0.10',
    });
    expect(socket.mock.calls.filter((args) => args.length === 2)).toEqual(
      Array(3).fill(['2.0.9', '2.0.10']),
    );
  });

  it('does not open a control socket on a private build or forward malformed targets', async () => {
    socket.mockRestore();
    expect(await host.queryHost('2.0.2-dev')).toBeNull();
    expect(await host.queryHost('2.0.2', '2.0.3\nstart')).toBeNull();
  });
});
