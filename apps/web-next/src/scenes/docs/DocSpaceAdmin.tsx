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

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import type { DocSpaceDetail } from '@agent-chamber/shared';
import { Button, Drawer, Icon, IconButton, type IconName } from '../../ui';
import { ResourceMembers } from '../../components/ResourceMembers';
import { ResourceSettings } from '../../components/ResourceSettings';
import { spaceResource } from '../../lib/use-resource-access';
import { CategoriesModal } from './DocSpacePanels';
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
      label: uiText('docs.upload'),
      icon: 'upload',
      description: uiText('docs.bulkImportMarkdown'),
    });
  actions.push({
    id: 'members',
    label:
      hasMembers || !isOwnerLike ? uiText('common.membersLabel') : uiText('common.inviteMember'),
    icon: 'users',
    description: isOwnerLike ? uiText('docs.manageMembersHint') : uiText('docs.viewMembers'),
  });
  if (canWrite)
    actions.push({
      id: 'categories',
      label: uiText('docs.category'),
      icon: 'grid',
      description: uiText('docs.categoriesHint'),
    });
  if (canWrite)
    actions.push({
      id: 'settings',
      label: uiText('docs.settings'),
      icon: 'settings',
      description: uiText('docs.settingsHint'),
    });
  actions.push({
    id: 'export',
    label: uiText('docs.export'),
    icon: 'download',
    description: uiText('docs.exportHint'),
  });
  if (canWrite)
    actions.push({
      id: 'import',
      label: uiText('docs.import'),
      icon: 'archive',
      description: uiText('docs.importHint'),
    });
  if (hasLegend)
    actions.push({
      id: 'legend',
      label: uiText('docs.spaceDescription'),
      icon: 'info',
      description: uiText('docs.viewSpaceLegend'),
    });
  if (showDirectory)
    actions.push({
      id: 'directory',
      label: uiText('docs.directory'),
      icon: 'folder',
      description: uiText('docs.openDirectory'),
    });
  if (showInformation)
    actions.push({
      id: 'information',
      label: uiText('docs.documentInfo'),
      icon: 'list',
      description: uiText('docs.openDocumentInfo'),
    });
  return actions;
}

export function SpaceToolbar({
  space,
  canWrite,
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
  const tr = useUiText();
  const memberCount = space.members?.length ?? 0;
  return (
    <div
      className="flex flex-wrap items-center justify-end gap-2"
      role="toolbar"
      aria-label={tr('docs.spaceActions')}
    >
      {canWrite && (
        <Button size="sm" variant="primary" icon="plus" onClick={onCreate}>
          {tr('docs.newDocument')}
        </Button>
      )}
      {canWrite && (
        <Button size="sm" icon="upload" onClick={() => onOpen('upload')}>
          {tr('docs.upload')}
        </Button>
      )}
      <span aria-hidden="true" className="hidden h-6 w-px bg-line sm:block" />
      <Button size="sm" icon="users" onClick={() => onOpen('members')}>
        {tr('docs.membersWithCount', { value: memberCount > 0 ? ` ${memberCount}` : '' })}
      </Button>
      {canWrite && (
        <Button size="sm" icon="grid" onClick={() => onOpen('categories')}>
          {tr('docs.category')}
        </Button>
      )}
      {canWrite && (
        <Button size="sm" icon="settings" onClick={() => onOpen('settings')}>
          {tr('docs.settings')}
        </Button>
      )}
      <span aria-hidden="true" className="hidden h-6 w-px bg-line sm:block" />
      <Button size="sm" icon="download" onClick={() => onOpen('export')}>
        {tr('docs.export')}
      </Button>
      {canWrite && (
        <Button size="sm" icon="archive" onClick={() => onOpen('import')}>
          {tr('docs.import')}
        </Button>
      )}
      {showDirectory && (
        <IconButton name="folder" aria-label={tr('docs.directory')} onClick={onDirectory} />
      )}
      {showInformation && (
        <IconButton name="list" aria-label={tr('docs.documentInfo')} onClick={onInformation} />
      )}
      {space.description && (
        <IconButton name="info" aria-label={tr('docs.spaceDescription')} onClick={onLegend} />
      )}
      {!canWrite && <span className="text-caption text-mute">{tr('common.readOnly')}</span>}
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
  const tr = useUiText();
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
    <Drawer open={open} onClose={onClose} title={tr('docs.spaceActions')}>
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
            {tr('docs.newDocument')}
          </Button>
        )}
        <ul aria-label={tr('docs.spaceActionList')} className="space-y-2">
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
        {!canWrite && <p className="text-caption text-mute">{tr('docs.creatorOnly')}</p>}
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
  onDeleted,
}: {
  active: SpacePanel | null;
  onClose: () => void;
  onTabChange: (tab: 'export' | 'import') => void;
  space: DocSpaceDetail;
  canWrite: boolean;
  isOwnerLike: boolean;
  onSpaceChanged: () => void;
  onDocsChanged: () => void;
  onDeleted?: () => void;
}) {
  return (
    <>
      {active === 'members' && (
        <ResourceMembers
          onClose={onClose}
          resource={spaceResource(space)}
          canManage={isOwnerLike}
          onChanged={onSpaceChanged}
        />
      )}
      {canWrite && (
        <CategoriesModal
          open={active === 'categories'}
          onClose={onClose}
          space={space}
          onChanged={onSpaceChanged}
        />
      )}
      {canWrite && active === 'settings' && (
        <ResourceSettings
          onClose={onClose}
          resource={spaceResource(space)}
          canManage={isOwnerLike}
          onChanged={onSpaceChanged}
          onDeleted={onDeleted}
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
