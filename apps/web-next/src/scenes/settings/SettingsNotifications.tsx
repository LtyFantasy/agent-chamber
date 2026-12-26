/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 设置页「通知」分区：飞书渠道（绑定 / 改地址 / 测试 / 静音 / 解绑）+ 10 类偏好即改即存。
 * [代码职责] 只编排读写与乐观回滚；契约在 lib/settings-api.ts，文案判据在 lib/notification-display.ts。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings；
 *           docs/api-definition.md 的 notification-settings 小节；老 Web 对照：components/settings/notifications-tab.tsx。
 * [关键不变量]
 *   ① 服务端是唯一真相：测试成功会同时改 enabled 与验证态，必须重读，不在本地猜；
 *   ② 未验证地址不能置 enabled=true（后端 400）——开关做成禁用态，把必然失败挡在前端；
 *   ③ 改地址必须先保存再测试（测旧地址等于测了个不是你想测的东西）；
 *   ④ 偏好乐观更新失败必须回滚到点击前的快照，不能让界面停在「我以为开了」；
 *   ⑤ 平台未启用的类别置灰，不假装用户能改。
 * [关联代码] src/lib/settings-api.ts、src/lib/notification-display.ts、src/lib/use-authenticated-read.ts。
 * =============================================================================
 */
'use client';

import { useEffect, useState } from 'react';
import {
  FEISHU_PROVIDER, deleteNotificationChannel, readNotificationSettings, resetNotificationPrefs,
  testNotificationChannel, updateNotificationPrefs, upsertNotificationChannel,
  type NotificationCategoryKey, type NotificationChannel, type NotificationSettings,
} from '../../lib/settings-api';
import {
  CHANNEL_BADGE_LABELS, CHANNEL_BADGE_TONES, NOTIFICATION_CATEGORY_DESCRIPTIONS,
  NOTIFICATION_CATEGORY_LABELS, NOTIFICATION_GROUPS, channelBadgeState, channelErrorCopy,
  isChannelVerified, isFeishuProviderUnconfigured, isValidFeishuOpenId,
  testFailureText,
} from '../../lib/notification-display';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { withAuthRetry } from '../../lib/auth-retry';
import { useAuth } from '../../components/auth/AuthProvider';
import { Button, Divider, ErrorState, Field, Input, Loading, Panel, Tag, Toggle, useToast } from '../../ui';

type Busy = 'bind' | 'toggle' | 'test' | 'unbind' | 'prefs' | null;

export default function SettingsNotifications() {
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const { state, retry } = useAuthenticatedRead(readNotificationSettings);
  /** 写操作后的本地覆盖；未写过时显示服务端最新读取结果。 */
  const [local, setLocal] = useState<NotificationSettings | null>(null);
  const data = local ?? (state.status === 'ready' ? state.data : null);

  const channel = data?.channels.find((item) => item.provider === FEISHU_PROVIDER) ?? null;
  const platformDisabled = data ? isFeishuProviderUnconfigured(data.platform.providers) : false;

  const [address, setAddress] = useState('');
  const boundAddress = channel?.recipientAddress ?? '';
  useEffect(() => { setAddress(boundAddress); }, [boundAddress]);
  const addressDirty = address.trim() !== boundAddress;
  const addressValid = isValidFeishuOpenId(address);

  const [busy, setBusy] = useState<Busy>(null);
  const [channelError, setChannelError] = useState('');
  const [pending, setPending] = useState<NotificationCategoryKey[]>([]);
  const [confirmingUnbind, setConfirmingUnbind] = useState(false);

  /** 只改本地快照；首次写操作时用服务端最新读取结果作为基底。 */
  function patchLocal(updater: (current: NotificationSettings) => NotificationSettings) {
    setLocal((previous) => {
      const base = previous ?? (state.status === 'ready' ? state.data : null);
      return base ? updater(base) : previous;
    });
  }

  /** 统一写操作出口：401 单次轮换、错误归一成人话、结束后释放取消信号。 */
  async function run<T>(action: (token: string, signal: AbortSignal) => Promise<T>): Promise<T | null> {
    const controller = new AbortController();
    try {
      return await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => action(token, controller.signal),
        controller.signal,
      );
    } catch (error) {
      const copy = channelErrorCopy(error);
      toast(`${copy.title}：${copy.description}`, 'error');
      return null;
    } finally {
      controller.abort();
    }
  }

  /** 重读服务端设置并写入本地快照（测试消息会同时改 enabled 与验证态）。 */
  async function refresh() {
    const next = await run((token, signal) => readNotificationSettings(token, signal));
    if (next) setLocal(next);
  }

  function replaceChannel(next: NotificationChannel) {
    patchLocal((current) => ({
      ...current,
      channels: [...current.channels.filter((item) => item.provider !== next.provider), next],
    }));
  }

  async function bindAddress() {
    if (!addressValid) { setChannelError('请填写形如 ou_ 开头的飞书 open_id。'); return; }
    setChannelError('');
    setBusy('bind');
    const next = await run((token, signal) => upsertNotificationChannel(token, FEISHU_PROVIDER, {
      recipientOpenId: address.trim(),
    }, signal));
    setBusy(null);
    if (next) {
      replaceChannel(next);
      toast('地址已保存，请发送测试消息完成验证');
    }
  }

  async function toggleEnabled(nextEnabled: boolean) {
    if (nextEnabled && !isChannelVerified(channel)) {
      toast('先发送一条测试消息完成验证，才能开启投递。', 'warning');
      return;
    }
    setBusy('toggle');
    const next = await run((token, signal) => upsertNotificationChannel(token, FEISHU_PROVIDER, {
      enabled: nextEnabled,
    }, signal));
    setBusy(null);
    if (next) replaceChannel(next);
  }

  async function sendTest() {
    setBusy('test');
    const envelope = await run((token, signal) => testNotificationChannel(token, FEISHU_PROVIDER, signal));
    if (envelope) {
      if (envelope.delivered === 1) toast('测试消息已发送，请到飞书查看。');
      else toast(`测试消息未送达：${testFailureText(envelope.reason)}`, 'warning');
      await refresh();
    }
    setBusy(null);
  }

  async function unbind() {
    setBusy('unbind');
    const result = await run((token, signal) => deleteNotificationChannel(token, FEISHU_PROVIDER, signal));
    if (result !== null) {
      patchLocal((current) => ({
        ...current,
        channels: current.channels.filter((item) => item.provider !== FEISHU_PROVIDER),
      }));
      toast('已解绑，通知立即停止');
    }
    setConfirmingUnbind(false);
    setBusy(null);
  }

  async function toggleCategory(key: NotificationCategoryKey, nextEnabled: boolean) {
    const snapshot = data?.prefs.categories;
    if (!snapshot) return;
    patchLocal((current) => ({
      ...current,
      prefs: { ...current.prefs, categories: { ...current.prefs.categories, [key]: nextEnabled } },
    }));
    setPending((keys) => (keys.includes(key) ? keys : [...keys, key]));
    const categories = await run((token, signal) => updateNotificationPrefs(token, { [key]: nextEnabled }, signal));
    if (categories) {
      patchLocal((current) => ({ ...current, prefs: { ...current.prefs, categories } }));
    } else {
      patchLocal((current) => ({
        ...current,
        prefs: { ...current.prefs, categories: { ...current.prefs.categories, [key]: snapshot[key] } },
      }));
    }
    setPending((keys) => keys.filter((item) => item !== key));
  }

  async function resetPrefs() {
    setBusy('prefs');
    const categories = await run((token, signal) => resetNotificationPrefs(token, signal));
    if (categories) {
      patchLocal((current) => ({ ...current, prefs: { ...current.prefs, categories } }));
      toast('已恢复默认偏好');
    }
    setBusy(null);
  }

  if (!data) {
    return state.status === 'error'
      ? <ErrorState description={state.message} onRetry={retry} />
      : <Loading label="正在读取通知设置" />;
  }

  const badge = channelBadgeState(channel);
  const verified = isChannelVerified(channel);
  const testBlocked = !channel || addressDirty || busy !== null;

  return (
    <div className="space-y-5">
      <Panel title="投递渠道" code="CHANNELS">
        <p className="text-body-small text-ink2">
          通知经飞书投递到你的个人账号。绑定地址后需要先发送一条测试消息完成验证，未验证的地址不能开启投递。
        </p>
        {platformDisabled && (
          <p role="status" className="mt-3 border border-amber/40 px-3 py-2 text-caption text-amber">
            本部署尚未配置飞书应用凭据，绑定后也无法投递；请联系部署管理员。
          </p>
        )}
        <Divider className="my-4" />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="label text-step-10">飞书</span>
            <Tag tone={CHANNEL_BADGE_TONES[badge]}>{CHANNEL_BADGE_LABELS[badge]}</Tag>
            {channel && !verified && <span className="text-caption text-mute-strong">还差一步：发送测试消息</span>}
          </div>
          {channel && (
            <label className="flex items-center gap-2 text-caption text-ink2">
              <Toggle
                checked={channel.enabled}
                disabled={busy !== null || (platformDisabled && !channel.enabled) || (!verified && !channel.enabled)}
                onChange={(nextEnabled) => void toggleEnabled(nextEnabled)}
                aria-label="开启飞书投递"
              />
              <span>{channel.enabled ? '投递已开启' : '投递已静音'}</span>
            </label>
          )}
        </div>

        <div className="mt-4 max-w-xl space-y-2">
          <Field
            label="飞书 open_id"
            hint={channel ? '修改地址后需要重新发送测试消息完成验证' : '在飞书应用里可查，形如 ou_…'}
          >
            <Input
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="ou_xxxxxxxxxxxxxxxx"
              aria-label="飞书 open_id"
              disabled={platformDisabled || busy !== null}
              error={Boolean(address.trim()) && !addressValid}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="line"
              size="sm"
              loading={busy === 'bind'}
              loadingLabel="正在保存"
              disabled={platformDisabled || busy !== null || !addressValid || (channel !== null && !addressDirty)}
              onClick={() => void bindAddress()}
            >
              {channel ? '保存地址' : '绑定地址'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon="send"
              loading={busy === 'test'}
              loadingLabel="正在发送"
              disabled={platformDisabled || testBlocked}
              onClick={() => void sendTest()}
              title={addressDirty ? '先保存新地址，再发送测试消息' : undefined}
            >
              发送测试消息
            </Button>
            {channel && (confirmingUnbind ? (
              <span className="flex flex-wrap items-center gap-2">
                <Button variant="line" size="sm" loading={busy === 'unbind'} loadingLabel="正在解绑" onClick={() => void unbind()}>
                  确认解绑
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmingUnbind(false)}>取消</Button>
              </span>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => setConfirmingUnbind(true)}>解绑</Button>
            ))}
          </div>
          {addressDirty && <p className="text-caption text-amber">地址有未保存的改动；保存后才能用新地址发送测试。</p>}
          {channel && (
            <p className="text-caption text-mute-strong">
              {!channel.enabled && '测试成功后会自动开启投递；'}
              最近测试：{channel.lastTestAt ? new Date(channel.lastTestAt).toLocaleString('zh-CN', { hour12: false }) : '从未测试'}
            </p>
          )}
          {channelError && <p role="alert" className="border border-rose/40 px-3 py-2 text-caption text-rose">{channelError}</p>}
        </div>
      </Panel>

      <Panel
        title="通知类别"
        code="CATEGORIES"
        right={(
          <Button variant="ghost" size="sm" loading={busy === 'prefs'} loadingLabel="正在恢复" onClick={() => void resetPrefs()}>
            恢复默认
          </Button>
        )}
      >
        <p className="text-body-small text-ink2">
          开关只表示「你想不想收」；平台还会叠加「部署是否启用」与「是否与你相关」两层。改动即点即存。
        </p>
        <div className="mt-4 space-y-5">
          {NOTIFICATION_GROUPS.map((group) => (
            <section key={group.id} aria-label={group.title}>
              <h3 className="label text-step-10">{group.title}</h3>
              <p className="mt-1 text-caption text-mute-strong">{group.description}</p>
              <ul className="mt-2">
                {group.keys.map((key) => {
                  const platformEnabled = data.platform.categories.includes(key);
                  const saving = pending.includes(key);
                  const hint = key === 'topic' && data.prefs.relevantScopes.topics === 0
                    ? '你目前没有参与任何话题'
                    : '';
                  return (
                    <li key={key} className="flex items-start justify-between gap-4 border-t border-line py-3 first:border-t-0">
                      <div className="min-w-0">
                        <p className="text-body-small text-ink">
                          {NOTIFICATION_CATEGORY_LABELS[key]}
                          {!platformEnabled && <Tag className="ml-2">平台未启用</Tag>}
                          {saving && <span className="ml-2 text-caption text-mute-strong">保存中…</span>}
                        </p>
                        <p className="mt-1 text-caption text-mute-strong">{NOTIFICATION_CATEGORY_DESCRIPTIONS[key]}{hint ? ` · ${hint}` : ''}</p>
                      </div>
                      <Toggle
                        checked={data.prefs.categories[key]}
                        disabled={!platformEnabled || saving}
                        onChange={(nextEnabled) => void toggleCategory(key, nextEnabled)}
                        aria-label={`${NOTIFICATION_CATEGORY_LABELS[key]}通知`}
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-caption text-mute-strong">
          <span>默认开启：{data.prefs.defaults.map((key) => NOTIFICATION_CATEGORY_LABELS[key]).join('、') || '无'}</span>
          <span>你参与的话题 {data.prefs.relevantScopes.topics} · 看板 {data.prefs.relevantScopes.boards} · 空间 {data.prefs.relevantScopes.spaces}</span>
        </div>
      </Panel>
    </div>
  );
}
