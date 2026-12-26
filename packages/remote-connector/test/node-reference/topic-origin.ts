/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Topic 原路寻址
 * [代码职责] 只识别 Chamber MCP 真实成功回执中的一次性凭据。
 * [权威文档] Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §3.3–4、§8.2、§9.2
 * [关键不变量] 不遍历正文、参数或历史。来源只经当前设备租约送达，不能随更新或回执重放。
 * [修改检查]
 *   □ 核对原生工具、结果结构与服务端证明消费条件
 *   □ 回归 session.test.cjs 和 connector.test.cjs
 *   □ 同步权威文档中对应的 AGENT-DOC-HOOK
 *   □ 缺证时只保留普通 Topic 消息
 * =============================================================================
 */
import type { DeviceFrame, DeviceSession } from '@agent-chamber/remote-protocol';

export type TopicOrigin = Extract<DeviceFrame, { type: 'origin' }>;
export type TopicReceipt = Pick<TopicOrigin, 'messageId' | 'proof'>;
export const chamberPostTool = 'mcp__chamber__topic_controller_send_message';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 调用方已核对实时主会话、当前轮次与工具身份。这里仅解开 Chamber MCP 的结果信封。 */
export function chamberOriginProof(
  session: DeviceSession,
  result: Record<string, unknown>,
): TopicOrigin | undefined {
  return liveOrigin(session, chamberReceipt(result));
}

/** Only the active adapter supplies the route. IPC never chooses a remote target. */
export function liveOrigin(session: DeviceSession, receipt: unknown): TopicOrigin | undefined {
  if (!record(receipt) || !session.turnId || session.phase !== 'active') return;
  // Claude's synchronous display hook imports the receipt parser too.
  // Leave the protocol and schemas in the long-running connector only.
  const { deviceFrameSchema } =
    require('@agent-chamber/remote-protocol') as typeof import('@agent-chamber/remote-protocol');
  const { installationId, workspaceId, nativeId, runtimeId, turnId } = session;
  const frame = deviceFrameSchema.safeParse({
    type: 'origin',
    target: { installationId, workspaceId, nativeId, runtimeId },
    turnId,
    messageId: receipt.messageId,
    proof: receipt.proof,
  });
  if (frame.success && frame.data.type === 'origin') return frame.data;
}

/** Minimize data in the hook subprocess before crossing authenticated local IPC. */
export function chamberReceipt(result: Record<string, unknown>): TopicReceipt | undefined {
  if (result.isError || result.error != null || result.idempotentReplay) return;
  // MCP 可能同时返回 structuredContent 和对应的文本 JSON。不能用冲突证据任选其一。
  const responses: unknown[] = [];
  if (result.structuredContent != null) responses.push(result.structuredContent);
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (!record(part) || part.type !== 'text' || typeof part.text !== 'string') continue;
      try {
        responses.push(JSON.parse(part.text));
      } catch {
        // 普通说明文字不参与寻址，也不尝试截取其中的 JSON 片段。
      }
    }
  }
  let receipt: TopicReceipt | undefined;
  for (let value of responses) {
    // 仅接受投影本身，或 HTTP / MCP 的至多两层 data 信封，不搜索 content、metadata 等字段。
    for (let depth = 0; depth <= 2 && record(value); depth++) {
      if (
        value.idempotentReplay ||
        value.isError ||
        value.error != null ||
        (value.code != null && value.code !== 200)
      )
        return;
      if (!('notification' in value)) {
        if ('id' in value || 'content' in value) break;
        value = value.data;
        continue;
      }
      if (!record(value.notification) || value.notification.idempotentReplay) return;
      const messageId = value.id,
        proof = value.notification.proof;
      const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
      if (
        typeof messageId !== 'string' ||
        !uuid.test(messageId) ||
        typeof proof !== 'string' ||
        !uuid.test(proof)
      )
        return;
      if (receipt && (receipt.messageId !== messageId || receipt.proof !== proof)) return;
      receipt = { messageId, proof };
      break;
    }
  }
  return receipt;
}
