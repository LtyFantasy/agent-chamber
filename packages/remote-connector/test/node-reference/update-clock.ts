/**
 * AGENT-CODE-HOOK | Remote Harness §12.22 · 独立的单次查更定时器
 * 只由工作进程持有。长下载期间不重入，退避从失败时算起。
 */
export function updateClock(poll: () => Promise<boolean>) {
  let due = Date.now() + 15_000;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let checking = false;

  // 启动、试运行确认和重连时按墙钟复核。睡眠跨过多个周期也只补一次。
  function wake() {
    if (closed || checking) return;
    clearTimeout(timer);
    timer = setTimeout(check, Math.max(0, due - Date.now()));
  }
  async function check() {
    if (closed) return;
    checking = true;
    const started = Date.now();
    try {
      const ok = await poll();
      due = ok ? started + 6 * 60 * 60 * 1000 : Date.now() + 30 * 60 * 1000;
    } catch {
      due = Date.now() + 30 * 60 * 1000;
    } finally {
      checking = false;
      wake();
    }
  }
  return {
    wake,
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
