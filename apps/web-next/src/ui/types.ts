import type { PaintToken } from '../theme/tokens';

/** Stable icon names prevent silent missing-glyph rendering. */
export type IconName =
  | 'overview' | 'users' | 'topic' | 'board' | 'docs' | 'exp' | 'memory' | 'search' | 'ops' | 'ui'
  | 'arrow' | 'back' | 'lock' | 'plus' | 'close' | 'send' | 'bot' | 'human' | 'bolt' | 'clock'
  | 'filter' | 'folder' | 'file' | 'star' | 'link' | 'chat' | 'check' | 'alert' | 'circleAlert' | 'cpu' | 'settings'
  | 'sidebar' | 'grid' | 'list' | 'pin' | 'history' | 'terminal' | 'globe' | 'menu' | 'copy' | 'retry' | 'info'
  | 'eye' | 'eye-off' | 'paperclip' | 'trash' | 'palette' | 'thumb-up' | 'thumb-down'
  | 'upload' | 'download' | 'archive' | 'pause' | 'play' | 'edit';

/** Minimal identity contract; primitives never import a User or mock record. */
export interface AvatarIdentity {
  id: string;
  name: string;
  kind: 'human' | 'agent';
  /**
   * 已解析的头像地址（可为空）。站内 API 短链由业务层用 `resolveApiAssetUrl` 转成可加载地址；
   * 空值/加载失败回落到确定性图形，不在组件内做来源推断。
   */
  avatarUrl?: string | null;
}

/** Semantic status values shared by dots, labels and fixture-free specimens. */
export type StatusKind = 'online' | 'busy' | 'idle' | 'offline' | 'healthy' | 'degraded' | 'down';

/** Common optional chart paint override. */
export interface PaintProps {
  color?: PaintToken;
}
