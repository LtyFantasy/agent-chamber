import { useLayoutEffect, type RefObject } from 'react';

// 手机软键盘可能只平移或缩小可见视口。仅调整需要贴边的面板，双指缩放交给浏览器。
export function useVisualViewport(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const el = ref.current;
    const viewport = window.visualViewport;
    if (!enabled || !el || !viewport) return;
    const resize = () => {
      el.style.height = viewport.scale === 1 ? viewport.height + 'px' : '';
      el.style.top = viewport.scale === 1 ? viewport.offsetTop + 'px' : '';
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
      el.style.height = el.style.top = '';
    };
  }, [enabled, ref]);
}
