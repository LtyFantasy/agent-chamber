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
import type { DeviceSession } from '@agent-chamber/remote-protocol';
import { chamberOriginProof, type TopicOrigin } from './topic-origin';
export type { TopicOrigin } from './topic-origin';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 调用方只传入已附着、同一线程且同一轮的实时 item/completed。 */
export function topicOrigin(session: DeviceSession, item: unknown): TopicOrigin | undefined {
  if (
    !record(item) ||
    item.type !== 'mcpToolCall' ||
    item.server !== 'chamber' ||
    item.tool !== 'topic_controller_send_message' ||
    item.status !== 'completed' ||
    item.error != null ||
    !record(item.result)
  )
    return;
  return chamberOriginProof(session, item.result);
}
