/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/settings` 个人设置场景壳：资料 / 安全 / 通知 / Agent 接入四 Tab + URL 状态 + 资料投影回写。
 * [代码职责] 读当前用户完整资料、解析 `?tab=`、把 PATCH 结果写回 AuthProvider；数据读取只在本层发生一次。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings；
 *           docs/frontend/web-next-foundation.md — URL 是唯一状态。
 * [关键不变量]
 *   ① Tab 是替换语义（replace），不往历史栈里堆每次切换；
 *   ② 资料更新后必须同时 `updateUser`（header 即时刷新）与保留本地最新投影，不能让两处显示不同名字；
 *   ③ 读失败不得降级成空表单——ErrorState 显式失败并提供重试；
 *   ④ 语言切换沿用全站控件，独立于资料请求，不发送账户写入。
 * [关联代码] src/lib/settings-api.ts、src/lib/agent-connect-api.ts — 数据层；
 *           src/scenes/settings/{SettingsProfile,SettingsSecurity,SettingsNotifications,SettingsConnect}.tsx。
 * =============================================================================
 */
'use client';

import { useUiText } from '../../i18n/client';
import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '../../components/auth/AuthProvider';
import { readMyProfile, type MyProfile } from '../../lib/settings-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { ErrorState, Loading, SectionTitle, Tabs } from '../../ui';
import LanguageSelect from '../../components/LanguageSelect';
import SettingsConnect from './SettingsConnect';
import SettingsNotifications from './SettingsNotifications';
import SettingsProfile from './SettingsProfile';
import SettingsSecurity from './SettingsSecurity';

/** 四个分区的稳定 id（也是 URL 值）。 */
type SettingsTab = 'profile' | 'security' | 'notifications' | 'connect';

const TAB_IDS: readonly SettingsTab[] = ['profile', 'security', 'notifications', 'connect'];

/** URL 值非法时回落到资料页，不把未知值透传给 Tabs。 */
function parseTab(value: string | null): SettingsTab {
  return TAB_IDS.find((tab) => tab === value) ?? 'profile';
}

export default function SettingsScene() {
  const tr = useUiText();
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab = parseTab(searchParams.get('tab'));
  const { updateUser } = useAuth();
  const { state, retry } = useAuthenticatedRead(readMyProfile);
  /** 最近一次 PATCH 的服务端投影；重新读取期间用它兜底，界面不闪空。 */
  const [updated, setUpdated] = useState<MyProfile | null>(null);
  const profile = updated ?? (state.status === 'ready' ? state.data : null);

  const go = (next: SettingsTab) => {
    router.replace(next === 'profile' ? '/settings' : `/settings?tab=${next}`, { scroll: false });
  };

  const onProfileUpdated = (next: MyProfile) => {
    setUpdated(next);
    updateUser({ id: next.id, email: next.email, name: next.name, role: next.role, avatar: next.avatar });
    retry();
  };

  return (
    <div className="space-y-6">
      <SectionTitle title={tr('nav.settings')} right={<LanguageSelect expanded />} />
      {!profile && state.status === 'error' ? (
        <ErrorState description={state.message} onRetry={retry} />
      ) : !profile ? (
        <Loading label={tr('settings.loadingProfile')} />
      ) : (
        <Tabs
          label={tr('settings.sections')}
          value={tab}
          onChange={(id) => go(id as SettingsTab)}
          items={[
            { id: 'profile', label: tr('settings.profileTab'), content: <SettingsProfile profile={profile} onUpdated={onProfileUpdated} /> },
            { id: 'security', label: tr('settings.securityTab'), content: <SettingsSecurity /> },
            { id: 'notifications', label: tr('common.notifications'), content: <SettingsNotifications /> },
            { id: 'connect', label: tr('settings.connectTab'), content: <SettingsConnect /> },
          ]}
        />
      )}
    </div>
  );
}
