/**
 * AGENT-CODE-HOOK | Remote Harness §12.16、§12.29
 * Kimi wire 1.5 仅投影 main 的用户消息和文字回复。KAP 2.10 的 turn_id 取决于
 * 原生轮次顺序及首个实际消息时间，不能用 promptId、wire 行号或文本代替。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { RemoteMessage } from '@agent-chamber/remote-protocol';
import { record, type KapRecord } from './kimi-kap';
import { key, visible } from './kimi-projection';
import { openKimiFile } from './kimi-offline';

/** 云端只保留 id，不能由远程调用者指定文件位置或跨日志版本翻页。 */
export interface KimiCursor {
  id: string;
  stamp: string;
  before: number;
}

const pageSize = 50;
const maxLine = 16 * 1024 * 1024;

function milliseconds(time: unknown) {
  if (
    typeof time !== 'number' ||
    !Number.isSafeInteger(time) ||
    !Number.isFinite(new Date(time).getTime())
  )
    throw new Error('Invalid Kimi timestamp');
  return time;
}

/** 原生追加日志可能在写入中。缺尾行、格式不明或超长记录时不发布猜测的 ID。 */
async function* events(path: string, stamp: string, live: () => boolean) {
  const file = await openKimiFile(path, stamp);
  const stream = file.createReadStream({ encoding: 'utf8' });
  let pending = '';
  for await (const chunk of stream) {
    if (!live()) throw new Error('Expired Kimi read');
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    if (pending.length > maxLine) throw new Error('Invalid Kimi record');
    for (const line of lines) {
      if (!line.trim()) continue;
      if (line.length > maxLine) throw new Error('Invalid Kimi record');
      yield record(JSON.parse(line));
    }
  }
  if (pending.trim()) yield record(JSON.parse(pending));
}

function userText(message: KapRecord) {
  if (!Array.isArray(message.content)) return;
  const parts = message.content.map(record);
  // 文件路径和压缩提示在原生 KAP 中是附件描述，技能和 Hook 指令仅进入模型上下文。
  const skills = record(message.origin).skillActivations;
  let skip =
    Array.isArray(skills) &&
    !parts.some((p) => p.meta && record(p.meta).source === 'skill activation')
      ? skills.length
      : 0;
  const text: string[] = [];
  for (const part of parts) {
    if (part.type !== 'text' || typeof part.text !== 'string' || part.meta != null) continue;
    if (skip > 0) {
      skip--;
      continue;
    }
    if (
      /^(Attached (?:file|image|audio|video) |<system>Image compressed to fit model limits:)/.test(
        part.text,
      )
    )
      continue;
    text.push(part.text);
  }
  return text.join('\n');
}

export async function kimiHistory(
  source: { wire: string; wireStamp: string; stamp: string },
  cursor: KimiCursor | undefined,
  live: () => boolean,
): Promise<{ messages: RemoteMessage[]; next: KimiCursor | undefined }> {
  const { wire, wireStamp, stamp } = source;
  if (cursor && cursor.stamp !== stamp) throw new Error('Stale Kimi history');
  // 只留一个窗口，前缀只用来还原原生轮次序号。游标和适配器从不保存对话文本。
  const messages: RemoteMessage[] = [];
  // KAP 的 undo 按用户输入（含插话）计数。只保存回退位置，撤回的消息不进入输出。
  const anchors: { ordinal: number; count: number }[] = [];
  const until = cursor?.before ?? Infinity;
  let count = 0,
    ordinal = 0;
  let header = false,
    compacting = false,
    steer = false;
  let turn: { id: string; number: unknown } | undefined;
  let prompt: { id: unknown; number: unknown } | undefined;
  let step: { id: string; time: number; parts: number } | undefined;
  function begin(time: number, number: unknown) {
    const identity = ['main', ordinal++, time].join('\n');
    const id = 't_' + createHash('sha1').update(identity).digest('hex').slice(0, 12);
    turn = { id, number };
    prompt = step = undefined;
    return turn;
  }
  function add(id: unknown, role: 'user' | 'assistant', text: unknown, time: number) {
    if (
      !turn ||
      typeof id !== 'string' ||
      !key(id) ||
      !/^[a-zA-Z0-9._:-]{1,220}$/.test(id) ||
      typeof text !== 'string' ||
      !text
    )
      return;
    if (count++ >= until) return;
    const turnId = turn.id;
    messages.push({
      turnId,
      messageId: turnId + ':' + id,
      role,
      at: new Date(time).toISOString(),
      status: 'completed',
      ...visible(text),
    });
    if (messages.length > pageSize) messages.shift();
  }
  for await (const e of events(wire, wireStamp, live)) {
    if (!header) {
      if (e.type !== 'metadata' || e.protocol_version !== '1.5')
        throw new Error('Unsupported Kimi history');
      header = true;
      continue;
    }
    if (e.agentId !== 'main') continue;
    switch (e.type) {
      case 'turn.prompt':
        prompt = { number: e.turnId, id: e.promptId };
        break;
      case 'turn.steer':
        steer = true;
        break;
      case 'turn.ended':
        if (prompt?.number === e.turnId) prompt = undefined;
        if (turn?.number === e.turnId) turn = step = undefined;
        steer = false;
        break;
      case 'context.append_message': {
        const message = record(e.message);
        if (message.role !== 'user') break;
        const origin = record(message.origin ?? {});
        if (origin.kind === 'injection') break;
        if (origin.kind === 'compaction_summary') {
          if (!turn) ordinal++;
          break;
        }
        if (
          (origin.kind === 'system_trigger' || origin.kind === 'retry') &&
          !prompt &&
          origin.name !== 'goal_continuation' &&
          origin.name !== 'subagent'
        )
          break;
        if (
          (origin.kind === 'skill_activation' || origin.kind === 'plugin_command') &&
          origin.trigger !== 'user-slash'
        )
          break;
        const time = milliseconds(e.time);
        const id = message.id ?? prompt?.id;
        const inTurn =
          origin.inTurn === true ||
          (!prompt &&
            (steer ||
              ['task', 'background_task', 'task_notification'].includes(String(origin.kind))));
        const standalone = !prompt && !(inTurn && turn);
        if (
          origin.kind === 'user' ||
          origin.kind === undefined ||
          origin.kind === 'skill_activation' ||
          origin.kind === 'plugin_command'
        )
          anchors.push({ ordinal, count });
        if (!inTurn || !turn) begin(time, prompt?.number);
        if (origin.kind === 'user') add(id, 'user', userText(message), time);
        if (standalone) turn = undefined;
        steer = false;
        break;
      }
      case 'context.append_loop_event': {
        const event = record(e.event);
        if (event.type === 'step.begin' && typeof event.uuid === 'string') {
          const time = milliseconds(e.time);
          const number = Number(event.turnId);
          if (!turn || (turn.number !== undefined && Number(turn.number) !== number))
            begin(time, number);
          step = { id: event.uuid, time, parts: 0 };
        } else if (event.type === 'content.part' && step && event.stepUuid === step.id) {
          const block = event.block ?? step.parts;
          step.parts++;
          const part = record(event.part);
          if (Number.isSafeInteger(block) && part.type === 'text')
            add(
              step.id + ':' + block,
              'assistant',
              part.text,
              milliseconds(event.startedAt ?? step.time),
            );
        }
        break;
      }
      case 'full_compaction.begin':
        compacting = true;
        break;
      case 'full_compaction.cancel':
      case 'full_compaction.complete':
        if (compacting && !turn && (e.type === 'full_compaction.complete' || e.error)) ordinal++;
        compacting = false;
        break;
      case 'context.apply_compaction':
        if (!compacting && !turn) ordinal++;
        break;
      case 'context.clear':
        anchors.length = messages.length = ordinal = count = 0;
        steer = compacting = false;
        turn = prompt = step = undefined;
        break;
      case 'context.undo': {
        if (typeof e.count !== 'number' || !Number.isSafeInteger(e.count) || e.count <= 0)
          throw new Error('Invalid Kimi undo');
        const target = anchors.at(-e.count);
        if (!target) break;
        const removed = Math.min(until, count) - Math.min(until, target.count);
        messages.length = Math.max(0, messages.length - removed);
        anchors.length -= e.count;
        count = target.count;
        ordinal = target.ordinal;
        turn = prompt = step = undefined;
        steer = false;
        break;
      }
      case 'forked':
        // 继承边界只能由在场的 KAP 确认，不能放出原会话的消息。
        throw new Error('Kimi history requires native reconciliation');
    }
  }
  if (!header || (cursor && count < cursor.before)) throw new Error('Invalid Kimi history');
  // 一次大撤回可能清空整个尾页，只按已确认的剩余数量补读一次。
  if (!cursor && count && !messages.length)
    return kimiHistory(source, { id: randomUUID(), stamp, before: count }, live);
  const before = (cursor?.before ?? count) - messages.length;
  return { messages, next: before > 0 ? { id: randomUUID(), stamp, before } : undefined };
}
