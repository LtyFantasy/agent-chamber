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

import { uiLocale } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
  const tr = useUiText();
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
      toast(`${copy.title}${tr('common.colon')}${copy.description}`, 'error');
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
    if (!addressValid) { setChannelError(tr('settings.invalidOpenId')); return; }
    setChannelError('');
    setBusy('bind');
    const next = await run((token, signal) => upsertNotificationChannel(token, FEISHU_PROVIDER, {
      recipientOpenId: address.trim(),
    }, signal));
    setBusy(null);
    if (next) {
      replaceChannel(next);
      toast(tr('settings.addressSaved'));
    }
  }

  async function toggleEnabled(nextEnabled: boolean) {
    if (nextEnabled && !isChannelVerified(channel)) {
      toast(tr('settings.verificationRequired'), 'warning');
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
      if (envelope.delivered === 1) toast(tr('settings.testSent'));
      else toast(tr('settings.testUndelivered', { value: testFailureText(envelope.reason) }), 'warning');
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
      toast(tr('settings.unlinked'));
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
      toast(tr('settings.defaultsRestored'));
    }
    setBusy(null);
  }

  if (!data) {
    return state.status === 'error'
      ? <ErrorState description={state.message} onRetry={retry} />
      : <Loading label={tr('settings.loadingNotifications')} />;
  }

  const badge = channelBadgeState(channel);
  const verified = isChannelVerified(channel);
  const testBlocked = !channel || addressDirty || busy !== null;

  return (
    <div className="space-y-5">
      <Panel title={tr('settings.deliveryChannel')}>
        <p className="text-body-small text-ink2">
          {tr('settings.deliveryHint')}
        </p>
        {platformDisabled && (
          <p role="status" className="mt-3 border border-amber/40 px-3 py-2 text-caption text-amber">
            {tr('settings.feishuUnavailable')}
          </p>
        )}
        <Divider className="my-4" />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="label text-step-10">{tr('settings.feishu')}</span>
            <Tag tone={CHANNEL_BADGE_TONES[badge]}>{CHANNEL_BADGE_LABELS[badge]}</Tag>
            {channel && !verified && <span className="text-caption text-mute-strong">{tr('settings.testNeeded')}</span>}
          </div>
          {channel && (
            <label className="flex items-center gap-2 text-caption text-ink2">
              <Toggle
                checked={channel.enabled}
                disabled={busy !== null || (platformDisabled && !channel.enabled) || (!verified && !channel.enabled)}
                onChange={(nextEnabled) => void toggleEnabled(nextEnabled)}
                aria-label={tr('settings.enableFeishu')}
              />
              <span>{channel.enabled ? tr('settings.deliveryOn') : tr('settings.deliveryMuted')}</span>
            </label>
          )}
        </div>

        <div className="mt-4 max-w-xl space-y-2">
          <Field
            label={tr('settings.feishuOpenId')}
            hint={channel ? tr('settings.reverifyAddress') : tr('settings.openIdHint')}
          >
            <Input
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="ou_xxxxxxxxxxxxxxxx"
              aria-label={tr('settings.feishuOpenId')}
              disabled={platformDisabled || busy !== null}
              error={Boolean(address.trim()) && !addressValid}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="line"
              size="sm"
              loading={busy === 'bind'}
              loadingLabel={tr('common.saving')}
              disabled={platformDisabled || busy !== null || !addressValid || (channel !== null && !addressDirty)}
              onClick={() => void bindAddress()}
            >
              {channel ? tr('settings.saveAddress') : tr('settings.linkAddress')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon="send"
              loading={busy === 'test'}
              loadingLabel={tr('common.sending')}
              disabled={platformDisabled || testBlocked}
              onClick={() => void sendTest()}
              title={addressDirty ? tr('settings.saveBeforeTest') : undefined}
            >
              {tr('settings.sendTest')}
            </Button>
            {channel && (confirmingUnbind ? (
              <span className="flex flex-wrap items-center gap-2">
                <Button variant="line" size="sm" loading={busy === 'unbind'} loadingLabel={tr('settings.unlinking')} onClick={() => void unbind()}>
                  {tr('settings.confirmUnlink')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmingUnbind(false)}>{tr('common.cancel')}</Button>
              </span>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => setConfirmingUnbind(true)}>{tr('settings.unlink')}</Button>
            ))}
          </div>
          {addressDirty && <p className="text-caption text-amber">{tr('settings.unsavedAddress')}</p>}
          {channel && (
            <p className="text-caption text-mute-strong">
              {tr('settings.lastTest', { value: !channel.enabled && tr('settings.autoEnable'), value2: channel.lastTestAt ? new Date(channel.lastTestAt).toLocaleString(uiLocale(), { hour12: false }) : tr('settings.neverTested') })}
            </p>
          )}
          {channelError && <p role="alert" className="border border-rose/40 px-3 py-2 text-caption text-rose">{channelError}</p>}
        </div>
      </Panel>

      <Panel
        title={tr('settings.notificationCategories')}
        right={(
          <Button variant="ghost" size="sm" loading={busy === 'prefs'} loadingLabel={tr('settings.restoring')} onClick={() => void resetPrefs()}>
            {tr('common.restoreDefaults')}
          </Button>
        )}
      >
        <p className="text-body-small text-ink2">
          {tr('settings.notificationPreferencesHint')}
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
                    ? tr('settings.noJoinedTopics')
                    : '';
                  return (
                    <li key={key} className="flex items-start justify-between gap-4 border-t border-line py-3 first:border-t-0">
                      <div className="min-w-0">
                        <p className="text-body-small text-ink">
                          {NOTIFICATION_CATEGORY_LABELS[key]}
                          {!platformEnabled && <Tag className="ml-2">{tr('settings.platformDisabled')}</Tag>}
                          {saving && <span className="ml-2 text-caption text-mute-strong">{tr('common.savingEllipsis')}</span>}
                        </p>
                        <p className="mt-1 text-caption text-mute-strong">{NOTIFICATION_CATEGORY_DESCRIPTIONS[key]}{hint ? ` · ${hint}` : ''}</p>
                      </div>
                      <Toggle
                        checked={data.prefs.categories[key]}
                        disabled={!platformEnabled || saving}
                        onChange={(nextEnabled) => void toggleCategory(key, nextEnabled)}
                        aria-label={tr('settings.notificationToggle', { value: NOTIFICATION_CATEGORY_LABELS[key] })}
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-caption text-mute-strong">
          <span>{tr('settings.enabledByDefault')}{data.prefs.defaults.map((key) => NOTIFICATION_CATEGORY_LABELS[key]).join(' · ') || tr('settings.none')}</span>
          <span>{tr('settings.participationCounts', { value: data.prefs.relevantScopes.topics, value2: data.prefs.relevantScopes.boards, value3: data.prefs.relevantScopes.spaces })}</span>
        </div>
      </Panel>
    </div>
  );
}
