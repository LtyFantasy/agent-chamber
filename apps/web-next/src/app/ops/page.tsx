import OpsScene from '../../scenes/ops/OpsScene';

/**
 * `/ops` 运维监控：运行状态 / 活动日志 / API 用量。
 *
 * 页面本身是服务端薄壳；权限、URL 状态与全部数据读取在 `scenes/ops/OpsScene.tsx` 编排。
 * 圆桌指标（runner / 座位 / 注入管线）按产品决策不迁移，不在本页出现。
 */
export default function Page() {
  return <OpsScene />;
}
