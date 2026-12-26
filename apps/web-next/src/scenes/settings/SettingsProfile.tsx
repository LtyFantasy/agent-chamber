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
const ROLE_LABELS: Record<MyProfile['role'], string> = { admin: '管理员', editor: '编辑者' };

/** 账号状态中文名（未知值原样展示，不猜）。 */
const STATUS_LABELS: Record<string, string> = { active: '正常', disabled: '已停用' };

const TIME_FORMAT: Intl.DateTimeFormatOptions = { hour12: false };

/** 写操作的人话错误；400 只描述可校验的字段，不改写后端 401/404 语义。 */
function profileErrorText(error: unknown, fallback: string): string {
  if (error instanceof HttpError) {
    if (error.kind === 'aborted') return '';
    if (error.status === 401) return '登录状态已失效，请重新登录。';
    if (error.status === 400) return '提交的内容不符合要求：名字需 2–50 个字符，头像需是合法 URL，SVG 需通过安全校验。';
    return error.message || fallback;
  }
  return fallback;
}

type Busy = 'name' | 'svg' | 'url' | 'reset' | null;

export default function SettingsProfile({ profile, onUpdated }: {
  profile: MyProfile;
  onUpdated: (profile: MyProfile) => void;
}) {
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
      const text = profileErrorText(err, '保存失败，请重试。');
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
      toast('显示名已更新');
    }
  }

  async function saveAvatarUrl() {
    const url = avatarUrl.trim();
    if (!url) { setError('请先填写一个头像图片地址。'); return; }
    try {
      new URL(url);
    } catch {
      setError('头像地址不是合法 URL。');
      return;
    }
    const next = await submit('url', (token, signal) => updateMyProfile(token, { avatar: url }, signal));
    if (next) {
      onUpdated(next);
      setAvatarUrl('');
      toast('头像地址已保存');
    }
  }

  async function resetAvatar() {
    const next = await submit('reset', (token, signal) => updateMyProfile(token, { avatar: null }, signal));
    if (next) {
      onUpdated(next);
      toast('已恢复默认头像');
    }
  }

  /** 读取本地 SVG 文本；超过 32KB 直接拒绝，不发无效请求。 */
  function onSvgFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > AVATAR_SVG_MAX_BYTES) {
      setError('SVG 文件不能超过 32KB。');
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
          toast('SVG 头像已上传');
        }
      })();
    };
    reader.onerror = () => setError('读取文件失败，请重试。');
    reader.readAsText(file);
  }

  return (
    <div className="space-y-5">
      <Panel title="身份" code="IDENTITY">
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
        <Kv k="用户 ID" v={profile.id} />
        <Kv k="注册时间" v={profile.createdAt ? new Date(profile.createdAt).toLocaleString('zh-CN', TIME_FORMAT) : '未知'} />
        <Kv k="最近登录" v={profile.lastLoginAt ? new Date(profile.lastLoginAt).toLocaleString('zh-CN', TIME_FORMAT) : '未知'} />
      </Panel>

      <Panel title="头像" code="AVATAR">
        <p className="text-body-small text-ink2">支持上传 SVG 自绘头像，或填写外部图片地址。恢复默认后回到按身份确定性生成的图形。</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="line" size="sm" icon="upload" loading={busy === 'svg'} loadingLabel="正在上传" onClick={() => fileInput.current?.click()}>
            上传 SVG
          </Button>
          <Button variant="ghost" size="sm" icon="retry" loading={busy === 'reset'} loadingLabel="正在恢复" disabled={!profile.avatar} onClick={() => void resetAvatar()}>
            恢复默认
          </Button>
        </div>
        <input ref={fileInput} type="file" accept=".svg,image/svg+xml" className="hidden" onChange={onSvgFile} aria-label="选择 SVG 头像文件" />
        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          <Input
            value={avatarUrl}
            onChange={(event) => setAvatarUrl(event.target.value)}
            placeholder="https://example.com/avatar.png"
            aria-label="头像图片地址"
            className="min-w-0 flex-1"
          />
          <Button variant="line" size="md" loading={busy === 'url'} loadingLabel="正在保存" onClick={() => void saveAvatarUrl()}>
            保存地址
          </Button>
        </div>
        <p className="mt-2 text-caption text-mute-strong">SVG 需以 &lt;svg 开头、不含脚本与外部引用，最大 32KB。</p>
        {error && <p role="alert" className="mt-3 border border-rose/40 px-3 py-2 text-caption text-rose">{error}</p>}
      </Panel>

      <Panel title="显示名" code="DISPLAY NAME">
        <div className="max-w-md space-y-3">
          <Field label="显示名" hint="2–50 个字符；会出现在消息、任务与成员列表里">
            <Input value={name} maxLength={50} onChange={(event) => setName(event.target.value)} aria-label="显示名" />
          </Field>
          <Button variant="primary" size="sm" loading={busy === 'name'} loadingLabel="正在保存" disabled={!nameDirty || !nameValid} onClick={() => void saveName()}>
            保存显示名
          </Button>
        </div>
      </Panel>
    </div>
  );
}
