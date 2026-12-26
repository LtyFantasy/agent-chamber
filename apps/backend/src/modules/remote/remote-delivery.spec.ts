import { randomUUID } from 'node:crypto';
import { deliveryOutcome } from './remote-delivery.service';
import { eligible, type Destination } from './remote-posts.service';
import {
  bindingSchema,
  deviceCommandSchema,
  commandRequestSchema,
  topicReminder,
} from '@agent-chamber/remote-protocol';

const id = randomUUID();
const ready: Destination = {
  recipient: randomUUID(),
  endpoint: id,
  lease: id,
  version: id,
  nativeId: 'native',
  installationId: 'install',
  workspaceId: 'space',
  runtimeId: 'runtime',
  phase: 'active',
  turnId: 'active',
  blocked: false,
  wake: false,
  steer: true,
  capabilities: {
    send: true,
    busySend: 'steer',
    resume: true,
    stop: true,
    approve: true,
    access: { approval: 'on-request', sandbox: 'workspaceWrite' },
  },
};
const receipt = { commandId: id, state: 'applied', delivery: 'steer', turnId: 'active' } as const;

describe('fixed Topic input', () => {
  it('requires distinct opt-ins even when active and rejects stale or unknown access', () => {
    expect(eligible(ready, 'immediate')).toBeNull();
    expect(eligible(ready, 'when_idle')).toBe('unavailable');
    expect(eligible({ ...ready, phase: 'idle', turnId: null }, 'immediate')).toBe('unavailable');
    expect(eligible({ ...ready, steer: false }, 'immediate')).toBe('unsupported');
    expect(eligible({ ...ready, phase: 'input' }, 'immediate')).toBe('waiting_for_human');
    expect(
      eligible(
        { ...ready, capabilities: { ...ready.capabilities, access: undefined } },
        'immediate',
      ),
    ).toBe('unsupported');
  });
  it('validates the entire device template while the human command schema excludes it', () => {
    const notification = { topicId: randomUUID(), messageId: randomUUID() };
    const { nativeId, installationId, workspaceId, runtimeId } = ready;
    const command = {
      target: { nativeId, installationId, workspaceId, runtimeId },
      commandId: id,
      notification,
      expiresAt: new Date().toISOString(),
      action: {
        kind: 'send',
        mode: 'auto',
        text: topicReminder(notification),
        expectedTurnId: null,
      },
    };
    expect(deviceCommandSchema.safeParse(command).success).toBe(true);
    for (const override of [
      { text: 'spoofed' },
      { confirmUnknownAccess: true },
      { kind: 'stop' },
    ]) {
      expect(
        deviceCommandSchema.safeParse({ ...command, action: { ...command.action, ...override } })
          .success,
      ).toBe(false);
    }
    expect(
      commandRequestSchema.safeParse({
        commandId: id,
        sessionId: id,
        expectedRuntimeId: runtimeId,
        action: command.action,
        notification,
      }).success,
    ).toBe(false);
  });
  it('does not upgrade old grants, implicit readers or an invalid message budget', () => {
    const base = { agentId: randomUUID(), version: null, primary: false, readerIds: [id] };
    const g = {
      readerId: id,
      messageLimit: 0,
      activity: false,
      notify: false,
      wake: false,
      steer: false,
      topicIds: [],
    };
    expect(bindingSchema.parse(base)).toEqual(base);
    for (const extra of [
      { readerId: randomUUID() },
      { wake: true },
      { steer: true },
      { messageLimit: 101 },
      { messageLimit: -1 },
      { topicIds: [id, id] },
    ]) {
      expect(bindingSchema.safeParse({ ...base, permissions: [{ ...g, ...extra }] }).success).toBe(
        false,
      );
    }
  });
  it('does not invent steer confirmation from accepted, mismatched or lost receipts', () => {
    expect(deliveryOutcome(receipt, 'active', 'claimed')).toBe('applied');
    expect(deliveryOutcome(receipt, 'changed', 'claimed')).toBe('unknown');
    expect(deliveryOutcome(receipt, 'active', 'queued')).toBe('unknown');
    expect(
      deliveryOutcome({ ...receipt, state: 'unknown', delivery: 'queue' }, 'active', 'claimed'),
    ).toBe('unknown');
    expect(deliveryOutcome({ ...receipt, delivery: 'native' }, 'active', 'claimed')).toBe(
      'accepted',
    );
    expect(deliveryOutcome({ ...receipt, delivery: 'queue' }, 'active', 'claimed')).toBe('queued');
    expect(deliveryOutcome({ ...receipt, state: 'accepted' }, 'active', 'claimed')).toBe(
      'accepted',
    );
  });
});
