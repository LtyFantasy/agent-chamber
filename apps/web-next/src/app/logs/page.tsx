import { requestUi } from '../../i18n/server';
import type { Metadata } from 'next';
import LogsScene from '../../scenes/logs/LogsScene';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await requestUi();
  return { title: t('app.activityTitle'), description: t('app.activityDescription') };
}

/** `/logs` 接 GET /activity-logs（三层权限由服务端裁决，scope 回声在场景内展示）。 */
export default function Page() {
  return <LogsScene />;
}
