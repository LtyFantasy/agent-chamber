'use client';
/** AGENT-CODE-HOOK | docs/frontend/web-next-foundation.md §6
 * Modal 可用 headerContent 放置导航。标题语义、关闭、焦点和锁滚始终由公共浮层管理。
 */
import { useUiText } from '../i18n/client';
import { createPortal } from 'react-dom';
import { useRef, type ReactNode } from 'react';
import { useVisualViewport } from '../lib/use-visual-viewport';
import { cn } from '../utils/cn';
import { IconButton } from './buttons';
import { useOverlay } from './use-overlay';

interface OverlayBaseProps {
  open: boolean;
  onClose: () => void;
  title: string;
  code?: string;
  children: ReactNode;
  className?: string;
}

export interface DrawerProps extends OverlayBaseProps {
  /** Keep the workspace recognizable while the drawer owns interaction. */
  backdrop?: 'context';
  /** 左侧目录自管滚动，保留右侧的关闭热区，视口随软键盘收缩。 */
  placement?: 'left-navigation' | 'right';
}

/** Shared portal, dialog semantics, backdrop and accessible close action. */
function OverlayFrame({ open, onClose, title, code, children, className, backdrop, placement, kind, headerContent }: DrawerProps & Pick<ModalProps, 'headerContent'> & { kind: 'modal' | 'drawer' }) {
  const tr = useUiText();
  const overlay = useOverlay(open, onClose);
  const navigation = kind === 'drawer' && placement === 'left-navigation';
  const frame = useRef<HTMLDivElement>(null);
  useVisualViewport(frame, open && navigation);
  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    <div ref={frame} className={cn('fixed inset-0 anim-in', kind === 'modal' ? 'grid place-items-center p-4' : navigation ? 'flex' : 'flex justify-end')} style={{ zIndex: overlay.zIndex }}>
      <div aria-hidden="true" data-testid="overlay-backdrop" className={cn('absolute inset-0', backdrop === 'context' ? 'bg-bg/55' : 'bg-bg/70 backdrop-blur-sm')} onClick={overlay.dismiss} />
      <div ref={overlay.ref} role="dialog" aria-modal="true" aria-labelledby={overlay.titleId} tabIndex={-1} className={cn('relative panel brackets brackets-teal bg-strong flex flex-col min-h-0 outline-none',
        navigation ? 'h-full w-[calc(100%-2.75rem)] max-w-sm pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] motion-safe:transition-transform motion-safe:duration-200 motion-safe:starting:-translate-x-full' :
          kind === 'modal' ? 'anim-up w-full max-w-xl max-h-[90dvh]' : 'anim-up h-full w-full max-w-md', className)}>
        <div className={cn('flex items-center justify-between border-b border-line shrink-0', headerContent ? 'gap-2 px-4 py-2.5' : navigation ? 'gap-4 pl-4 pr-2 py-1' : 'gap-4 px-6 py-4')}>
          {headerContent ? (
            <>
              <h2 id={overlay.titleId} className="sr-only">{title}</h2>
              {headerContent}
            </>
          ) : (
            <div className="flex items-center gap-3 min-w-0"><span className="w-1.5 h-1.5 bg-teal shrink-0" /><h2 id={overlay.titleId} className="label break-words">{title}</h2>{code && <span className="mono text-caption text-mute">{code}</span>}</div>
          )}
          <IconButton name="close" className={navigation ? 'min-h-11 min-w-11 border-transparent' : undefined} aria-label={tr('ui.closeDialog')} onClick={overlay.dismiss} />
        </div>
        <div className={navigation ? 'flex flex-1 min-h-0 flex-col overflow-y-auto overscroll-contain' : 'p-6 overflow-y-auto overscroll-contain min-h-0'}>{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export interface ModalProps extends OverlayBaseProps {
  /** Replace the visible heading with navigation or actions. Title still names the dialog. */
  headerContent?: ReactNode;
}
/** Centered body-portal modal with scrolling content and visible mobile actions. */
export function Modal(props: ModalProps) {
  return <OverlayFrame {...props} kind="modal" />;
}

/** 默认右侧抽屉。左侧导航复用同一套焦点、遮罩和嵌套关闭逻辑。 */
export function Drawer(props: DrawerProps) {
  return <OverlayFrame {...props} kind="drawer" />;
}
