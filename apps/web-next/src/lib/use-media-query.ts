'use client';
import { useEffect, useState } from 'react';

/**
 * 订阅一条媒体查询。
 *
 * 初始值恒为 false（服务端与首帧都没有 window 依据），effect 内读取真实值并订阅变化；
 * 宽屏两栏/窄屏 Drawer 这类**布局形态**判断用它，不要读 `window.innerWidth` 猜断点——
 * 断点只有一处声明（`min-width: 1280px` = Tailwind `xl`），测试也能直接控制匹配结果。
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}
