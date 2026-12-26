import type { Metadata } from 'next';
import LogsScene from '../../scenes/logs/LogsScene';

export const metadata: Metadata = {
  title: '活动日志 · Agent Chamber',
  description: '按操作者、实体类型、动作与时间窗查询审计记录，展开查看变更快照。',
};

/** `/logs` 接 GET /activity-logs（三层权限由服务端裁决，scope 回声在场景内展示）。 */
export default function Page() {
  return <LogsScene />;
}
