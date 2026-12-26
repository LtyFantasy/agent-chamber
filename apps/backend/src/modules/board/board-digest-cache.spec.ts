/**
 * board-digest-cache 契约锁：TTL 命中 / 过期 / single-flight 合并 / 异常不毒化 /
 * TTL 关闭 / env 解析防御。
 *
 * 与 board.service.spec.ts 的缓存用例分工：那边锁"接线"（哪些段进缓存、响应形状），
 * 这边锁"机制"（时钟边界、并发合流、finally 释放在途位）——机制用例用注入时钟，
 * 不依赖 jest fake timers。
 */
import {
  BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS,
  TtlSingleFlightCache,
  parseBoardDigestRoundtableTtl,
  type TtlSingleFlightCacheLoadEvent,
} from './board-digest-cache';

describe('TtlSingleFlightCache', () => {
  /** 可控时钟：测试直接推进 now，不依赖 fake timers */
  const makeClock = (start = 1_000_000) => {
    let now = start;
    return {
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      },
    };
  };

  it('命中：TTL 内第二次调用不再执行加载器', async () => {
    const clock = makeClock();
    const cache = new TtlSingleFlightCache<number>(60_000, { now: clock.now });
    const loader = jest.fn().mockResolvedValue(42);

    expect(await cache.get(loader)).toBe(42);
    clock.advance(59_999);
    expect(await cache.get(loader)).toBe(42);

    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('过期：TTL 到点后重新加载（边界 = now < expiresAt 才命中）', async () => {
    const clock = makeClock();
    const cache = new TtlSingleFlightCache<number>(60_000, { now: clock.now });
    const loader = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    expect(await cache.get(loader)).toBe(1);
    clock.advance(60_000); // 恰好到期：now === expiresAt ⇒ 不命中
    expect(await cache.get(loader)).toBe(2);

    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('single-flight：并发调用只执行一次加载器，且共享同一份结果', async () => {
    const cache = new TtlSingleFlightCache<string>(60_000);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const loader = jest.fn(async () => {
      await gate;
      return 'value';
    });

    const first = cache.get(loader);
    const second = cache.get(loader);
    const third = cache.get(loader);
    release();

    expect(await Promise.all([first, second, third])).toEqual(['value', 'value', 'value']);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('异常不毒化：加载失败不写缓存、在途位被清，下一次调用重新加载并成功', async () => {
    const cache = new TtlSingleFlightCache<string>(60_000);
    const loader = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('recovered');

    await expect(cache.get(loader)).rejects.toThrow('boom');
    // 若在途位没被 finally 清掉，这里会永久返回同一个 rejected promise
    expect(await cache.get(loader)).toBe('recovered');
    expect(loader).toHaveBeenCalledTimes(2);

    // 恢复后的成功结果已入缓存
    expect(await cache.get(loader)).toBe('recovered');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('同步抛错不毒化（P2-1 回归锁）：loader 同步 throw 后第二次调用重新加载并成功', async () => {
    const cache = new TtlSingleFlightCache<string>(60_000);
    const loader = jest
      .fn()
      .mockImplementationOnce(() => {
        // 同步抛错（不是 reject）：这会走出 async IIFE 的同步展开路径
        throw new Error('sync boom');
      })
      .mockResolvedValueOnce('recovered');

    await expect(cache.get(loader)).rejects.toThrow('sync boom');

    // 缺陷复现点：旧实现里 finally 先**同步**清空在途位，随后 `this.inflight = flying`
    // 又把已 reject 的 Promise 写回 —— 之后每次 get 都返回同一个 rejected promise
    // （永久毒化直到进程重启）。这里必须重新调用 loader 并拿到新值。
    expect(await cache.get(loader)).toBe('recovered');
    expect(loader).toHaveBeenCalledTimes(2);

    // 恢复后的成功结果已入缓存
    expect(await cache.get(loader)).toBe('recovered');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('并发 + 失败：所有合流者收到同一错误，之后仍可重新加载', async () => {
    const cache = new TtlSingleFlightCache<string>(60_000);
    let reject!: (err: Error) => void;
    const gate = new Promise<string>((_resolve, r) => (reject = r));
    const loader = jest
      .fn()
      .mockImplementationOnce(() => gate)
      .mockResolvedValueOnce('ok');

    const first = cache.get(loader);
    const second = cache.get(loader);
    reject(new Error('shared failure'));

    await expect(first).rejects.toThrow('shared failure');
    await expect(second).rejects.toThrow('shared failure');
    expect(await cache.get(loader)).toBe('ok');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('ttlMs <= 0：关闭缓存（每次实时加载），但 single-flight 仍生效', async () => {
    const cache = new TtlSingleFlightCache<number>(0);
    const loader = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    expect(await cache.get(loader)).toBe(1);
    expect(await cache.get(loader)).toBe(2); // 串行调用：不命中缓存
    expect(loader).toHaveBeenCalledTimes(2);

    // 并发仍合并：两个调用共享一次加载
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const gated = jest.fn(async () => {
      await gate;
      return 3;
    });
    const a = cache.get(gated);
    const b = cache.get(gated);
    release();
    expect(await Promise.all([a, b])).toEqual([3, 3]);
    expect(gated).toHaveBeenCalledTimes(1);
  });

  it('clear()：丢弃快照，下一次调用重新加载', async () => {
    const cache = new TtlSingleFlightCache<number>(60_000);
    const loader = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    expect(await cache.get(loader)).toBe(1);
    cache.clear();
    expect(await cache.get(loader)).toBe(2);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('clear() 在途期调用：旧 flight 的迟到结果不复活旧值（写缓存带身份校验）', async () => {
    const clock = makeClock();
    const cache = new TtlSingleFlightCache<string>(60_000, { now: clock.now });

    let releaseFirst!: (value: string) => void;
    const firstLoader = jest.fn(
      () => new Promise<string>((resolve) => (releaseFirst = resolve)),
    );

    const first = cache.get(firstLoader); // F1 在途
    cache.clear(); // 调用方要求忘记旧状态
    const second = cache.get(async () => 'new'); // 新一代 flight

    expect(await second).toBe('new');
    releaseFirst('stale'); // F1 迟到，晚于 F2
    expect(await first).toBe('stale'); // 调用方仍拿到自己那次的结果

    // 关键断言：缓存里是 F2 的 'new'，F1 的迟到值没有覆盖它
    clock.advance(1_000);
    const third = await cache.get(async () => 'should-not-run');
    expect(third).toBe('new');
  });

  it('观测：只在真正加载时触发 onLoad（key / durationMs / ok），命中与合流不额外上报', async () => {
    const clock = makeClock();
    const events: TtlSingleFlightCacheLoadEvent[] = [];
    const cache = new TtlSingleFlightCache<number>(60_000, {
      now: clock.now,
      key: 'board_digest.roundtable',
      onLoad: (event) => events.push(event),
    });

    // ① 真加载：loader 内推进时钟 250ms ⇒ durationMs = 250
    const loader = jest.fn(async () => {
      clock.advance(250);
      return 1;
    });
    expect(await cache.get(loader)).toBe(1);
    expect(events).toEqual([
      { key: 'board_digest.roundtable', durationMs: 250, ok: true },
    ]);

    // ② 命中：不产生事件
    clock.advance(1_000);
    expect(await cache.get(loader)).toBe(1);
    expect(events).toHaveLength(1);

    // ③ 失败也上报 ok=false（便于区分"慢"与"慢且失败"）
    clock.advance(60_000);
    const failing = jest.fn(async () => {
      clock.advance(5);
      throw new Error('boom');
    });
    await expect(cache.get(failing)).rejects.toThrow('boom');
    expect(events[1]).toEqual({ key: 'board_digest.roundtable', durationMs: 5, ok: false });

    // ④ 并发合流只产生一次事件（不是按调用次数上报）
    clock.advance(60_000);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = jest.fn(async () => {
      await gate;
      clock.advance(7);
      return 2;
    });
    const a = cache.get(slow);
    const b = cache.get(slow);
    release();
    expect(await Promise.all([a, b])).toEqual([2, 2]);
    expect(events).toHaveLength(3);
    expect(events[2]).toEqual({ key: 'board_digest.roundtable', durationMs: 7, ok: true });
  });
});

describe('parseBoardDigestRoundtableTtl', () => {
  it('缺省：无 env（undefined / 空串）→ 60s', () => {
    expect(parseBoardDigestRoundtableTtl(undefined)).toBe(BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS);
    expect(parseBoardDigestRoundtableTtl('')).toBe(BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS);
    expect(parseBoardDigestRoundtableTtl('   ')).toBe(BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS);
    expect(BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS).toBe(60_000);
  });

  it('合法值：取整后生效（含显式 0 = 关闭缓存）', () => {
    expect(parseBoardDigestRoundtableTtl('1000')).toBe(1000);
    expect(parseBoardDigestRoundtableTtl('1500.9')).toBe(1500);
    expect(parseBoardDigestRoundtableTtl('0')).toBe(0);
  });

  it('非法值一律回落缺省（配置写错不得静默改语义）', () => {
    for (const raw of ['abc', 'NaN', 'Infinity', '-1', '1e999']) {
      expect(parseBoardDigestRoundtableTtl(raw)).toBe(BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS);
    }
  });
});
