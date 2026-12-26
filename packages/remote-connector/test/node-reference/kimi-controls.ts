/**
 * AGENT-CODE-HOOK | Remote Harness §3.5、§9.3、§12.17
 * 仅消费当前 KAP 中已配置的模型别名和档位。压缩与用户输入严格分离。
 */
import {
  type RemoteControls,
  type RemoteSettingChange,
  type DeviceSession,
} from '@agent-chamber/remote-protocol';
import { record, rows, type KapHost, type KapRecord } from './kimi-kap';

type Models = NonNullable<RemoteControls['models']>;
type Progress = NonNullable<RemoteControls['compaction']>;

/** Never project provider secrets, URLs, display Markdown or the global config object. */
function option(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 256 &&
    /^[\p{L}\p{N}_.+/@: -]+$/u.test(value) &&
    !/(?:https?:|^sk-|^ask_|^rh1_|bearer |[a-z\d_-]{60})/i.test(value) &&
    value.trim() === value &&
    !!value
  );
}

export async function kimiModels(host: KapHost): Promise<Models> {
  const models: Models = [];
  const items = rows((await host.api('models')).items);
  for (const item of items) {
    if (!option(item.model) || models.some((m) => m.id === item.model)) continue;
    const efforts = Array.isArray(item.support_efforts) ? item.support_efforts.filter(option) : [];
    models.push({ id: item.model, efforts: [...new Set(efforts)].slice(0, 16) });
    if (models.length === 64) break;
  }
  return models;
}

/** No ambient mode changes on text submission. A model and its effort go in the same update. */
export function profilePatch(change: RemoteSettingChange) {
  switch (change.type) {
    case 'access':
      return { permission_mode: change.value };
    case 'model':
      return { model: change.value, ...(change.effort && { thinking: change.effort }) };
    case 'effort':
      return { thinking: change.value };
  }
}
export function profileMatches(s: DeviceSession, change: RemoteSettingChange) {
  const c = s.capabilities.controls;
  if (change.type === 'access') return s.capabilities.access?.nativeMode === change.value;
  if (change.type === 'effort') return c?.effort === change.value;
  return c?.model === change.value && (!change.effort || c.effort === change.effort);
}

/**
 * KAP 2.10.1 omits prompt_id from a completed compaction. Observe only the live
 * manual system turn after the idle→compacting transition on this subscription.
 * Latch early events but never infer success from an idle transition or acceptance.
 */
export class KimiCompaction {
  private started = false;
  private admitted = false;
  private finished?: Progress['status'];
  private systemTurn?: string;
  private result?: 'completed' | 'failed';
  private timer?: NodeJS.Timeout;
  constructor(
    readonly commandId: string,
    private readonly update: (progress: Progress) => void,
  ) {}
  admit() {
    this.admitted = true;
    this.timer = setTimeout(() => this.settle('unknown'), 120_000);
    this.update({ commandId: this.commandId, status: 'running' });
    if (this.finished) this.settle(this.finished);
  }
  event(frame: KapRecord) {
    if (this.finished) return;
    if (frame.type === 'agent') {
      if (frame.compacting === true) this.started = true;
      else if (this.started && frame.compacting === false) this.settle('unknown');
    }
    if (!this.started) return;
    if (frame.type === 'turn.started') {
      const turn = record(frame.turn);
      if (turn.kind === 'system' && typeof turn.turn_id === 'string')
        this.systemTurn = turn.turn_id;
      else this.settle('unknown');
    }
    if (this.systemTurn && frame.type === 'item.ended' && frame.turn_id === this.systemTurn) {
      const item = record(frame.item);
      if (
        item.kind === 'compaction' &&
        item.type === 'system' &&
        item.trigger === 'manual' &&
        item.status === 'ended' &&
        (item.prompt_id === undefined || item.prompt_id === this.commandId)
      ) {
        if (item.outcome === 'completed') this.result = 'completed';
        if (item.outcome === 'failed' || item.outcome === 'interrupted') this.result = 'failed';
      }
    }
    if (this.systemTurn && frame.type === 'turn.ended') {
      const turn = record(frame.turn);
      if (
        turn.turn_id === this.systemTurn &&
        turn.kind === 'system' &&
        turn.status === 'ended' &&
        this.result
      ) {
        this.settle(turn.outcome === 'completed' ? this.result : 'failed');
      }
    }
  }
  private settle(status: Progress['status']) {
    this.finished = status;
    clearTimeout(this.timer);
    if (this.admitted) this.update({ commandId: this.commandId, status });
  }
  close() {
    clearTimeout(this.timer);
  }
}
