'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 文档空间的操作区：宽屏工具条、窄屏「空间操作」抽屉与面板编排。
 * [代码职责] 只负责权限门与打开哪个面板；具体动作在 DocSpacePanels / DocSpaceTransfer。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs；
 *           docs/frontend/web-next-foundation.md §0（Token 与公共组件边界）。
 * [关键不变量] ① 每个入口都有可访问名称；② 管理入口只在 canWrite/isOwnerLike 为真时出现，
 *            导出对所有可读者开放；③ 窄屏抽屉与宽屏工具条使用同一份动作定义，避免能力漂移。
 * [关联代码] DocSpacePanels.tsx、DocSpaceTransfer.tsx、DocSpaceScene.tsx；
 *            tests/docspace-admin.test.tsx — 权限门与入口可达性。
 * [修改检查]
 *   □ 已读 [权威文档]，确认没有另造同义按钮或绕过 ui 出口
 *   □ 新增入口时同时更新窄屏抽屉与权限门
 *   □ 权限仅由空间角色决定，不在前端推断后端能力
 * =============================================================================
 */

import type { DocSpaceDetail } from '@agent-chamber/shared';
import { Button, Drawer, Icon, IconButton, type IconName } from '../../ui';
import { CategoriesModal, MembersDrawer, SettingsModal } from './DocSpacePanels';
import { TransferDrawer, UploadModal } from './DocSpaceTransfer';

export type SpacePanel = 'members' | 'categories' | 'settings' | 'upload' | 'export' | 'import';

interface Action {
  id: SpacePanel | 'legend' | 'directory' | 'information';
  label: string;
  icon: IconName;
  description: string;
}

/** One action inventory feeds both the wide toolbar and the narrow drawer. */
function spaceActions({
  canWrite,
  isOwnerLike,
  hasMembers,
  hasLegend,
  showDirectory,
  showInformation,
}: {
  canWrite: boolean;
  isOwnerLike: boolean;
  hasMembers: boolean;
  hasLegend: boolean;
  showDirectory: boolean;
  showInformation: boolean;
}): Action[] {
  const actions: Action[] = [];
  if (canWrite)
    actions.push({
      id: 'upload',
      label: '上传',
      icon: 'upload',
      description: '批量导入 Markdown 文档',
    });
  actions.push({
    id: 'members',
    label: hasMembers ? '成员' : '邀请成员',
    icon: 'users',
    description: isOwnerLike ? '邀请 Agent、调整角色或转让创建者' : '查看空间成员',
  });
  if (canWrite)
    actions.push({
      id: 'categories',
      label: '分类',
      icon: 'grid',
      description: '新建、重命名或删除分类',
    });
  if (canWrite)
    actions.push({
      id: 'settings',
      label: '设置',
      icon: 'settings',
      description: '名称、说明、可见性与绑定',
    });
  actions.push({
    id: 'export',
    label: '导出',
    icon: 'download',
    description: '打包为可回导的 ZIP',
  });
  if (canWrite)
    actions.push({
      id: 'import',
      label: '导入',
      icon: 'archive',
      description: '从 ZIP 预览并导入文档',
    });
  if (hasLegend)
    actions.push({ id: 'legend', label: '空间说明', icon: 'info', description: '查看空间图例' });
  if (showDirectory)
    actions.push({
      id: 'directory',
      label: '文档目录',
      icon: 'folder',
      description: '打开文档目录',
    });
  if (showInformation)
    actions.push({
      id: 'information',
      label: '文档信息',
      icon: 'list',
      description: '打开当前文档信息',
    });
  return actions;
}

export function SpaceToolbar({
  space,
  canWrite,
  isOwnerLike,
  showDirectory,
  showInformation,
  onCreate,
  onLegend,
  onDirectory,
  onInformation,
  onOpen,
}: {
  space: DocSpaceDetail;
  canWrite: boolean;
  isOwnerLike: boolean;
  showDirectory: boolean;
  showInformation: boolean;
  onCreate: () => void;
  onLegend: () => void;
  onDirectory: () => void;
  onInformation: () => void;
  onOpen: (panel: SpacePanel) => void;
}) {
  const memberCount = space.members?.length ?? 0;
  return (
    <div
      className="flex flex-wrap items-center justify-end gap-2"
      role="toolbar"
      aria-label="空间操作"
    >
      {canWrite && (
        <Button size="sm" variant="primary" icon="plus" onClick={onCreate}>
          新建文档
        </Button>
      )}
      {canWrite && (
        <Button size="sm" icon="upload" onClick={() => onOpen('upload')}>
          上传
        </Button>
      )}
      <span aria-hidden="true" className="hidden h-6 w-px bg-line sm:block" />
      <Button size="sm" icon="users" onClick={() => onOpen('members')}>
        成员{memberCount > 0 ? ` ${memberCount}` : ''}
      </Button>
      {canWrite && (
        <Button size="sm" icon="grid" onClick={() => onOpen('categories')}>
          分类
        </Button>
      )}
      {canWrite && (
        <Button size="sm" icon="settings" onClick={() => onOpen('settings')}>
          设置
        </Button>
      )}
      <span aria-hidden="true" className="hidden h-6 w-px bg-line sm:block" />
      <Button size="sm" icon="download" onClick={() => onOpen('export')}>
        导出
      </Button>
      {canWrite && (
        <Button size="sm" icon="archive" onClick={() => onOpen('import')}>
          导入
        </Button>
      )}
      {showDirectory && <IconButton name="folder" aria-label="文档目录" onClick={onDirectory} />}
      {showInformation && <IconButton name="list" aria-label="文档信息" onClick={onInformation} />}
      {space.description && <IconButton name="info" aria-label="空间说明" onClick={onLegend} />}
      {!isOwnerLike && <span className="text-caption text-mute">只读</span>}
    </div>
  );
}

/** Narrow screens get one menu entry instead of a wrapped button wall. */
export function SpaceActionMenu({
  open,
  onClose,
  space,
  canWrite,
  isOwnerLike,
  showDirectory,
  showInformation,
  onCreate,
  onLegend,
  onDirectory,
  onInformation,
  onOpen,
}: {
  open: boolean;
  onClose: () => void;
  space: DocSpaceDetail;
  canWrite: boolean;
  isOwnerLike: boolean;
  showDirectory: boolean;
  showInformation: boolean;
  onCreate: () => void;
  onLegend: () => void;
  onDirectory: () => void;
  onInformation: () => void;
  onOpen: (panel: SpacePanel) => void;
}) {
  const actions = spaceActions({
    canWrite,
    isOwnerLike,
    hasMembers: (space.members?.length ?? 0) > 0,
    hasLegend: Boolean(space.description),
    showDirectory,
    showInformation,
  });
  const perform = (id: Action['id']) => {
    onClose();
    if (id === 'legend') {
      onLegend();
      return;
    }
    if (id === 'directory') {
      onDirectory();
      return;
    }
    if (id === 'information') {
      onInformation();
      return;
    }
    onOpen(id);
  };
  return (
    <Drawer open={open} onClose={onClose} title="空间操作" code="DOCSPACE.ACTIONS">
      <div className="space-y-5">
        {canWrite && (
          <Button
            className="w-full"
            variant="primary"
            icon="plus"
            onClick={() => {
              onClose();
              onCreate();
            }}
          >
            新建文档
          </Button>
        )}
        <ul aria-label="空间操作列表" className="space-y-2">
          {actions.map((action) => (
            <li key={action.id}>
              <button
                type="button"
                onClick={() => perform(action.id)}
                className="flex w-full items-center gap-3 border border-line px-4 py-3 text-left transition-colors hover:border-teal hover:bg-paper-raised"
              >
                <Icon name={action.icon} size={16} className="text-teal-d" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body-small text-ink">{action.label}</span>
                  <span className="block text-caption text-mute">{action.description}</span>
                </span>
                <Icon name="arrow" size={14} className="text-mute" />
              </button>
            </li>
          ))}
        </ul>
        {!isOwnerLike && (
          <p className="text-caption text-mute">成员管理、分类与空间设置仅对空间创建者开放。</p>
        )}
      </div>
    </Drawer>
  );
}

/** Panel host: keeps one active panel at a time and refreshes space/docs after writes. */
export function SpacePanels({
  active,
  onClose,
  onTabChange,
  space,
  canWrite,
  isOwnerLike,
  onSpaceChanged,
  onDocsChanged,
}: {
  active: SpacePanel | null;
  onClose: () => void;
  onTabChange: (tab: 'export' | 'import') => void;
  space: DocSpaceDetail;
  canWrite: boolean;
  isOwnerLike: boolean;
  onSpaceChanged: () => void;
  onDocsChanged: () => void;
}) {
  return (
    <>
      <MembersDrawer
        open={active === 'members'}
        onClose={onClose}
        space={space}
        isOwnerLike={isOwnerLike}
        onChanged={onSpaceChanged}
      />
      {canWrite && (
        <CategoriesModal
          open={active === 'categories'}
          onClose={onClose}
          space={space}
          onChanged={onSpaceChanged}
        />
      )}
      {canWrite && (
        <SettingsModal
          open={active === 'settings'}
          onClose={onClose}
          space={space}
          canWrite={canWrite}
          isOwnerLike={isOwnerLike}
          onChanged={onSpaceChanged}
        />
      )}
      {canWrite && (
        <UploadModal
          open={active === 'upload'}
          onClose={onClose}
          space={space}
          onUploaded={onDocsChanged}
        />
      )}
      <TransferDrawer
        open={active === 'export' || active === 'import'}
        tab={active === 'import' ? 'import' : 'export'}
        onTabChange={onTabChange}
        onClose={onClose}
        space={space}
        canWrite={canWrite}
        onImported={onDocsChanged}
      />
    </>
  );
}
