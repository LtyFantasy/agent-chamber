/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 设置页「安全」分区：修改本账号密码。
 * [代码职责] 只做表单校验与一次 POST；不改写后端错误码语义，不触碰会话。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings；
 *           apps/backend/src/modules/user/dto/change-password.dto.ts — 新密码下限 8 位。
 * [关键不变量]
 *   ① 新密码下限 **8 位**（后端 DTO 裁定）——老 Web 前端写 6 位是它的缺陷，不得复刻；
 *   ② 当前密码错误（code 6002）必须显式提示，不能吞成「修改失败」；
 *   ③ 成功后清空三个输入框并保留成功提示；不撤销当前会话（后端改密不吊销 token）。
 * [关联代码] src/lib/settings-api.ts — changeMyPassword；src/scenes/settings/SettingsScene.tsx — 分区宿主。
 * =============================================================================
 */
'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useState } from 'react';
import { ErrorCode } from '@agent-chamber/shared';
import { changeMyPassword } from '../../lib/settings-api';
import { HttpError } from '../../lib/http';
import { withAuthRetry } from '../../lib/auth-retry';
import { useAuth } from '../../components/auth/AuthProvider';
import { Button, Field, Input, Panel, useToast } from '../../ui';

/** 新密码下限，与后端 ChangePasswordDto 对齐。 */
const MIN_PASSWORD_LENGTH = 8;

/** 改密失败的人话：优先按错误码判定「当前密码不正确」。 */
function passwordErrorText(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.kind === 'aborted') return '';
    if (error.code === ErrorCode.USER_PASSWORD_INVALID) return uiText('settings.incorrectPassword');
    if (error.status === 401) return uiText('common.sessionExpired');
    if (error.status === 400)
      return uiText('settings.invalidNewPassword', { value: MIN_PASSWORD_LENGTH });
    return error.message || uiText('settings.passwordChangeFailed');
  }
  return uiText('settings.passwordChangeFailed');
}

export default function SettingsSecurity() {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  /** 只做格式与一致性预检；密码强度与当前密码正确性由后端裁定。 */
  function validate(): string {
    if (!currentPassword || !newPassword || !confirmPassword)
      return tr('settings.passwordFieldsRequired');
    if (newPassword.length < MIN_PASSWORD_LENGTH)
      return tr('settings.passwordTooShort', { value: MIN_PASSWORD_LENGTH });
    if (newPassword !== confirmPassword) return tr('settings.passwordMismatch');
    return '';
  }

  async function submit() {
    const message = validate();
    if (message) {
      setError(message);
      return;
    }
    const controller = new AbortController();
    setError('');
    setDone(false);
    setBusy(true);
    try {
      await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => changeMyPassword(token, { currentPassword, newPassword }, controller.signal),
        controller.signal,
      );
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setDone(true);
      toast(tr('settings.passwordChanged'));
    } catch (err) {
      const text = passwordErrorText(err);
      if (text) setError(text);
    } finally {
      controller.abort();
      setBusy(false);
    }
  }

  return (
    <Panel title={tr('settings.changePassword')}>
      <form
        className="max-w-md space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label={tr('settings.currentPassword')}>
          <Input
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            aria-label={tr('settings.currentPassword')}
          />
        </Field>
        <Field
          label={tr('settings.newPassword')}
          hint={tr('settings.passwordMinLength', { value: MIN_PASSWORD_LENGTH })}
        >
          <Input
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            aria-label={tr('settings.newPassword')}
          />
        </Field>
        <Field label={tr('settings.confirmPassword')}>
          <Input
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            aria-label={tr('settings.confirmPassword')}
          />
        </Field>
        {error && (
          <p role="alert" className="border border-rose/40 px-3 py-2 text-caption text-rose">
            {error}
          </p>
        )}
        {done && (
          <p role="status" className="border border-teal/40 px-3 py-2 text-caption text-teal-d">
            {tr('settings.passwordChangedHint')}
          </p>
        )}
        <Button
          type="submit"
          variant="primary"
          size="sm"
          loading={busy}
          loadingLabel={tr('settings.changingPassword')}
        >
          {tr('settings.changePassword')}
        </Button>
      </form>
    </Panel>
  );
}
