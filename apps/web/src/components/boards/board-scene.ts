/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Board页面临时滚动锚点与任务回焦
 * [代码职责] 当前Board页面的局部实现，保持既有查询和共享详情边界。
 * [权威文档] DocSpace Agent Chamber docs/frontend/frontend-architecture.md §8.2–8.3、§12。
 * [关键不变量] 只存DOM位置/ID，不复制任务数组，不持久化保存视图。
 * [修改检查]
 *   □ 已读权威文档，确认设计意图
 *   □ 已核对不变量与关联代码影响面
 *   □ 合同或归属变化同步文档侧Hook
 *   □ 已完成风险匹配验证
 * =============================================================================
 */
/** A single page-local DOM scene. No task arrays or persistent saved views live here. */
export interface BoardScene {
  /** Scroll positions indexed by the existing Board/column/result scroll containers. */
  scrolls: { key: string; top: number; left: number; anchor?: string; offset: number }[];
}

/** Visible task buttons are shared by cards, search results and focus restoration. */
export function taskTitleButtons(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('[data-task-title]')).filter(
    (node) => !node.closest('[hidden]'),
  );
}

/** Capture the first visible task and its relative offset before a read replaces a window. */
export function captureBoardScene(root: HTMLElement): BoardScene {
  return {
    scrolls: Array.from(
      root.querySelectorAll<HTMLElement>(
        '[data-board-scroll], [data-board-column-scroll], [data-task-results]',
      ),
    )
      .filter((node) => !node.closest('[hidden]'))
      .map((node) => {
        const top = node.getBoundingClientRect().top;
        const anchor = Array.from(node.querySelectorAll<HTMLElement>('[data-task-card]')).find(
          (card) => card.getBoundingClientRect().bottom > top + 1,
        );
        return {
          key:
            node.dataset.boardColumnScroll ??
            (node.hasAttribute('data-task-results') ? 'results' : 'board'),
          top: node.scrollTop,
          left: node.scrollLeft,
          anchor: anchor?.dataset.taskCard,
          offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
        };
      }),
  };
}

/** Restore existing DOM anchors after commit, falling back to the previous numeric position. */
export function restoreBoardScene(root: HTMLElement, scene: BoardScene) {
  for (const saved of scene.scrolls) {
    const node = Array.from(
      root.querySelectorAll<HTMLElement>(
        '[data-board-scroll], [data-board-column-scroll], [data-task-results]',
      ),
    ).find(
      (entry) =>
        (entry.dataset.boardColumnScroll ??
          (entry.hasAttribute('data-task-results') ? 'results' : 'board')) === saved.key,
    );
    if (!node || node.closest('[hidden]')) continue;
    node.scrollTop = saved.top;
    node.scrollLeft = saved.left;
    const anchor =
      saved.anchor &&
      Array.from(node.querySelectorAll<HTMLElement>('[data-task-card]')).find(
        (card) => card.dataset.taskCard === saved.anchor,
      );
    if (anchor)
      node.scrollTop +=
        anchor.getBoundingClientRect().top - node.getBoundingClientRect().top - saved.offset;
  }
}
