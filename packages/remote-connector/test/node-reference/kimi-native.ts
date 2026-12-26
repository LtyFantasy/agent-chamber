/**
 * AGENT-CODE-HOOK | Remote Harness §3.5、§4.2、RH-22
 * KAP 1.0 sends the current goal and running tasks on subscription to main.
 * Never infer either from prompts, tool names, agent transcripts or the idle signal.
 */
import { createHash, randomUUID } from 'node:crypto';
import { toUSVString } from 'node:util';
import type { GoalOperation, NativeGoal, NativeSessionTools } from '@agent-chamber/remote-protocol';
import { record, type KapHost, type KapRecord } from './kimi-kap';

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function goalIdentity(goal: KapRecord) {
  // Desktop 1.7.2 omits goal_id. Include untruncated text for local comparisons,
  // but expose only an opaque revision. Counters are not goal lifecycle changes.
  if (typeof goal.objective !== 'string' || !goal.objective.trim()) return;
  return createHash('sha256')
    .update(JSON.stringify([goal.goal_id, goal.objective, goal.completion_criterion]))
    .digest('hex');
}

function goalStatus(status: unknown): NativeGoal['status'] {
  return status === 'active' || status === 'paused' || status === 'blocked' || status === 'complete'
    ? status
    : 'unknown';
}

/** Re-read the native main agent without replaying any conversation events into the live channel.
 * KAP 1.0 has no GET goal or conditional profile write. A separate short subscription always
 * receives a new goal snapshot, including an explicit goal frame with no value after a clear. */
export function freshKimiGoal(host: KapHost, sessionId: string): Promise<KapRecord> {
  return new Promise((resolve, reject) => {
    const socket = host.subscribe();
    const requestId = randomUUID();
    let subscribed = false;
    const stop = () => {
      clearTimeout(timer);
      socket.terminate();
      reject(Error('Kimi goal unavailable'));
    };
    const timer = setTimeout(stop, 3000);
    socket.on('error', stop);
    socket.on('close', stop);
    socket.on('open', () => {
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          request_id: requestId,
          session_id: sessionId,
          agent_ids: ['main'],
        }),
      );
    });
    socket.on('message', (data) => {
      try {
        const event = record(JSON.parse(data.toString()));
        if (event.type === 'response' && event.request_id === requestId) {
          if (event.code !== 0) return stop();
          subscribed = true;
        }
        if (!subscribed || event.session_id !== sessionId || event.agent_id !== 'main') return;
        if (event.type === 'goal') {
          const goal = record(event.goal);
          clearTimeout(timer);
          resolve(goal);
          socket.terminate();
        }
      } catch {
        stop();
      }
    });
  });
}

export class KimiNative {
  private readonly tasks = new Map<string, 'running' | 'ended' | 'unknown'>();
  private fullList = false;
  private subagents?: NativeSessionTools['subagents'];
  private identity?: string;
  private goal?: NativeGoal;
  private cleared = false;
  private tower = false;
  private canRename = false;

  profile(detail: KapRecord) {
    this.canRename =
      typeof detail.title === 'string' &&
      detail.title.length <= 512 &&
      !detail.title.includes('\0');
    return this.canRename ? (detail.title as string) : undefined;
  }

  agent(frame: KapRecord) {
    this.tower = frame.tower_mode === true;
  }

  goalFrame(value: unknown) {
    this.cleared = value === undefined || value === null;
    const raw = value && typeof value === 'object' ? (value as KapRecord) : {};
    const identity = goalIdentity(raw);
    if (!identity) {
      this.identity = this.goal = undefined;
      return;
    }
    const status = goalStatus(raw.status);
    const same = this.goal && this.identity === identity && this.goal.status === status;
    const objective = toUSVString((raw.objective as string).replaceAll('\0', '').trim());
    if (!objective) {
      this.identity = this.goal = undefined;
      return;
    }
    const ms = count(raw.wall_clock_ms);
    const budget = raw.budget as KapRecord | undefined;
    const tokenBudget = count(budget?.token_budget);
    this.goal = {
      revision: same ? this.goal!.revision : randomUUID(),
      objective: objective.slice(0, 4096).replace(/[\uD800-\uDBFF]$/, ''),
      ...(objective.length > 4096 && { truncated: true }),
      status,
      operations: [],
      ...(count(raw.tokens_used) !== undefined && { tokensUsed: count(raw.tokens_used) }),
      ...(count(raw.turns_used) !== undefined && { turnsUsed: count(raw.turns_used) }),
      ...(tokenBudget && { tokenBudget }),
      ...(ms !== undefined && { timeUsedSeconds: Math.floor(ms / 1000) }),
    };
    this.identity = identity;
  }

  /** Compare the complete native objective before posting. Never send an expected ID as prose. */
  matches(fresh: KapRecord) {
    return (
      !!this.goal && goalIdentity(fresh) === this.identity && fresh.status === this.goal.status
    );
  }

  applied(fresh: KapRecord, operation: GoalOperation) {
    if (operation === 'cancel') return this.cleared;
    return (
      this.identity === goalIdentity(fresh) &&
      this.goal?.status === (operation === 'pause' ? 'paused' : 'active')
    );
  }

  taskFrame(frame: KapRecord) {
    // task.list is a replacement for currently running tasks, not the full history.
    // Keep previously witnessed dispatches. An ended frame never counts as running.
    if (frame.type === 'task.list') {
      this.fullList = Array.isArray(frame.tasks);
      if (Array.isArray(frame.tasks)) {
        for (const id of this.tasks.keys()) this.tasks.set(id, 'ended');
        for (const task of frame.tasks)
          if (task && typeof task === 'object') this.task(task as KapRecord);
      }
    } else this.task(frame);
    // Cache the aggregate so streaming text deltas don't walk the whole task history.
    if (!this.tasks.size) return;
    const values = [...this.tasks.values()];
    this.subagents = {
      dispatched: this.tasks.size,
      ...(this.fullList &&
        !values.includes('unknown') && {
          running: values.filter((v) => v === 'running').length,
        }),
    };
  }

  private task(task: KapRecord) {
    if (
      task.kind !== 'subagent' ||
      typeof task.task_id !== 'string' ||
      !task.task_id ||
      task.task_id.length > 256
    )
      return;
    if (!this.tasks.has(task.task_id) && this.tasks.size >= 10000) {
      this.fullList = false;
      return;
    }
    this.tasks.set(
      task.task_id,
      task.status === 'ended'
        ? 'ended'
        : task.status === 'running' && task.phase !== 'suspended'
          ? 'running'
          : 'unknown',
    );
  }

  tools(writable: boolean): NativeSessionTools | undefined {
    const tools: NativeSessionTools = {};
    if (writable && this.canRename) tools.rename = true;
    if (this.goal) {
      const operations: GoalOperation[] = [];
      const { status } = this.goal;
      if (writable && status === 'active') operations.push('pause', 'cancel');
      if (writable && (status === 'paused' || status === 'blocked')) {
        // The Desktop composer also exits Tower on resume. Do not silently switch modes.
        if (!this.tower) operations.push('resume');
        operations.push('cancel');
      }
      tools.goal = { ...this.goal, operations };
    }
    if (this.subagents) tools.subagents = this.subagents;
    return Object.keys(tools).length ? tools : undefined;
  }
}
