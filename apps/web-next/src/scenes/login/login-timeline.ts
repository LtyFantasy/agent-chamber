/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Login 分镜的单一 monotonic 时间线。
 * [代码职责] 推进合法视觉状态、冻结隐藏页并汇聚幂等完成。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Login：真实认证与空间接入。
 * [关键不变量] 认证成功才可 succeed；表单首帧即可 submit；不可另起独立计时器；完成最多导航一次；CSS 时间由 resolveDuration 转毫秒。
 * [关联代码] src/scenes/LoginPage.tsx — 真实认证编排；tests/login-timeline.test.ts — 时序反例。
 * [持久踩坑] CSS-TIME-NORMALIZATION：computed style 输出秒/前导点小数，禁止 parseFloat 直读。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
/** Visual phases are independent from authentication; only LoginPage may call succeed after a valid response. */
export type LoginPhase = 'intro' | 'idle' | 'submitting' | 'error' | 'success' | 'boot' | 'exit';

export interface LoginDurations {
  intro: number;
  error: number;
  success: number;
  boot: number;
  exit: number;
  reducedSuccess: number;
}

export interface LoginFrame {
  phase: LoginPhase;
  elapsed: number;
  duration: number;
  progress: number;
  revision: number;
}

interface TimelineOptions {
  durations: LoginDurations;
  reducedMotion: boolean;
  onComplete: () => void;
  now?: () => number;
  isHidden?: () => boolean;
  requestFrame?: (callback: (time: number) => void) => number;
  cancelFrame?: (handle: number) => void;
  setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Single monotonic visual clock. Hidden time is never added, reduced motion uses one timer,
 * and every completion path converges on the same idempotent complete() method.
 */
export class LoginTimeline {
  private readonly durations: LoginDurations;
  private readonly onComplete: () => void;
  private readonly now: () => number;
  private readonly isHidden: () => boolean;
  private readonly requestFrame: (callback: (time: number) => void) => number;
  private readonly cancelFrame: (handle: number) => void;
  private readonly setTimer: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly listeners = new Set<(frame: LoginFrame) => void>();
  private reducedMotion: boolean;
  private phase: LoginPhase = 'intro';
  private elapsed = 0;
  private revision = 0;
  private started = false;
  private disposed = false;
  private completed = false;
  private lastTime: number | null = null;
  private frameHandle: number | null = null;
  private timerHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(options: TimelineOptions) {
    this.durations = options.durations;
    this.reducedMotion = options.reducedMotion;
    this.onComplete = options.onComplete;
    this.now = options.now ?? (() => performance.now());
    this.isHidden = options.isHidden ?? (() => document.hidden);
    this.requestFrame = options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
    this.cancelFrame = options.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
    this.setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  /** Start listeners and the clock only after subscribers have been registered. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.lastTime = this.now();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    if (this.reducedMotion && this.phase === 'intro') this.transition('idle');
    this.emit();
    this.schedule();
  }

  /** Current immutable projection for scene components and React initialization. */
  snapshot(): LoginFrame {
    return { phase: this.phase, elapsed: this.elapsed, duration: this.duration(), progress: this.progress(), revision: this.revision };
  }

  /** Subscribe to every visual frame; UI subscribers can collapse same-phase updates. */
  subscribe(listener: (frame: LoginFrame) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  /** Begin one real request, including during the non-blocking visual intro. */
  submit(): boolean {
    if (this.phase !== 'intro' && this.phase !== 'idle' && this.phase !== 'error') return false;
    this.transition('submitting');
    return true;
  }

  /** Only a current, validated AuthResponse may drive this transition. */
  succeed(): boolean {
    if (this.phase !== 'submitting') return false;
    this.transition('success');
    this.schedule();
    return true;
  }

  /** A real API/validation failure enters the finite warning phase. */
  fail(): boolean {
    if (this.phase !== 'submitting') return false;
    this.transition('error');
    this.schedule();
    return true;
  }

  /** A cancelled/stale request restores a usable form without fabricating an error. */
  cancelSubmit(): void {
    if (this.phase === 'submitting') this.transition('idle');
  }

  /** Skip only the active visual sequence; it never revokes a successful session. */
  skip(): void {
    if (this.phase === 'intro') this.transition('idle');
    else if (this.phase === 'success' || this.phase === 'boot' || this.phase === 'exit') this.complete();
  }

  /** Changing the OS preference can synchronously simplify an in-flight sequence. */
  setReducedMotion(reduced: boolean): void {
    if (this.reducedMotion === reduced || this.disposed) return;
    this.reducedMotion = reduced;
    this.cancelScheduled();
    this.lastTime = this.now();
    if (reduced && (this.phase === 'intro' || this.phase === 'error')) this.transition('idle');
    if (reduced && (this.phase === 'success' || this.phase === 'boot' || this.phase === 'exit')) this.transition('success');
    this.schedule();
  }

  /** Stop all scheduling/listeners without navigating during unmount. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelScheduled();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    this.listeners.clear();
  }

  private duration(): number {
    if (this.phase === 'intro') return this.durations.intro;
    if (this.phase === 'error') return this.durations.error;
    if (this.phase === 'success') return this.reducedMotion ? this.durations.reducedSuccess : this.durations.success;
    if (this.phase === 'boot') return this.durations.boot;
    if (this.phase === 'exit') return this.durations.exit;
    return 0;
  }

  private progress(): number {
    const duration = this.duration();
    return duration <= 0 ? 1 : Math.max(0, Math.min(1, this.elapsed / duration));
  }

  private transition(next: LoginPhase): void {
    this.cancelScheduled();
    this.phase = next;
    this.elapsed = 0;
    this.revision += 1;
    this.lastTime = this.now();
    this.emit();
  }

  private emit(): void {
    if (this.disposed) return;
    const frame = this.snapshot();
    this.listeners.forEach((listener) => listener(frame));
  }

  private onVisibility = (): void => {
    this.cancelScheduled();
    // Resume from a fresh monotonic timestamp; hidden wall time never reaches phase elapsed.
    this.lastTime = this.now();
    if (!this.isHidden()) this.schedule();
  };

  private schedule(): void {
    if (!this.started || this.disposed || this.completed || this.isHidden()) return;
    if (this.phase === 'idle' || this.phase === 'submitting') return;
    if (this.reducedMotion) {
      if (this.phase !== 'success') return;
      this.timerHandle = this.setTimer(() => this.tick(this.now()), Math.max(0, this.duration() - this.elapsed));
      return;
    }
    this.frameHandle = this.requestFrame((time) => this.tick(time));
  }

  private tick(time: number): void {
    this.frameHandle = null;
    this.timerHandle = null;
    if (this.disposed || this.completed || this.isHidden()) return;
    const currentTime = Math.max(this.lastTime ?? time, time);
    this.elapsed += Math.max(0, currentTime - (this.lastTime ?? currentTime));
    this.lastTime = currentTime;
    // Consume bounded transitions in one tick; no independent timeout can overtake this clock.
    while (this.elapsed >= this.duration() && this.duration() > 0 && !this.completed) {
      const remainder = this.elapsed - this.duration();
      if (this.phase === 'intro') this.transition('idle');
      else if (this.phase === 'error') this.transition('idle');
      else if (this.phase === 'success') {
        if (this.reducedMotion) { this.complete(); break; }
        this.transition('boot');
      } else if (this.phase === 'boot') this.transition('exit');
      else if (this.phase === 'exit') { this.complete(); break; }
      else break;
      this.elapsed = remainder;
      this.lastTime = currentTime;
    }
    this.emit();
    this.schedule();
  }

  private cancelScheduled(): void {
    if (this.frameHandle !== null) this.cancelFrame(this.frameHandle);
    if (this.timerHandle !== null) this.clearTimer(this.timerHandle);
    this.frameHandle = null;
    this.timerHandle = null;
  }

  private complete(): void {
    if (this.completed || this.disposed) return;
    this.completed = true;
    this.cancelScheduled();
    this.onComplete();
  }
}
