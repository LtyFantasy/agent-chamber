/**
 * AGENT-CODE-HOOK | Remote Harness §12.27
 * 商店注册变化只触发候选自检，不授权抢停。提交点以前的所有失败均只释放候选资源。
 */
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import type { Engine } from './engine';
import type { Relay } from './relay';
import { idleProfile } from './readiness';
import { discoverDesktop, type DesktopInstall } from './windows';

function same(a: DesktopInstall, b: DesktopInstall) {
  return (
    a.version === b.version &&
    a.codex.toLowerCase() === b.codex.toLowerCase() &&
    a.app.toLowerCase() === b.app.toLowerCase()
  );
}

export async function completePackage(install: DesktopInstall) {
  const helper = join(dirname(install.codex), 'codex-code-mode-host.exe');
  const files = await Promise.all(
    [install.codex, helper, install.app].map((p) => stat(p).catch(() => undefined)),
  );
  return files.every((f) => f?.isFile() && f.size > 0);
}

/** 仅供本机隔离验证替代注册变更与时间，不从参数、环境或网络接收引擎路径。 */
export interface StoreChecks {
  discover?: typeof discoverDesktop;
  intervalMs?: number;
}

export class Rollover {
  private timer?: NodeJS.Timeout;
  private attempt?: Promise<void>;
  private committing?: Promise<void>;
  private stopped = false;
  private nextDiscovery = Date.now() + 15 * 60_000;
  private retry = 0;
  private failures = 0;
  private epoch = 0;
  private connecting = 0;
  readonly links = new Set<Relay>();

  constructor(
    public current: Engine,
    private readonly launch: (install: DesktopInstall) => Promise<Engine>,
    private readonly report: (event: string) => void,
    private readonly died: () => void,
    private readonly checks: StoreChecks = {},
  ) {
    this.observe(current);
    this.schedule();
  }

  private observe(engine: Engine) {
    void engine.exited.then(() => {
      if (engine === this.current) this.died();
    });
  }

  private schedule() {
    if (this.stopped) return;
    // 常态只低频检查文件。桌面握手、旧路径消失或低频兜底才重新查 Windows 注册。
    this.timer = setTimeout(
      () => void this.refresh(false),
      this.checks.intervalMs ?? (this.retry || 30_000),
    );
    this.timer.unref();
  }

  changed = () => {
    this.epoch++;
  };
  /** 覆盖 TCP 身份核验及 Upgrade，身份决策不允许跨代引擎复用。 */
  claim() {
    this.connecting++;
    this.changed();
    return () => {
      this.connecting--;
    };
  }

  get switching() {
    return this.committing;
  }

  refresh(handshake: boolean) {
    if (this.attempt || this.stopped) return this.attempt;
    clearTimeout(this.timer);
    this.attempt = this.check(handshake)
      .catch(() => {
        if (!this.stopped) this.report('desktopServerUnavailable');
        this.retry = Math.min(60_000, 5000 * 2 ** Math.min(this.failures++, 4));
      })
      .finally(() => {
        this.attempt = undefined;
        this.schedule();
      });
    return this.attempt;
  }

  private quiet() {
    return (
      !this.stopped &&
      !this.connecting &&
      this.current.live() &&
      [...this.links].every((link) => link.idle)
    );
  }

  private async check(handshake: boolean) {
    const old = this.current;
    // 已知有换版时，原生交互尚未结束就不启动 PowerShell 或第二个服务。
    if (!handshake && this.retry && !this.quiet()) return;
    if (
      !handshake &&
      !this.retry &&
      Date.now() < this.nextDiscovery &&
      (await completePackage(old.install))
    )
      return;
    const discover = this.checks.discover ?? discoverDesktop;
    const target = await discover();
    if (this.stopped) return;
    if (!(await completePackage(target))) throw new Error('Incomplete Store package.');
    if (same(old.install, target)) {
      this.failures = this.retry = 0;
      this.nextDiscovery = Date.now() + 15 * 60_000;
      return;
    }
    // 忙时不反复启动候选。即使桌面已退出也可能还有 Connector 请求或无客户端的原生工作。
    this.retry = 5000;
    if (!this.quiet()) return;
    const home = await idleProfile(old);
    if (!home || !this.quiet()) return;
    const candidate = await this.launch(target);
    const prepared = new Map<Relay, WebSocket>();
    try {
      if ((await idleProfile(candidate)) !== home)
        throw new Error('Cannot verify replacement profile.');
      if (!this.quiet()) return;
      for (const link of this.links) {
        if (link.desktop) prepared.set(link, await link.prepare(candidate, home));
      }
      if (!same(target, await discover()) || !(await completePackage(target))) return;
      if (!this.quiet() || [...this.links].some((link) => link.desktop && !prepared.has(link)))
        return;
      // 最终探测期间收到任何业务帧或新握手，均让原代继续。复核与切换之间没有 await。
      const epoch = this.epoch;
      if (
        (await idleProfile(old)) !== home ||
        epoch !== this.epoch ||
        !this.quiet() ||
        !candidate.live() ||
        [...prepared].some(
          ([link, ws]) => !this.links.has(link) || ws.readyState !== WebSocket.OPEN,
        )
      )
        return;
      this.current = candidate;
      this.observe(candidate);
      for (const link of this.links) link.freeze();
      this.committing = this.transfer(old, prepared);
      await this.committing;
      this.failures = this.retry = 0;
      this.nextDiscovery = Date.now() + 15 * 60_000;
    } finally {
      this.committing = undefined;
      if (this.current !== candidate) {
        for (const ws of prepared.values()) ws.terminate();
        await candidate.close();
      }
    }
  }

  private async transfer(old: Engine, prepared: Map<Relay, WebSocket>) {
    // Codex 对每个线程只允许一个写入者。旧进程退出后才可恢复，期间新连接等待同一屏障。
    await old.close();
    const results = await Promise.allSettled([...prepared].map(([link, ws]) => link.resume(ws)));
    if (!this.stopped)
      this.report(
        results.some((r) => r.status === 'rejected')
          ? 'desktopServerUnavailable'
          : prepared.size
            ? 'desktopConnected'
            : 'waitingForDesktop',
      );
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  async close() {
    this.stop();
    await this.attempt;
    await this.current.close();
  }
}
