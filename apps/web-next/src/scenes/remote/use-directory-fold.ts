import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

// AGENT-CODE-HOOK · plans/remote-harness-sessions-prototype.md §12.19
// 侧栏改变行宽时，同一个 scrollTop 可能已经偏离好几条消息。只在用户收放时读布局，
// 优先对齐屏内第一行消息或段落。贴底阅读仍交给 Timeline 的 ResizeObserver。
function readingPosition(root: HTMLElement | null) {
  const view = root?.querySelector<HTMLElement>('[data-session-timeline]');
  if (!view || view.scrollHeight - view.clientHeight - view.scrollTop < 36) return;
  const viewport = view.getBoundingClientRect();
  for (const row of view.children) {
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom <= viewport.top) continue;
    if (bounds.top >= viewport.bottom) break;
    if (bounds.top >= viewport.top) return { view, item: row, top: bounds.top };
    // 一条长回复可能独占数屏，优先保住其中可见的段落、列表项或代码块。
    for (const item of row.querySelectorAll('p,li,pre,tr')) {
      const { top } = item.getBoundingClientRect();
      if (top >= viewport.bottom) break;
      if (top >= viewport.top) return { view, item, top };
    }
    if (bounds.bottom >= viewport.bottom) return { view, item: row, top: bounds.top };
  }
}

export function useDirectoryFold(ownerId: string, workspace: RefObject<HTMLElement | null>) {
  const key = 'chamber.remote.sidebar.v1.' + ownerId;
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(key) === 'collapsed';
    } catch {
      return false;
    }
  });
  const position = useRef<ReturnType<typeof readingPosition>>(undefined);
  useLayoutEffect(() => {
    const anchor = position.current;
    position.current = undefined;
    if (anchor && anchor.view.contains(anchor.item)) {
      anchor.view.scrollTop += anchor.item.getBoundingClientRect().top - anchor.top;
    }
  }, [collapsed]);

  const toggleList = () => {
    position.current = readingPosition(workspace.current);
    setCollapsed(!collapsed);
    try {
      localStorage.setItem(key, collapsed ? 'expanded' : 'collapsed');
    } catch {
      // 只持久化该账号的显示偏好，受限浏览器仍可在本页收放。
    }
  };
  return { collapsed, toggleList };
}
