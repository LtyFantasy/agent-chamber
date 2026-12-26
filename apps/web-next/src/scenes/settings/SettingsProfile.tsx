/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 设置页「资料」分区：身份总览、头像三通道（SVG / 外部 URL / 恢复默认）、显示名修改。
 * [代码职责] 只做表单与写操作编排；契约与校验在 lib/settings-api.ts，身份回写在 SettingsScene。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings；
 *           老 Web 对照：apps/web/src/app/(main)/settings/page.tsx 的资料 Tab。
 * [关键不变量]
 *   ① 头像三通道都是 PATCH /users/me（或 PUT /avatars/me/svg），成功后必须用服务端返回投影刷新，
 *      不在本地拼「我以为的头像」；
 *   ② 恢复默认传 `avatar: null`（空串会被 @IsUrl 拒绝）；
 *   ③ SVG 前端预检 32KB 与后端上限一致；预检失败不发请求；
 *   ④ 显示名 2–50 字符，未变更或长度非法时提交按钮禁用。
 * [关联代码] src/lib/settings-api.ts — updateMyProfile / uploadMyAvatarSvg；src/lib/http.ts — resolveApiAssetUrl；
 *            src/scenes/settings/SettingsScene.tsx — onUpdated 回写。
 * =============================================================================
 */
'use client';

import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useRef, useState } from 'react';
import type { MyProfile } from '../../lib/settings-api';
import { readMyProfile, updateMyProfile, uploadMyAvatarSvg } from '../../lib/settings-api';
import { HttpError, resolveApiAssetUrl } from '../../lib/http';
import { withAuthRetry } from '../../lib/auth-retry';
import { useAuth } from '../../components/auth/AuthProvider';
import { Avatar, Button, Divider, Field, Input, Kv, Panel, Tag, useToast } from '../../ui';

/** SVG 文件上限，与后端 avatar.constants.ts 一致。 */
const AVATAR_SVG_MAX_BYTES = 32 * 1024;

/** 角色中文名。 */
const ROLE_LABELS: Record<MyProfile['role'], string> = { get admin() { return uiText('settings.admin'); }, get editor() { return uiText('common.editor'); } };

/** 账号状态中文名（未知值原样展示，不猜）。 */
const STATUS_LABELS: Record<string, string> = { get active() { return uiText('settings.active'); }, get disabled() { return uiText('common.disabled'); } };

const TIME_FORMAT: Intl.DateTimeFormatOptions = { hour12: false };

/** 写操作的人话错误；400 只描述可校验的字段，不改写后端 401/404 语义。 */
function profileErrorText(error: unknown, fallback: string): string {
  if (error instanceof HttpError) {
    if (error.kind === 'aborted') return '';
    if (error.status === 401) return uiText('common.sessionExpired');
    if (error.status === 400) return uiText('settings.invalidProfile');
    return error.message || fallback;
  }
  return fallback;
}

type Busy = 'name' | 'svg' | 'url' | 'reset' | null;

export default function SettingsProfile({ profile, onUpdated }: {
  profile: MyProfile;
  onUpdated: (profile: MyProfile) => void;
}) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(profile.name);
  const [avatarUrl, setAvatarUrl] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState('');

  const trimmedName = name.trim();
  const nameValid = trimmedName.length >= 2 && trimmedName.length <= 50;
  const nameDirty = trimmedName !== profile.name;

  /** 统一写操作出口：401 单次轮换重试、错误归一成人话、结束后释放取消信号。 */
  async function submit(kind: Exclude<Busy, null>, action: (token: string, signal: AbortSignal) => Promise<MyProfile>): Promise<MyProfile | null> {
    const controller = new AbortController();
    setBusy(kind);
    setError('');
    try {
      return await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => action(token, controller.signal),
        controller.signal,
      );
    } catch (err) {
      const text = profileErrorText(err, tr('common.saveFailed'));
      if (text) setError(text);
      return null;
    } finally {
      controller.abort();
      setBusy(null);
    }
  }

  async function saveName() {
    if (!nameValid || !nameDirty) return;
    const next = await submit('name', (token, signal) => updateMyProfile(token, { name: trimmedName }, signal));
    if (next) {
      onUpdated(next);
      toast(tr('settings.nameUpdated'));
    }
  }

  async function saveAvatarUrl() {
    const url = avatarUrl.trim();
    if (!url) { setError(tr('settings.avatarUrlRequired')); return; }
    try {
      new URL(url);
    } catch {
      setError(tr('settings.invalidAvatarUrl'));
      return;
    }
    const next = await submit('url', (token, signal) => updateMyProfile(token, { avatar: url }, signal));
    if (next) {
      onUpdated(next);
      setAvatarUrl('');
      toast(tr('settings.avatarUrlSaved'));
    }
  }

  async function resetAvatar() {
    const next = await submit('reset', (token, signal) => updateMyProfile(token, { avatar: null }, signal));
    if (next) {
      onUpdated(next);
      toast(tr('settings.avatarRestored'));
    }
  }

  /** 读取本地 SVG 文本；超过 32KB 直接拒绝，不发无效请求。 */
  function onSvgFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > AVATAR_SVG_MAX_BYTES) {
      setError(tr('settings.svgTooLarge'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      void (async () => {
        const next = await submit('svg', async (token, signal) => {
          await uploadMyAvatarSvg(token, reader.result as string, signal);
          // SVG 上传只回 avatarUrl；资料投影要重新读，避免本地拼一份不完整的用户。
          return readMyProfile(token, signal);
        });
        if (next) {
          onUpdated(next);
          toast(tr('settings.avatarUploaded'));
        }
      })();
    };
    reader.onerror = () => setError(tr('settings.fileReadFailed'));
    reader.readAsText(file);
  }

  return (
    <div className="space-y-5">
      <Panel title={tr('common.identity')}>
        <div className="flex flex-wrap items-start gap-5">
          <Avatar identity={{ id: profile.id, name: profile.name, kind: 'human', avatarUrl: resolveApiAssetUrl(profile.avatar) }} size={64} />
          <div className="min-w-0">
            <p className="font-display text-title text-ink break-words">{profile.name}</p>
            <p className="mt-1 text-body-small text-mute-strong break-all">{profile.email}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Tag tone="teal">{ROLE_LABELS[profile.role]}</Tag>
              <Tag>{STATUS_LABELS[profile.status] ?? profile.status}</Tag>
            </div>
          </div>
        </div>
        <Divider className="my-4" />
        <Kv k={tr('settings.userId')} v={profile.id} />
        <Kv k={tr('settings.registrationTime')} v={profile.createdAt ? new Date(profile.createdAt).toLocaleString(uiLocale(), TIME_FORMAT) : tr('common.unknown')} />
        <Kv k={tr('settings.recentLogin')} v={profile.lastLoginAt ? new Date(profile.lastLoginAt).toLocaleString(uiLocale(), TIME_FORMAT) : tr('common.unknown')} />
      </Panel>

      <Panel title={tr('settings.avatar')}>
        <p className="text-body-small text-ink2">{tr('settings.avatarHint')}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="line" size="sm" icon="upload" loading={busy === 'svg'} loadingLabel={tr('settings.uploading')} onClick={() => fileInput.current?.click()}>
            {tr('settings.uploadSvg')}
          </Button>
          <Button variant="ghost" size="sm" icon="retry" loading={busy === 'reset'} loadingLabel={tr('settings.restoring')} disabled={!profile.avatar} onClick={() => void resetAvatar()}>
            {tr('common.restoreDefaults')}
          </Button>
        </div>
        <input ref={fileInput} type="file" accept=".svg,image/svg+xml" className="hidden" onChange={onSvgFile} aria-label={tr('settings.chooseSvg')} />
        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          <Input
            value={avatarUrl}
            onChange={(event) => setAvatarUrl(event.target.value)}
            placeholder="https://example.com/avatar.png"
            aria-label={tr('settings.avatarUrl')}
            className="min-w-0 flex-1"
          />
          <Button variant="line" size="md" loading={busy === 'url'} loadingLabel={tr('common.saving')} onClick={() => void saveAvatarUrl()}>
            {tr('settings.saveAddress')}
          </Button>
        </div>
        <p className="mt-2 text-caption text-mute-strong">{tr('settings.svgHint')}</p>
        {error && <p role="alert" className="mt-3 border border-rose/40 px-3 py-2 text-caption text-rose">{error}</p>}
      </Panel>

      <Panel title={tr('settings.displayName')}>
        <div className="max-w-md space-y-3">
          <Field label={tr('settings.displayName')} hint={tr('settings.nameHint')}>
            <Input value={name} maxLength={50} onChange={(event) => setName(event.target.value)} aria-label={tr('settings.displayName')} />
          </Field>
          <Button variant="primary" size="sm" loading={busy === 'name'} loadingLabel={tr('common.saving')} disabled={!nameDirty || !nameValid} onClick={() => void saveName()}>
            {tr('settings.saveName')}
          </Button>
        </div>
      </Panel>
    </div>
  );
}
