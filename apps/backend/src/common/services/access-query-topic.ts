import { TopicKind } from '@agent-chamber/shared';

/**
 * OSS-2e / docs/api-definition.md §6。停用类型独立于 ACL，管理员和本人也不可见。
 * 只传代码中固定的 UUID 列或 TypeORM Raw 列名，不传用户输入。NOT EXISTS 保留
 * 无话题关联的行及普通话题原有软删口径，已软删的圆桌仍须隐藏。
 */
export function excludesRoundtable(topicIdColumn: string): string {
  return `NOT EXISTS (SELECT 1 FROM topics hidden_topic WHERE hidden_topic.id = ${topicIdColumn} AND hidden_topic.kind = '${TopicKind.ROUNDTABLE}')`;
}
