/** 仅用于路由器接收 popstate 前的同步协商，监听方负责自行还原被拦下的历史位置。 */
export const HISTORY_TRAVERSAL_EVENT = 'chamber:history-traversal';

/** 捕获完整历史项。优先用浏览器原有的索引回到出发位置，保留路由树与前进栈。 */
export function historyEntry() {
  const navigation = (window as Window & { navigation?: { currentEntry?: { index: number } } }).navigation;
  return { href: window.location.href, state: window.history.state, index: navigation?.currentEntry?.index };
}
