/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Entities 场景的四个表单面：新建人类账号、编辑人类账号、删除确认、新建 Agent。
 *            Agent 只走「新建」——编辑与删除仍不在本场景提供（目录契约见 sections.tsx 不变量 ⑦）。
 * [代码职责] 只做表单状态、前端格式校验与提交编排；业务存在性/权限由后端判定，失败文案原样展示。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §0/§5（Overlay 与表单合同）；
 *           apps/backend/src/modules/user/dto/create-user-by-admin.dto.ts 与 update-user-by-admin.dto.ts
 *           是本文件校验规则的唯一来源（邮箱格式、名称 1–100、密码 8–128）。
 * [关键不变量] ① 编辑只提交**真正改动**的字段——后端按「字段是否提供」记审计，
 *              原样回传会把未改字段也记成变更；
 *            ② 角色不是创建面字段：web 建号者必是 admin，而单管理员策略下 `hasOtherAdmin()`
 *              恒真（操作者自己就是那个 admin），新增 admin 必回 409——创建只收邮箱/名称/密码，
 *              角色由后端 DTO 缺省值（editor）决定，前端不复写这份默认；
 *            ③ 编辑面的角色选择器只在「可把另一位管理员降级」时渲染：其余账号没有任何合法选项，
 *              渲染一个只能选当前值的下拉就是死控件；
 *            ④ 自保护：当前登录账号不能降级、不能停用，删除按钮在详情面板就已禁用；
 *            ⑤ 提交失败不关闭对话框，错误就地显示，避免用户丢失已填内容。
 * [关联代码] src/scenes/entities/EntitiesScene.tsx — 打开/关闭与刷新编排（只有 human 实体触发）；
 *            src/lib/use-admin-users.ts — createUser/updateUser/deleteUser；tests/entities.test.tsx。
 * [修改检查]
 *   □ 校验规则是否仍与后端 DTO 一致（长度、必填）
 *   □ 编辑提交是否仍只带改动字段
 *   □ 创建面是否仍未重新长出角色选择器（后端不会接受 admin）
 * =============================================================================
 */
'use client';
import { useUiText } from '../../i18n/client';
import { useEffect, useState, type FormEvent } from 'react';
import { UserRole } from '@agent-chamber/shared';
import { Button, Field, Input, Modal, Select, Tag, Textarea } from '../../ui';
import type { AdminMutationOutcome } from '../../lib/use-admin-users';
import type {
  AdminUserRecord,
  CreateAdminUserInput,
  UpdateAdminUserInput,
} from '../../lib/admin-users-api';

/** 邮箱格式校验。与后端 `@IsEmail()` 语义对齐到「本地部分@域名」这一档，不做 RFC 全量实现。 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 字段级错误：键与表单字段同名，值为中文提示。角色不在任何一面做格式校验（可选值由后端唯一决定）。 */
interface FieldErrors {
  name?: string;
  email?: string;
  password?: string;
  status?: string;
}

interface CreateUserDialogProps {
  open: boolean;
  onClose: () => void;
  submit: (input: CreateAdminUserInput) => Promise<AdminMutationOutcome<AdminUserRecord>>;
  onCreated: (user: AdminUserRecord) => void;
}

/** 新建账号：邮箱 / 名称 / 初始密码。角色不在创建面出现——后端 DTO 缺省即 editor。 */
export function CreateUserDialog({ open, onClose, submit, onCreated }: CreateUserDialogProps) {
  const tr = useUiText();
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // 每次重新打开都回到干净表单：上一次的密码与错误不得跨会话残留。
  useEffect(() => {
    if (!open) return;
    setEmail('');
    setName('');
    setPassword('');
    setErrors({});
    setFailure(null);
    setPending(false);
  }, [open]);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const next: FieldErrors = {};
    const trimmedEmail = email.trim();
    const trimmedName = name.trim();
    if (!EMAIL_PATTERN.test(trimmedEmail)) next.email = tr('entities.invalidEmail');
    if (trimmedName.length === 0) next.name = tr('entities.nameRequired');
    else if (trimmedName.length > 100) next.name = tr('entities.nameTooLong');
    if (password.length < 8) next.password = tr('entities.initialPasswordTooShort');
    else if (password.length > 128) next.password = tr('entities.initialPasswordTooLong');
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setPending(true);
    setFailure(null);
    const outcome = await submit({ email: trimmedEmail, name: trimmedName, password });
    setPending(false);
    if (!outcome.ok) {
      setFailure(outcome.message);
      return;
    }
    onCreated(outcome.data);
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title={tr('entities.newAccount')}>
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <Field label={tr('common.email')} error={errors.email} hint={tr('entities.loginImmutable')}>
          <Input
            type="email"
            value={email}
            autoComplete="off"
            placeholder="name@example.com"
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Field label={tr('entities.displayName')} error={errors.name}>
          <Input
            value={name}
            autoComplete="off"
            placeholder={tr('entities.displayNameHint')}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={tr('entities.initialPassword')}
          error={errors.password}
          hint={tr('entities.initialPasswordHint')}
        >
          <Input
            type="password"
            value={password}
            autoComplete="new-password"
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        {failure && (
          <p
            role="alert"
            className="border border-rose/40 bg-rose/5 px-3 py-2 text-step-11 text-rose"
          >
            {failure}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-3 pt-1">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
            {tr('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={pending}
            loadingLabel={tr('entities.creating')}
          >
            {tr('entities.createAccount')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

interface CreateAgentDialogProps {
  open: boolean;
  onClose: () => void;
  /**
   * 成功后由调用方弹交接框（明文不经过本对话框）。
   * 失败信息就地展示，对话框不关闭，避免用户丢失已填内容。
   */
  submit: (draft: {
    name: string;
    description?: string;
  }) => Promise<{ ok: true } | { ok: false; message: string }>;
}

/** 新建 Agent：名称 + 可选介绍。钥匙由后端随创建一并签发（Default Key），交接由调用方负责。 */
export function CreateAgentDialog({ open, onClose, submit }: CreateAgentDialogProps) {
  const tr = useUiText();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [errors, setErrors] = useState<{ name?: string; description?: string }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // 每次重新打开都回到干净表单：上一次输入与错误不得跨会话残留。
  useEffect(() => {
    if (!open) return;
    setName('');
    setDescription('');
    setErrors({});
    setFailure(null);
    setPending(false);
  }, [open]);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const next: typeof errors = {};
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (trimmedName.length === 0) next.name = tr('entities.nameRequired');
    else if (trimmedName.length > 100) next.name = tr('entities.nameTooLong');
    if (trimmedDescription.length > 2000) next.description = tr('entities.descriptionTooLong');
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setPending(true);
    setFailure(null);
    const outcome = await submit({
      name: trimmedName,
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
    });
    setPending(false);
    if (!outcome.ok) {
      setFailure(outcome.message);
      return;
    }
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title={tr('common.createAgent')}>
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <Field label={tr('common.name')} error={errors.name} hint={tr('entities.defaultKeyNotice')}>
          <Input
            value={name}
            autoComplete="off"
            placeholder={tr('common.nameExample')}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={tr('common.optionalBio')}
          error={errors.description}
          hint={tr('entities.roleHint')}
        >
          <Textarea
            value={description}
            rows={3}
            placeholder={tr('entities.roleExample')}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        {failure && (
          <p
            role="alert"
            className="border border-rose/40 bg-rose/5 px-3 py-2 text-step-11 text-rose"
          >
            {failure}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-3 pt-1">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
            {tr('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={pending}
            loadingLabel={tr('entities.creating')}
          >
            {tr('common.createAgentAction')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

interface EditUserDialogProps {
  /** null 表示对话框关闭；非 null 时以该用户初始化表单。 */
  user: AdminUserRecord | null;
  isSelf: boolean;
  onClose: () => void;
  submit: (
    id: string,
    input: UpdateAdminUserInput,
  ) => Promise<AdminMutationOutcome<AdminUserRecord>>;
  onSaved: (user: AdminUserRecord) => void;
}

/**
 * 编辑账号：名称 / 账号状态。角色选择器只在「目标本身是另一位管理员」时出现——
 * 那是唯一还有合法选项的角色操作（降级）；提权被单管理员策略堵死，自降级被双端拦，
 * 对编辑者账号渲染一个只能选 editor 的下拉就是死控件。
 */
export function EditUserDialog({ user, isSelf, onClose, submit, onSaved }: EditUserDialogProps) {
  const tr = useUiText();
  const [name, setName] = useState('');
  const [role, setRole] = useState<UserRole>(UserRole.EDITOR);
  const [status, setStatus] = useState('active');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!user) return;
    setName(user.name);
    setRole(user.role);
    setStatus(user.status);
    setErrors({});
    setFailure(null);
    setPending(false);
  }, [user]);

  const canEditRole = Boolean(user) && !isSelf && user?.role === UserRole.ADMIN;
  const dirty =
    Boolean(user) && (name.trim() !== user?.name || role !== user?.role || status !== user?.status);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!user || pending || !dirty) return;
    const next: FieldErrors = {};
    const trimmedName = name.trim();
    if (trimmedName.length === 0) next.name = tr('entities.nameRequired');
    else if (trimmedName.length > 100) next.name = tr('entities.nameTooLong');
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    // 只提交真正改动的字段：后端按「字段是否提供」写审计的 changedFields。
    const patch: UpdateAdminUserInput = {};
    if (trimmedName !== user.name) patch.name = trimmedName;
    if (role !== user.role) patch.role = role;
    if (status !== user.status) patch.status = status;

    setPending(true);
    setFailure(null);
    const outcome = await submit(user.id, patch);
    setPending(false);
    if (!outcome.ok) {
      setFailure(outcome.message);
      return;
    }
    onSaved(outcome.data);
    onClose();
  };

  return (
    <Modal open={user !== null} onClose={onClose} title={tr('entities.editAccount')}>
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <Field label={tr('common.email')} hint={tr('entities.loginReadOnly')}>
          <Input value={user?.email ?? ''} readOnly disabled icon="lock" />
        </Field>
        <Field label={tr('entities.displayName')} error={errors.name}>
          <Input
            value={name}
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        {canEditRole && (
          <Field label={tr('entities.role')} hint={tr('entities.adminWarning')}>
            <Select value={role} onChange={(event) => setRole(event.target.value as UserRole)}>
              <option value={UserRole.ADMIN}>{tr('entities.adminRole')}</option>
              <option value={UserRole.EDITOR}>{tr('entities.editorRole')}</option>
            </Select>
          </Field>
        )}
        <Field
          label={tr('entities.accountStatus')}
          error={errors.status}
          hint={isSelf ? tr('entities.cannotDisableSelf') : tr('entities.disabledAccountHint')}
        >
          <Select
            value={status}
            disabled={isSelf}
            onChange={(event) => setStatus(event.target.value)}
          >
            <option value="active">{tr('entities.activeStatus')}</option>
            <option value="disabled">{tr('entities.disabledStatus')}</option>
          </Select>
        </Field>
        {failure && (
          <p
            role="alert"
            className="border border-rose/40 bg-rose/5 px-3 py-2 text-step-11 text-rose"
          >
            {failure}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-3 pt-1">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
            {tr('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={pending}
            loadingLabel={tr('common.savingLabel')}
            disabled={!dirty}
          >
            {tr('entities.saveChanges')}
          </Button>
        </div>
        {!dirty && <p className="text-right text-step-11 text-mute">{tr('entities.noChanges')}</p>}
      </form>
    </Modal>
  );
}

interface DeleteUserDialogProps {
  /** null 表示对话框关闭。 */
  user: AdminUserRecord | null;
  onClose: () => void;
  submit: (id: string) => Promise<AdminMutationOutcome<null>>;
  onDeleted: (user: AdminUserRecord) => void;
}

/** 删除确认：软删 + 凭证吊销，不可逆，因此单独一面并写明后果。 */
export function DeleteUserDialog({ user, onClose, submit, onDeleted }: DeleteUserDialogProps) {
  const tr = useUiText();
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!user) return;
    setFailure(null);
    setPending(false);
  }, [user]);

  const onConfirm = async () => {
    if (!user || pending) return;
    setPending(true);
    setFailure(null);
    const outcome = await submit(user.id);
    setPending(false);
    if (!outcome.ok) {
      setFailure(outcome.message);
      return;
    }
    onDeleted(user);
    onClose();
  };

  return (
    <Modal open={user !== null} onClose={onClose} title={tr('entities.deleteAccount')}>
      <div className="space-y-4">
        <p className="text-body-small text-ink2">{tr('entities.deleteConfirmation')}</p>
        {user && (
          <div className="flex flex-wrap items-center gap-3 border border-line bg-paper-raised/50 px-3 py-3">
            <span className="font-display tracking-wide text-step-13">{user.name}</span>
            <span className="mono text-step-10-5 text-mute break-all">{user.email}</span>
            <Tag tone={user.role === UserRole.ADMIN ? 'teal' : 'line'} className="ml-auto">
              {user.role === UserRole.ADMIN ? tr('entities.admin') : tr('entities.editor')}
            </Tag>
          </div>
        )}
        <ul className="space-y-1.5 text-step-11 text-mute">
          <li>{tr('entities.deleteAccess')}</li>
          <li>{tr('entities.deleteCredentials')}</li>
          <li>{tr('entities.deleteHistory')}</li>
        </ul>
        {failure && (
          <p
            role="alert"
            className="border border-rose/40 bg-rose/5 px-3 py-2 text-step-11 text-rose"
          >
            {failure}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-3">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
            {tr('common.cancel')}
          </Button>
          <Button
            size="sm"
            loading={pending}
            loadingLabel={tr('entities.deleting')}
            onClick={onConfirm}
          >
            {tr('entities.confirmDelete')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
