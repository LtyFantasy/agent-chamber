import { HISTORY_TRAVERSAL_EVENT } from './lib/history-traversal';

// 页面挂载后才注册 popstate 可能晚于 App Router，跨路由时编辑器已经卸载。
// 从客户端启动入口先发出可取消的同步事件。正常导航、无草稿页均交还原生路由。
window.addEventListener('popstate', (event) => {
  const traversal = new Event(HISTORY_TRAVERSAL_EVENT, { cancelable: true });
  if (!window.dispatchEvent(traversal)) event.stopImmediatePropagation();
}, true);
