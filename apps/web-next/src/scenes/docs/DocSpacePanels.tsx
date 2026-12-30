'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 文档空间治理面板：分类管理。
 * [代码职责] 收集输入 → 调 docs-admin-api → 成功后通知宿主刷新空间；确认动作走
 *            面板内 Modal，不弹原生 confirm。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs；
 *            docs/api-definition.md §16 分类端点。
 * [关键不变量] ① 管理动作只在 isOwnerLike/canWrite 为真时渲染，且后端 403 原样提示；
 *            ② 删除分类必须二次确认；③ 面板不缓存空间数据，
 *            显示值始终来自最新 space prop，避免刷新后与后端漂移。
 * [关联代码] src/lib/docs-admin-api.ts — 写通道；src/scenes/docs/DocSpaceAdmin.tsx — 宿主；
 *            tests/docspace-admin.test.tsx — 权限门禁与动作回归。
 * [修改检查]
 *   □ 已读 [权威文档]，确认动作权限与后端一致
 *   □ 新增破坏性动作前补二次确认与失败提示
 *   □ 不把 403 当成功，不在前端伪造角色变更
 * =============================================================================
 */

import { useUiText } from '../../i18n/client';
import { useState } from 'react';
import type { DocCategoryDto, DocSpaceDetail } from '@agent-chamber/shared';
import { ConfirmModal, useAuthorizedAction } from '../../components/ResourceActions';
import { createDocCategory, deleteDocCategory, renameDocCategory } from '../../lib/docs-admin-api';
import { Button, Field, IconButton, Input, Modal } from '../../ui';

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
