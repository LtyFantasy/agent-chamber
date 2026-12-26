import { useRef, type TouchEvent } from 'react';

// AGENT-CODE-HOOK · plans/remote-harness-sessions-prototype.md §12.19
// 观察手势，不拦截浏览器滚动。仅从消息区靠左的留白/普通文字起手，避开系统返回沿和横向内容。
export function useDirectorySwipe(direction: 'open' | 'close', commit: () => void) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const cancel = () => {
    start.current = null;
  };
  return {
    onTouchStart(event: TouchEvent<HTMLElement>) {
      cancel();
      const target = event.target;
      if (
        event.touches.length !== 1 ||
        !(target instanceof Element) ||
        !event.currentTarget.contains(target) ||
        target.closest(
          'input,textarea,select,a,pre,code,table,details,img,video,[contenteditable]',
        ) ||
        (window.visualViewport && window.visualViewport.scale !== 1)
      )
        return;
      const { clientX: x, clientY: y } = event.touches[0];
      if (
        direction === 'open' &&
        (x < 20 ||
          x > 76 ||
          !target.closest('[data-session-timeline]') ||
          target.closest('button,[role="button"]') ||
          document.querySelector('[aria-modal="true"]'))
      )
        return;
      start.current = { x, y };
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      if (!start.current) return;
      const { x, y } = start.current;
      const point = event.touches[0];
      if (
        event.touches.length !== 1 ||
        Math.abs(point.clientY - y) > Math.max(12, Math.abs(point.clientX - x))
      )
        cancel();
    },
    onTouchEnd(event: TouchEvent<HTMLElement>) {
      const origin = start.current;
      cancel();
      if (
        !origin ||
        event.touches.length ||
        event.changedTouches.length !== 1 ||
        window.getSelection()?.isCollapsed === false
      )
        return;
      const point = event.changedTouches[0];
      const distance = (point.clientX - origin.x) * (direction === 'open' ? 1 : -1);
      if (distance >= 56 && distance > Math.abs(point.clientY - origin.y) * 2) commit();
    },
    onTouchCancel: cancel,
  };
}
