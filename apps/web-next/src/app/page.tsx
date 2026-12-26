import OverviewScene from '../scenes/overview/OverviewScene';

/**
 * `/` 已交付真实 Overview 场景：四端点数据、指标出处标注与 403/401 显式态。
 * 其余业务 URL 仍是统一的占位页面，二者不得混为一谈。
 */
export default function Page() {
  return <OverviewScene />;
}
