import { LoginTimeline, type LoginDurations, type LoginPhase } from '../src/scenes/login/login-timeline';

const durations: LoginDurations = { intro: 1500, error: 280, success: 1200, boot: 1000, exit: 300, reducedSuccess: 500 };

function harness(reducedMotion = false) {
  let now = 0;
  let hidden = false;
  let frameId = 0;
  let timerId = 0;
  const frames = new Map<number, (time: number) => void>();
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const onComplete = jest.fn();
  const timeline = new LoginTimeline({
    durations, reducedMotion, onComplete, now: () => now, isHidden: () => hidden,
    requestFrame: (callback) => { frames.set(++frameId, callback); return frameId; },
    cancelFrame: (id) => { frames.delete(id); },
    setTimer: (callback) => { const id = ++timerId as unknown as ReturnType<typeof setTimeout>; timers.set(id, callback); return id; },
    clearTimer: (id) => { timers.delete(id); },
  });
  const phases: LoginPhase[] = [];
  timeline.subscribe((frame) => { if (phases.at(-1) !== frame.phase) phases.push(frame.phase); });
  const advance = (delta: number) => {
    now += delta;
    const frame = [...frames.values()][0];
    if (frame) { frames.clear(); frame(now); }
    else { const timer = [...timers.values()][0]; if (timer) { timers.clear(); timer(); } }
  };
  const visibility = (value: boolean) => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); };
  return { timeline, phases, advance, visibility, onComplete, frames, timers, now: () => now };
}

it('allows a real submit during the visual intro and rejects only duplicate submits', () => {
  const { timeline, phases, advance } = harness();
  timeline.start();
  expect(timeline.submit()).toBe(true);
  expect(timeline.submit()).toBe(false);
  expect(timeline.fail()).toBe(true);
  advance(280);
  expect(phases).toEqual(['intro', 'submitting', 'error', 'idle']);
  timeline.dispose();
});

it('drives success → boot → exit and converges skip on one completion', () => {
  const { timeline, phases, advance, onComplete } = harness();
  timeline.start();
  timeline.skip();
  timeline.submit();
  expect(timeline.succeed()).toBe(true);
  advance(1200);
  expect(timeline.snapshot().phase).toBe('boot');
  advance(1000);
  expect(timeline.snapshot().phase).toBe('exit');
  advance(300);
  expect(phases).toEqual(['intro', 'idle', 'submitting', 'success', 'boot', 'exit']);
  expect(onComplete).toHaveBeenCalledTimes(1);
  timeline.skip();
  expect(onComplete).toHaveBeenCalledTimes(1);
});

it('freezes hidden boot progress and resumes from the same elapsed point', () => {
  const { timeline, advance, visibility, now, frames } = harness();
  timeline.start(); timeline.skip(); timeline.submit(); timeline.succeed(); advance(1200);
  expect(timeline.snapshot().phase).toBe('boot');
  advance(400);
  expect(timeline.snapshot().elapsed).toBe(400);
  visibility(true);
  const frozen = now();
  advance(5000);
  expect(timeline.snapshot().elapsed).toBe(400);
  expect(frames.size).toBe(0);
  visibility(false);
  advance(0);
  expect(timeline.snapshot().elapsed).toBe(400);
  expect(now()).toBe(frozen + 5000);
  advance(600);
  expect(timeline.snapshot().phase).toBe('exit');
  timeline.dispose();
});

it('reduced motion starts idle with zero RAF and uses one short success timer', () => {
  const { timeline, phases, advance, onComplete, frames, timers } = harness(true);
  timeline.start();
  expect(timeline.snapshot().phase).toBe('idle');
  expect(frames.size).toBe(0);
  timeline.submit(); timeline.succeed();
  expect(timers.size).toBe(1);
  advance(500);
  expect(phases).toEqual(['intro', 'idle', 'submitting', 'success']);
  expect(onComplete).toHaveBeenCalledTimes(1);
});

it('context-loss fallback and a simultaneous skip cannot navigate twice', () => {
  const { timeline, onComplete } = harness();
  timeline.start(); timeline.skip(); timeline.submit(); timeline.succeed();
  timeline.setReducedMotion(true);
  timeline.skip();
  expect(onComplete).toHaveBeenCalledTimes(1);
  timeline.skip();
  expect(onComplete).toHaveBeenCalledTimes(1);
});

it('dispose cancels scheduling and removes the document listener', () => {
  const remove = jest.spyOn(document, 'removeEventListener');
  const { timeline, frames } = harness();
  timeline.start();
  timeline.dispose();
  timeline.dispose();
  expect(frames.size).toBe(0);
  expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  remove.mockRestore();
});
