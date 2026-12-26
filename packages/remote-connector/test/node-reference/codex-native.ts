/** Remote Harness §12.31. The thread and agent identities never leave this process. */
import { createHash } from 'node:crypto';
import type { NativeGoal, NativeSessionTools } from '@agent-chamber/remote-protocol';

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A status change invalidates a pending button. Accounting ticks alone do not. */
export function nativeGoal(threadId: string, value: unknown): NativeGoal | undefined {
  if (!value || typeof value !== 'object') return;
  const {
    threadId: id,
    objective,
    status,
    createdAt,
    tokensUsed,
    tokenBudget,
    timeUsedSeconds,
  } = value as Record<string, unknown>;
  if (id !== threadId || typeof objective !== 'string' || !objective.trim()) return;
  const known =
    status === 'active' ||
    status === 'paused' ||
    status === 'blocked' ||
    status === 'usageLimited' ||
    status === 'budgetLimited' ||
    status === 'complete'
      ? status
      : 'unknown';
  const clean = objective.trim().replace(/[\u0000\ud800-\udfff]/gu, '\uFFFD');
  return {
    revision: createHash('sha256')
      .update(JSON.stringify([id, createdAt, objective, known, tokenBudget]))
      .digest('hex'),
    status: known,
    objective: clean.slice(0, 4096).replace(/[\uD800-\uDBFF]$/, ''),
    ...(clean.length > 4096 && { truncated: true }),
    ...(count(tokensUsed) && { tokensUsed }),
    ...(count(timeUsedSeconds) && { timeUsedSeconds }),
    ...(count(tokenBudget) && tokenBudget > 0 && { tokenBudget }),
    operations:
      !count(createdAt) || known === 'complete' || known === 'unknown'
        ? []
        : known === 'active'
          ? ['pause', 'cancel']
          : known === 'paused'
            ? ['resume', 'cancel']
            : ['cancel'],
  };
}

/** A completed spawn call proves dispatch, not agent completion. Do not retain its arguments. */
export class CodexChildren {
  private readonly agents = new Map<string, boolean | undefined>();
  private turn?: string;
  private readonly finished = new Set<string>();
  private readonly turns = new Map<string, string>();

  /** 0.179 broadcasts children on their own thread. Match only a proven direct
   * recipient, never interpret its items, and ignore a previous turn's late stop. */
  lifecycle(id: string, turnId: string, running: boolean) {
    if (!this.agents.has(id) || !turnId || turnId.length > 256) return false;
    const previous = this.turns.get(id);
    if (running) {
      if (previous === turnId) return false;
      this.finished.delete(id);
    } else {
      if (previous && previous !== turnId) return false;
      this.finished.add(id);
    }
    this.turns.set(id, turnId);
    this.agents.set(id, running);
    return true;
  }
  reset(turnId: string | null) {
    if (this.turn !== turnId) {
      this.agents.clear();
      this.finished.clear();
      this.turns.clear();
      this.turn = turnId ?? undefined;
    }
  }

  record(parent: string, raw: unknown, historical = false) {
    if (!this.turn || !raw || typeof raw !== 'object') return;
    const item = raw as Record<string, unknown>;
    const set = (id: unknown, running: boolean | undefined, spawn = false) => {
      if (typeof id !== 'string' || !id || id.length > 256 || id === parent) return;
      if (!this.agents.has(id) && (!spawn || this.agents.size >= 256)) return;
      if (this.finished.has(id)) return;
      // A dispatch recovered after reconnect says nothing about current liveness.
      if (historical && running === true) running = undefined;
      if (running === false) this.finished.add(id);
      if (running !== undefined || !this.agents.has(id)) this.agents.set(id, running);
    };
    if (item.type === 'subAgentActivity') {
      if (item.kind === 'started') {
        if (typeof item.agentThreadId === 'string') this.finished.delete(item.agentThreadId);
        set(item.agentThreadId, true, true);
      }
      if (item.kind === 'completed' || item.kind === 'interrupted') set(item.agentThreadId, false);
    } else if (item.type === 'collabAgentToolCall' && item.senderThreadId === parent) {
      if (
        item.tool === 'spawnAgent' &&
        item.status === 'completed' &&
        Array.isArray(item.receiverThreadIds)
      )
        for (const id of item.receiverThreadIds) set(id, undefined, true);
      if (
        ['resumeAgent', 'followupTask', 'sendInput'].includes(String(item.tool)) &&
        item.status === 'completed' &&
        Array.isArray(item.receiverThreadIds)
      ) {
        for (const id of item.receiverThreadIds) {
          if (this.finished.delete(id)) this.agents.set(id, undefined);
        }
      }
      // A follow-up call can report the PREVIOUS turn's result. Only the next
      // turn/started (or a fresh lifecycle observation) establishes a restart.
      if (item.tool === 'sendInput' || item.tool === 'followupTask' || item.tool === 'resumeAgent')
        return;
      if (item.agentsStates && typeof item.agentsStates === 'object') {
        for (const [id, entry] of Object.entries(item.agentsStates)) {
          switch (entry?.status) {
            case 'running':
            case 'pendingInit':
              set(id, true);
              break;
            case 'completed':
            case 'errored':
            case 'shutdown':
            case 'interrupted':
              set(id, false);
          }
        }
      }
    }
  }

  snapshot(): NativeSessionTools['subagents'] {
    const dispatched = this.agents.size;
    if (!dispatched) return;
    const statuses = [...this.agents.values()];
    return statuses.includes(undefined)
      ? { dispatched }
      : { dispatched, running: statuses.filter(Boolean).length };
  }
}
