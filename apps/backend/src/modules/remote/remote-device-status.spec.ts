import type { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { deviceFrameSchema, remoteDeviceStatusSchema } from '@agent-chamber/remote-protocol';
import { RemoteSignals, type Channel } from './remote.signals';
import { RemoteDeviceStatusService } from './remote-device-status.service';
import type { RemoteStore } from './remote.store';

const sample = {
  os: 'Linux',
  arch: 'x64',
  cpu: { model: 'Test', cores: 4, usage: 22.5 },
  memory: { totalBytes: 8192, availableBytes: 2048 },
  uptimeSeconds: 600,
  sampledAt: '2026-12-28T01:02:03.000Z',
};

function fixture() {
  const send = jest.fn();
  const channel: Channel = {
    ownerId: randomUUID(),
    endpointId: randomUUID(),
    leaseId: randomUUID(),
    deviceStatus: true,
    socket: { readyState: 1, bufferedAmount: 0, send, close: jest.fn() } as unknown as WebSocket,
  };
  const { endpointId, leaseId } = channel;
  const transaction = jest.fn().mockResolvedValue([{ name: 'Device', leaseId }]);
  const store = { transaction } as unknown as RemoteStore;
  const signals = new RemoteSignals(store, {} as JwtService);
  signals.register(channel);
  const read = () => signals.sampleDevice(endpointId, leaseId);
  const requestId = () => JSON.parse(send.mock.calls.at(-1)![0]).requestId as string;
  const reply = () => ({
    type: 'deviceStatus' as const,
    requestId: requestId(),
    snapshot: sample,
    elapsedMs: 250,
  });
  return {
    signals,
    channel,
    read,
    reply,
    send,
    transaction,
    service: new RemoteDeviceStatusService(store, signals),
  };
}

describe('RH-40 one-shot device status', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('shares only a pending probe and fences other sockets, stale replies and sampling time', async () => {
    jest.useFakeTimers();
    const { signals, channel, read, reply, send } = fixture();
    expect(send).not.toHaveBeenCalled();
    const pending = read();
    expect(read()).toBe(pending);
    expect(send).toHaveBeenCalledTimes(1);
    const frame = reply();
    signals.receiveStatus({ ...channel }, frame);
    signals.receiveStatus(channel, { ...frame, requestId: randomUUID() });
    expect(read()).toBe(pending);
    jest.advanceTimersByTime(275);
    signals.receiveStatus(channel, frame);
    await expect(pending).resolves.toEqual({ status: 'online', ...sample, latencyMs: 25 });
    const fresh = read();
    expect(reply().requestId).not.toBe(frame.requestId);
    signals.receiveStatus(channel, frame);
    jest.advanceTimersByTime(6_000);
    await expect(fresh).resolves.toEqual({ status: 'timeout' });
    expect(channel.sampling).toBeUndefined();
  });

  it('finishes on replacement and never polls old peers or an offline lease', async () => {
    const { signals, channel, read, send } = fixture();
    const pending = read();
    const replacement = {
      ...channel,
      sampling: undefined,
      leaseId: randomUUID(),
      deviceStatus: false,
    };
    signals.register(replacement);
    await expect(pending).resolves.toEqual({ status: 'offline' });
    signals.disconnect(channel);
    await expect(read()).resolves.toEqual({ status: 'offline' });
    await expect(signals.sampleDevice(channel.endpointId, replacement.leaseId)).resolves.toEqual({
      status: 'unsupported',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rechecks each reader after sampling and does not expose a reading after revocation', async () => {
    const { service, transaction, signals, reply, channel } = fixture();
    const pending = service.read({ readerId: randomUUID() }, channel.endpointId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    transaction.mockResolvedValueOnce([]);
    signals.receiveStatus(channel, reply());
    await expect(pending).rejects.toMatchObject({ status: 404 });
  });

  it('does not serve bogus capacity, unknown fields, or stale data on an error', async () => {
    const { channel, read, reply, signals } = fixture();
    const result = read();
    const bad = { ...sample, memory: { totalBytes: 8, availableBytes: 9 } };
    signals.receiveStatus(channel, { ...reply(), snapshot: bad });
    await expect(result).resolves.toEqual({ status: 'unavailable' });
    expect(
      deviceFrameSchema.safeParse({ ...reply(), snapshot: { ...sample, path: 'x' } }).success,
    ).toBe(false);
    expect(
      remoteDeviceStatusSchema.safeParse({
        endpointId: channel.endpointId,
        name: 'Device',
        status: 'offline',
        ...sample,
      }).success,
    ).toBe(false);
  });
});
