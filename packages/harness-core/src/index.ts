/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · 原生能力映射
 * [代码职责]
 *   - 定义设备端适配器入口和可测试的发送决策。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §3.6、§4.2、§12.3、§12.7
 * [关键不变量]
 *   - 严格插话必须命中原轮，普通发送才可选用原生队列，不能在 RPC 失败后换通道。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { supportsAttachments } from '@agent-chamber/remote-protocol';
import type {
  DeviceCommand,
  DeviceReceipt,
  DeviceSession,
  RemoteWorkspace,
  RemoteAction,
  SessionUpdate,
} from '@agent-chamber/remote-protocol';

export interface HarnessAdapter {
  readonly workspaces: readonly RemoteWorkspace[];
  start(publish: (update: SessionUpdate) => Promise<void>): Promise<void>;
  execute(command: DeviceCommand): Promise<DeviceReceipt>;
  close(): Promise<void>;
}

export type SendRoute = 'newTurn' | 'steer' | 'queue' | 'native';
export type SendPlan =
  | { route: SendRoute }
  | { error: 'stale_turn' | 'unavailable' | 'unsupported' };

/** 以设备最新状态做最终决策。调用者还须让厂商在执行时检查 expectedTurnId。 */
export function planSend(
  session: Pick<DeviceSession, 'phase' | 'turnId' | 'capabilities'>,
  action: Extract<RemoteAction, { kind: 'send' }>,
): SendPlan {
  const { capabilities, phase, turnId } = session;
  if (!capabilities.send || capabilities.controls?.compaction?.status === 'running')
    return { error: 'unavailable' };
  if (turnId !== action.expectedTurnId) return { error: 'stale_turn' };
  // Never degrade a mixed message to its text when a receiver loses its media capability.
  if (!supportsAttachments(capabilities, action.attachments)) return { error: 'unsupported' };
  if (phase === 'idle' && turnId === null) {
    return action.mode === 'auto' ? { route: 'newTurn' } : { error: 'stale_turn' };
  }
  if (phase !== 'active' || !turnId) return { error: 'unavailable' };
  if (
    capabilities.busySend === 'none' ||
    (action.mode === 'steer' && capabilities.busySend !== 'steer')
  ) {
    return { error: 'unsupported' };
  }
  return { route: capabilities.busySend };
}
