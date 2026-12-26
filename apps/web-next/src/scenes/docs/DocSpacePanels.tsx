'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 文档空间治理面板：成员、分类、空间设置。
 * [代码职责] 收集输入 → 调 docs-admin-api → 成功后通知宿主刷新空间；确认动作走
 *            面板内 Modal，不弹原生 confirm。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs；
 *            docs/api-definition.md §2.1 空间/成员/分类端点。
 * [关键不变量] ① 管理动作只在 isOwnerLike/canWrite 为真时渲染，且后端 403 原样提示；
 *            ② 删除分类、移除成员、转让创建者必须二次确认；③ 面板不缓存空间数据，
 *            显示值始终来自最新 space prop，避免刷新后与后端漂移。
 * [关联代码] src/lib/docs-admin-api.ts — 写通道；src/scenes/docs/DocSpaceAdmin.tsx — 宿主；
 *            tests/docspace-admin.test.tsx — 权限门禁与动作回归。
 * [修改检查]
 *   □ 已读 [权威文档]，确认动作权限与后端一致
 *   □ 新增破坏性动作前补二次确认与失败提示
 *   □ 不把 403 当成功，不在前端伪造角色变更
 * =============================================================================
 */

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DocSpaceMemberRole,
  Visibility,
  type DocCategoryDto,
  type DocSpaceDetail,
} from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  createDocCategory,
  deleteDocCategory,
  demoteSpaceEditor,
  inviteSpaceAgent,
  listAgentCandidates,
  listBoardBindings,
  listTopicBindings,
  promoteSpaceEditor,
  removeSpaceMember,
  renameDocCategory,
  transferSpaceCreator,
  updateDocSpace,
  type BindingOption,
  type MemberCandidate,
  type SpaceSettingsInput,
} from '../../lib/docs-admin-api';
import { HttpError } from '../../lib/http';
import {
  Avatar,
  Button,
  Drawer,
  Field,
  Icon,
  IconButton,
  Input,
  Modal,
  Select,
  Tag,
  Textarea,
  useToast,
} from '../../ui';

/** Auth-retry needs the provider's token access; every panel uses the same shape. */
export function useAuthorizedAction() {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);

  const run = useCallback(
    async (
      key: string,
      action: (options: { token: string; signal: AbortSignal }) => Promise<void>,
      successMessage?: string,
    ) => {
      if (busyRef.current) return false;
      busyRef.current = key;
      setBusy(key);
      const controller = new AbortController();
      try {
        await withAuthRetry(
          { getAccessToken, refreshAccessToken },
          (token) => action({ token, signal: controller.signal }),
          controller.signal,
        );
        if (successMessage) toast(successMessage, 'success');
        return true;
      } catch (error) {
        toast(error instanceof HttpError ? error.message : tr('common.actionRetry'), 'error');
        return false;
      } finally {
        busyRef.current = null;
        setBusy(null);
      }
    },
    [tr, getAccessToken, refreshAccessToken, toast],
  );

  return { busy, run };
}

/** Panel-local confirmation: destructive actions never fire on a single click. */
export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel = uiText('common.confirm'),
  danger = false,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const tr = useUiText();
  return (
    <Modal open={open} onClose={onCancel} title={title}>
      <p className="flex items-start gap-2 text-body-small text-ink2">
        {danger && <Icon name="alert" size={15} className="mt-0.5 shrink-0 text-rose" />}
        <span>{description}</span>
      </p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {tr('common.cancel')}
        </Button>
        <Button variant="line" loading={busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

/* ── Members ─────────────────────────────────────────────────── */

const ROLE_LABEL: Record<string, string> = {
  get [DocSpaceMemberRole.EDITOR]() {
    return uiText('common.editor');
  },
  get [DocSpaceMemberRole.MEMBER]() {
    return uiText('common.membersLabel');
  },
};

export function MembersDrawer({
  open,
  onClose,
  space,
  isOwnerLike,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  space: DocSpaceDetail;
  isOwnerLike: boolean;
  onChanged: () => void;
}) {
  const tr = useUiText();
  const { busy, run } = useAuthorizedAction();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [pendingRemove, setPendingRemove] = useState<{ actorId: string; name: string } | null>(
    null,
  );
  const [pendingTransfer, setPendingTransfer] = useState<{ actorId: string; name: string } | null>(
    null,
  );
  const [query, setQuery] = useState('');
  const [candidates, setCandidates] = useState<MemberCandidate[]>([]);
  const [candidateHasNext, setCandidateHasNext] = useState(false);
  const [candidatePage, setCandidatePage] = useState(1);
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [transferTarget, setTransferTarget] = useState('');
  const requestSequence = useRef(0);
  const members = space.members ?? [];
  const memberIds = new Set(members.map((member) => member.actorId));

  const loadCandidates = useCallback(
    async (page: number, append: boolean) => {
      const sequence = ++requestSequence.current;
      setCandidateLoading(true);
      try {
        const result = await withAuthRetry({ getAccessToken, refreshAccessToken }, (token) =>
          listAgentCandidates(query, page, { token, signal: new AbortController().signal }),
        );
        if (sequence !== requestSequence.current) return;
        setCandidates((current) => (append ? [...current, ...result.items] : result.items));
        setCandidateHasNext(result.hasNext);
        setCandidatePage(page);
      } catch (error) {
        if (sequence !== requestSequence.current) return;
        toast(
          error instanceof HttpError ? error.message : tr('docs.agentDirectoryFailed'),
          'error',
        );
      } finally {
        if (sequence === requestSequence.current) setCandidateLoading(false);
      }
    },
    [tr, getAccessToken, query, refreshAccessToken, toast],
  );

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      void loadCandidates(1, false);
    }, 250);
    return () => clearTimeout(timer);
  }, [open, loadCandidates]);

  const invite = (candidate: MemberCandidate) =>
    run(
      `invite-${candidate.id}`,
      async (options) => {
        await inviteSpaceAgent(space.id, candidate.id, options);
        onChanged();
      },
      tr('docs.invited', { value: candidate.name }),
    );

  const setRole = (actorId: string, name: string, role: DocSpaceMemberRole) =>
    run(
      `role-${actorId}`,
      async (options) => {
        if (role === DocSpaceMemberRole.EDITOR)
          await promoteSpaceEditor(space.id, actorId, options);
        else await demoteSpaceEditor(space.id, actorId, options);
        onChanged();
      },
      role === DocSpaceMemberRole.EDITOR
        ? tr('docs.editorAssigned', { value: name })
        : tr('docs.editorDemoted', { value: name }),
    );

  const remove = async () => {
    if (!pendingRemove) return;
    const target = pendingRemove;
    const ok = await run(
      `remove-${target.actorId}`,
      async (options) => {
        await removeSpaceMember(space.id, target.actorId, options);
        onChanged();
      },
      tr('docs.memberRemoved', { value: target.name }),
    );
    if (ok) setPendingRemove(null);
  };

  const transfer = async () => {
    if (!pendingTransfer) return;
    const target = pendingTransfer;
    const ok = await run(
      `transfer-${target.actorId}`,
      async (options) => {
        await transferSpaceCreator(space.id, target.actorId, options);
        onChanged();
      },
      tr('docs.ownershipTransferred', { value: target.name }),
    );
    if (ok) setPendingTransfer(null);
  };

  return (
    <Drawer open={open} onClose={onClose} title={tr('docs.spaceMembers')} className="max-w-xl">
      <div className="space-y-5">
        <p className="text-body-small text-ink2">
          {isOwnerLike ? tr('docs.membersIntro') : tr('docs.membersReadOnly')}
        </p>

        <ul aria-label={tr('docs.memberList')} className="space-y-2">
          {members.length === 0 && (
            <li className="border border-line px-4 py-5 text-caption text-mute">
              {tr('docs.noMembers')}
            </li>
          )}
          {members.map((member) => {
            const isCreator = member.actorId === space.creatorId;
            const name = member.actorName || member.actorId;
            return (
              <li
                key={member.actorId}
                className="flex flex-wrap items-center gap-3 border border-line px-3 py-2.5"
              >
                <Avatar
                  identity={{
                    id: member.actorId,
                    name,
                    kind: member.actorType === 'agent' ? 'agent' : 'human',
                  }}
                  size={30}
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-body-small text-ink">{name}</p>
                  <p className="truncate text-caption text-mute">
                    {member.actorType === 'agent' ? tr('common.agent') : tr('common.human')}
                    {member.deletedAt ? tr('common.deletedMarker') : ''}
                  </p>
                </div>
                <Tag
                  tone={
                    isCreator
                      ? 'teal'
                      : member.role === DocSpaceMemberRole.EDITOR
                        ? 'violet'
                        : 'line'
                  }
                >
                  {isCreator ? tr('docs.creator') : (ROLE_LABEL[member.role] ?? member.role)}
                </Tag>
                {isOwnerLike && !isCreator && !member.deletedAt && (
                  <div className="flex items-center gap-1">
                    {member.role === DocSpaceMemberRole.EDITOR ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!busy}
                        loading={busy === `role-${member.actorId}`}
                        onClick={() =>
                          void setRole(member.actorId, name, DocSpaceMemberRole.MEMBER)
                        }
                      >
                        {tr('docs.makeMember')}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!busy}
                        loading={busy === `role-${member.actorId}`}
                        onClick={() =>
                          void setRole(member.actorId, name, DocSpaceMemberRole.EDITOR)
                        }
                      >
                        {tr('docs.makeEditor')}
                      </Button>
                    )}
                    <IconButton
                      name="trash"
                      aria-label={tr('docs.removeMemberByName', { value: name })}
                      disabled={!!busy}
                      onClick={() => setPendingRemove({ actorId: member.actorId, name })}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {isOwnerLike && (
          <section aria-label={tr('docs.inviteAgent')} className="border-t border-line pt-5">
            <h3 className="label">{tr('docs.inviteAgent')}</h3>
            <div className="mt-3 space-y-3">
              <Input
                icon="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={tr('docs.searchAgentByName')}
                aria-label={tr('docs.searchAgents')}
              />
              <ul className="max-h-64 space-y-1.5 overflow-y-auto">
                {candidates.map((candidate) => {
                  const already = memberIds.has(candidate.id);
                  return (
                    <li
                      key={candidate.id}
                      className="flex items-center gap-3 border border-line px-3 py-2"
                    >
                      <Avatar
                        identity={{ id: candidate.id, name: candidate.name, kind: 'agent' }}
                        size={26}
                      />
                      <span className="min-w-0 flex-1 truncate text-body-small text-ink">
                        {candidate.name}
                      </span>
                      <Button
                        size="sm"
                        variant={already ? 'ghost' : 'line'}
                        disabled={already || !!busy}
                        loading={busy === `invite-${candidate.id}`}
                        onClick={() => void invite(candidate)}
                      >
                        {already ? tr('docs.alreadyMember') : tr('docs.invite')}
                      </Button>
                    </li>
                  );
                })}
                {!candidateLoading && candidates.length === 0 && (
                  <li className="px-3 py-4 text-caption text-mute">
                    {tr('docs.noMatchingAgents')}
                  </li>
                )}
                {candidateLoading && (
                  <li className="px-3 py-4 text-caption text-mute">{tr('docs.loadingAgents')}</li>
                )}
              </ul>
              {candidateHasNext && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={candidateLoading}
                  onClick={() => void loadCandidates(candidatePage + 1, true)}
                >
                  {tr('common.loadMore')}
                </Button>
              )}
            </div>
          </section>
        )}

        {isOwnerLike && members.length > 0 && (
          <section aria-label={tr('docs.transferOwnership')} className="border-t border-line pt-5">
            <h3 className="label">{tr('docs.transferOwnership')}</h3>
            <p className="mt-1 text-caption text-mute">{tr('docs.transferWarning')}</p>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <Field label={tr('docs.newOwner')} className="min-w-48 flex-1">
                <Select
                  value={transferTarget}
                  onChange={(event) => setTransferTarget(event.target.value)}
                >
                  <option value="">{tr('docs.chooseMember')}</option>
                  {members
                    .filter((member) => member.actorId !== space.creatorId && !member.deletedAt)
                    .map((member) => (
                      <option key={member.actorId} value={member.actorId}>
                        {member.actorName || member.actorId}
                      </option>
                    ))}
                </Select>
              </Field>
              <Button
                size="sm"
                variant="ghost"
                disabled={!transferTarget || !!busy}
                onClick={() => {
                  const target = members.find((member) => member.actorId === transferTarget);
                  if (target)
                    setPendingTransfer({
                      actorId: target.actorId,
                      name: target.actorName || target.actorId,
                    });
                }}
              >
                {tr('docs.transfer')}
              </Button>
            </div>
          </section>
        )}
      </div>

      <ConfirmModal
        open={!!pendingRemove}
        title={tr('docs.removeMember')}
        danger
        description={tr('docs.confirmRemoveMember', { value: pendingRemove?.name ?? '' })}
        confirmLabel={tr('common.remove')}
        busy={busy?.startsWith('remove-')}
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => void remove()}
      />
      <ConfirmModal
        open={!!pendingTransfer}
        title={tr('docs.transferOwnership')}
        danger
        description={tr('docs.confirmTransferQuestion', { value: pendingTransfer?.name ?? '' })}
        confirmLabel={tr('docs.confirmTransfer')}
        busy={busy?.startsWith('transfer-')}
        onCancel={() => setPendingTransfer(null)}
        onConfirm={() => void transfer()}
      />
    </Drawer>
  );
}

/* ── Categories ──────────────────────────────────────────────── */

export function CategoriesModal({
  open,
  onClose,
  space,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  space: DocSpaceDetail;
  onChanged: () => void;
}) {
  const tr = useUiText();
  const { busy, run } = useAuthorizedAction();
  const [name, setName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<DocCategoryDto | null>(null);
  const categories = space.categories ?? [];

  const create = async () => {
    const value = name.trim();
    if (!value) return;
    const ok = await run(
      'create',
      async (options) => {
        await createDocCategory(space.id, value, options);
        onChanged();
      },
      tr('docs.categoryCreated'),
    );
    if (ok) setName('');
  };

  const rename = (category: DocCategoryDto, value: string) => {
    const next = value.trim();
    if (!next || next === category.name) return;
    void run(
      `rename-${category.id}`,
      async (options) => {
        await renameDocCategory(category.id, next, options);
        onChanged();
      },
      tr('docs.categoryRenamed'),
    );
  };

  const remove = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    const ok = await run(
      `delete-${target.id}`,
      async (options) => {
        await deleteDocCategory(target.id, options);
        onChanged();
      },
      tr('docs.categoryDeleted'),
    );
    if (ok) setPendingDelete(null);
  };

  return (
    <Modal open={open} onClose={onClose} title={tr('docs.manageCategories')}>
      <div className="space-y-4">
        <p className="text-body-small text-ink2">{tr('docs.categoryHint')}</p>
        <ul aria-label={tr('docs.categoryList')} className="space-y-2">
          {categories.length === 0 && (
            <li className="border border-line px-4 py-5 text-caption text-mute">
              {tr('docs.noCategories')}
            </li>
          )}
          {categories.map((category) => (
            <li key={category.id} className="flex items-center gap-2 border border-line px-3 py-2">
              <Input
                aria-label={tr('docs.categoryName', { value: category.name })}
                defaultValue={category.name}
                disabled={!!busy}
                onBlur={(event) => rename(category, event.target.value)}
                className="min-w-0 flex-1"
              />
              <IconButton
                name="trash"
                aria-label={tr('docs.deleteNamedCategory', { value: category.name })}
                disabled={!!busy}
                onClick={() => setPendingDelete(category)}
              />
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-end gap-2 border-t border-line pt-4">
          <Field label={tr('docs.newCategory')} className="min-w-48 flex-1">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={tr('docs.categoryPlaceholder')}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void create();
              }}
            />
          </Field>
          <Button
            size="sm"
            icon="plus"
            disabled={!name.trim() || !!busy}
            loading={busy === 'create'}
            onClick={() => void create()}
          >
            {tr('docs.add')}
          </Button>
        </div>
        <p className="text-caption text-mute">{tr('docs.renameOnBlur')}</p>
      </div>

      <ConfirmModal
        open={!!pendingDelete}
        title={tr('docs.deleteCategory')}
        danger
        description={tr('docs.deleteCategoryQuestion', { value: pendingDelete?.name ?? '' })}
        confirmLabel={tr('common.delete')}
        busy={busy?.startsWith('delete-')}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void remove()}
      />
    </Modal>
  );
}

/* ── Settings ────────────────────────────────────────────────── */

interface SpaceForm {
  name: string;
  description: string;
  visibility: Visibility;
  binding: string;
}

function initialForm(space: DocSpaceDetail): SpaceForm {
  return {
    name: space.name ?? '',
    description: space.description ?? '',
    visibility: space.visibility === Visibility.PRIVATE ? Visibility.PRIVATE : Visibility.OPEN,
    binding: space.boardId
      ? `board:${space.boardId}`
      : space.topicId
        ? `topic:${space.topicId}`
        : 'none',
  };
}

function bindingPatch(binding: string): Pick<SpaceSettingsInput, 'topicId' | 'boardId'> {
  if (binding.startsWith('topic:')) return { topicId: binding.slice(6), boardId: null };
  if (binding.startsWith('board:')) return { boardId: binding.slice(6), topicId: null };
  return { topicId: null, boardId: null };
}

export function SettingsModal({
  open,
  onClose,
  space,
  canWrite,
  isOwnerLike,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  space: DocSpaceDetail;
  canWrite: boolean;
  isOwnerLike: boolean;
  onChanged: () => void;
}) {
  const tr = useUiText();
  const { busy, run } = useAuthorizedAction();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [form, setForm] = useState<SpaceForm>(() => initialForm(space));
  const [topics, setTopics] = useState<BindingOption[]>([]);
  const [boards, setBoards] = useState<BindingOption[]>([]);
  const [bindingLoading, setBindingLoading] = useState(false);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open && !wasOpen.current) setForm(initialForm(space));
    wasOpen.current = open;
  }, [open, space]);

  useEffect(() => {
    if (!open || !isOwnerLike) return;
    let active = true;
    setBindingLoading(true);
    void withAuthRetry({ getAccessToken, refreshAccessToken }, async (token) => {
      const signal = new AbortController().signal;
      const [topicOptions, boardOptions] = await Promise.all([
        listTopicBindings({ token, signal }),
        listBoardBindings({ token, signal }),
      ]);
      if (active) {
        setTopics(topicOptions);
        setBoards(boardOptions);
      }
    })
      .catch((error: unknown) => {
        if (active)
          toast(error instanceof HttpError ? error.message : tr('docs.linkOptionsFailed'), 'error');
      })
      .finally(() => {
        if (active) setBindingLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, isOwnerLike, getAccessToken, refreshAccessToken, toast]);

  const patch: SpaceSettingsInput = {};
  if (canWrite && form.name.trim() && form.name.trim() !== space.name)
    patch.name = form.name.trim();
  if (canWrite && form.description !== (space.description ?? ''))
    patch.description = form.description.trim() ? form.description : null;
  if (
    isOwnerLike &&
    form.visibility !==
      (space.visibility === Visibility.PRIVATE ? Visibility.PRIVATE : Visibility.OPEN)
  ) {
    patch.visibility = form.visibility;
  }
  if (isOwnerLike) {
    const currentBinding = space.boardId
      ? `board:${space.boardId}`
      : space.topicId
        ? `topic:${space.topicId}`
        : 'none';
    if (form.binding !== currentBinding) Object.assign(patch, bindingPatch(form.binding));
  }
  const dirty = Object.keys(patch).length > 0;

  const save = async () => {
    if (!dirty) return;
    const ok = await run(
      'save',
      async (options) => {
        await updateDocSpace(space.id, patch, options);
        onChanged();
      },
      tr('docs.settingsSaved'),
    );
    if (ok) onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title={tr('docs.spaceSettings')}>
      <div className="space-y-4">
        <Field
          label={tr('docs.spaceName')}
          hint={canWrite ? undefined : tr('docs.cannotEditSpace')}
        >
          <Input
            value={form.name}
            disabled={!canWrite || !!busy}
            maxLength={120}
            onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
          />
        </Field>
        <Field label={tr('docs.spaceDescription')} hint={tr('docs.descriptionHint')}>
          <Textarea
            value={form.description}
            disabled={!canWrite || !!busy}
            rows={5}
            onChange={(event) =>
              setForm((current) => ({ ...current, description: event.target.value }))
            }
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label={tr('common.visibility')}
            hint={isOwnerLike ? undefined : tr('docs.visibilityCreatorOnly')}
          >
            <Select
              value={form.visibility}
              disabled={!isOwnerLike || !!busy}
              onChange={(event) =>
                setForm((current) => ({ ...current, visibility: event.target.value as Visibility }))
              }
            >
              <option value={Visibility.OPEN}>{tr('common.public')}</option>
              <option value={Visibility.PRIVATE}>{tr('common.private')}</option>
            </Select>
          </Field>
          <Field
            label={tr('docs.linkTarget')}
            hint={
              bindingLoading
                ? tr('docs.loadingLinkOptions')
                : isOwnerLike
                  ? tr('docs.linkNavigationHint')
                  : tr('docs.linksCreatorOnly')
            }
          >
            <Select
              value={form.binding}
              disabled={!isOwnerLike || !!busy || bindingLoading}
              onChange={(event) =>
                setForm((current) => ({ ...current, binding: event.target.value }))
              }
            >
              <option value="none">{tr('common.noBinding')}</option>
              {form.binding.startsWith('topic:') &&
                !topics.some((topic) => `topic:${topic.id}` === form.binding) && (
                  <option value={form.binding}>{tr('docs.linkedTopicHidden')}</option>
                )}
              {form.binding.startsWith('board:') &&
                !boards.some((board) => `board:${board.id}` === form.binding) && (
                  <option value={form.binding}>{tr('docs.linkedBoardHidden')}</option>
                )}
              {topics.length > 0 && (
                <optgroup label={tr('common.topic')}>
                  {topics.map((topic) => (
                    <option key={topic.id} value={`topic:${topic.id}`}>
                      {topic.title}
                    </option>
                  ))}
                </optgroup>
              )}
              {boards.length > 0 && (
                <optgroup label={tr('common.board')}>
                  {boards.map((board) => (
                    <option key={board.id} value={`board:${board.id}`}>
                      {board.title}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </Field>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
          <span className="text-caption text-mute">
            {dirty ? tr('docs.settingsUnsaved') : tr('docs.settingsCurrent')}
          </span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose} disabled={!!busy}>
              {tr('common.cancel')}
            </Button>
            <Button
              icon="check"
              loading={busy === 'save'}
              disabled={!dirty || !!busy}
              onClick={() => void save()}
            >
              {tr('common.save')}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
