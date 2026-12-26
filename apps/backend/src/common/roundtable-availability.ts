/**
 * AGENT-CODE-HOOK | docs/design-decisions.md §圆桌模式（Roundtable）
 * OSS-2e：两种发行版都暂停圆桌。只保留历史实体、协议和实现，没有运行时开关。
 * 不根据管理员身份或客户端参数启用。恢复前需重新审查权限、分发与旧数据。
 */
export function isRoundtableEnabled(): boolean {
  return false;
}
