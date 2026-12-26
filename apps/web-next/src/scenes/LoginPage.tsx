/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Animus 登录分镜与真实认证的唯一编排入口。
 * [代码职责] 连接可访问磨砂玻璃表单、AuthProvider、单一视觉时间线、安全 next 与全屏空间背景。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Login：真实认证与空间接入。
 * [关键不变量] API 未成功不得进入 success；表单从首帧可用；成功演出最多导航一次；演出不冒充业务数据加载。
 * [关联代码] login/login-timeline.ts — 分镜时钟；login/LoginSpaceScene.tsx — 全屏空间；components/auth/AuthProvider.tsx — 会话代次。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';
import { useUiText } from '../i18n/client';
import { remoteLinkFragment } from '../lib/remote-link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { resolveSafeNext } from '@agent-chamber/shared';
import LanguageSelect from '../components/LanguageSelect';
import { useAuth } from '../components/auth/AuthProvider';
import { authErrorMessage } from '../lib/auth-api';
import { resolveDuration } from '../theme/resolve';
import { TOKENS } from '../theme/tokens';
import { Button, Field, Icon, IconButton, Input, Loading, Logo, useReducedMotion } from '../ui';
import { cn } from '../utils/cn';
import { loginFlights } from '../ui/login-flight';
import { paintLoginSuccess } from './login/LoginSuccess';
import LoginSpaceScene from './login/LoginSpaceScene';
import { LoginTimeline, type LoginDurations, type LoginPhase } from './login/login-timeline';

/** Echo the sculpture's lit facets and shaded base. Leave room below the
 * baseline for Jost's g, since text clipping stops at the background edge. */
const BRAND_LETTERING = [
  'leading-tight bg-clip-text text-transparent forced-colors:bg-none forced-colors:text-ink',
  '[background-image:var(--login-facets,none),linear-gradient(173deg,var(--color-teal)_25%,var(--color-teal-d)_49%,color-mix(in_srgb,var(--color-ink)_86%,var(--color-teal))_76%)]',
  '[background-size:4em_100%,100%_100%]',
].join(' ');

/** All durations come from theme Tokens; the controller owns their one monotonic clock. */
function readDurations(): LoginDurations {
  return {
    intro: resolveDuration(TOKENS.loginIntro),
    error: resolveDuration(TOKENS.loginError),
    success: resolveDuration(TOKENS.loginSuccess),
    boot: resolveDuration(TOKENS.loginBoot),
    exit: resolveDuration(TOKENS.loginExit),
    reducedSuccess: resolveDuration(TOKENS.loginReduced),
  };
}

/** Measure the actual field centres on focus and reflow, never on every keystroke.
 * The paths follow the glass perimeter and cannot affect form layout or hit testing. */
function LoginFeedback({ submitting }: { submitting: boolean }) {
  const layer = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = layer.current;
    const panel = svg?.parentElement;
    if (!svg || !panel) return;
    const align = () => {
      const target = submitting
        ? panel.querySelector('.login-submit')
        : panel.querySelector('.login-entry:focus-within, .login-submit:focus-visible');
      if (!target) return;
      const frame = svg.getBoundingClientRect();
      const row = target.getBoundingClientRect();
      const y = row.top - frame.top + row.height / 2;
      svg.style.setProperty('--login-focus-y', `${y}px`);
      if (submitting) {
        svg.querySelectorAll('path').forEach((path, side) => {
          path.setAttribute('d', `M${side ? frame.width : 0} ${y}V0H${frame.width / 2}`);
        });
      }
    };
    align();
    panel.addEventListener('focusin', align);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(align);
    observer?.observe(panel);
    return () => {
      observer?.disconnect();
      panel.removeEventListener('focusin', align);
    };
  }, [submitting]);
  return (
    <svg
      ref={layer}
      className="login-feedback pointer-events-none absolute inset-0 h-full w-full overflow-visible text-teal"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
    >
      <g strokeWidth="2">
        <line y1="-11" y2="11" />
        <line x1="-6" x2="3" />
        <line x1="100%" x2="100%" y1="-11" y2="11" />
        <line x1="100%" x2="100%" y1="-1" y2="1" strokeWidth="9" transform="translate(1.5 0)" />
      </g>
      {submitting && (
        <>
          <path pathLength="1" />
          <path pathLength="1" />
        </>
      )}
    </svg>
  );
}

/** Real authentication and accessible DOM own meaning; the spatial scene is a disposable enhancement. */
export default function LoginPage({ next }: { next: string | null }) {
  const tr = useUiText();
  const router = useRouter();
  const auth = useAuth();
  const reducedMotion = useReducedMotion();
  const pageRef = useRef<HTMLElement>(null);
  const timelineRef = useRef<LoginTimeline | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const attempted = useRef(false);
  const finished = useRef(false);
  const mounted = useRef(false);
  const [phase, setPhase] = useState<LoginPhase>('intro');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  // Keep the failure, not its translation. Changing the display language must not resubmit.
  const [error, setError] = useState<{ cause: unknown } | 'changed' | null>(null);
  const [persistenceWarning, setPersistenceWarning] = useState<string | null>(null);
  const target = resolveSafeNext(next);
  const navigation = useRef({ router, target });
  navigation.current = { router, target };

  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    const { router, target } = navigation.current;
    router.replace(target + remoteLinkFragment(target, window.location.hash));
  }, []);

  useEffect(() => {
    mounted.current = true;
    const controller = new LoginTimeline({
      durations: readDurations(),
      reducedMotion,
      onComplete: finish,
    });
    timelineRef.current = controller;
    const unsubscribe = controller.subscribe((frame) =>
      setPhase((current) => (current === frame.phase ? current : frame.phase)),
    );
    controller.start();
    return () => {
      mounted.current = false;
      requestRef.current?.abort();
      requestRef.current = null;
      unsubscribe();
      controller.dispose();
      timelineRef.current = null;
    };
    // The timeline is created once; media changes flow through setReducedMotion below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finish]);

  useEffect(() => {
    timelineRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    // A previously authenticated visitor leaves immediately; a new login keeps its success sequence.
    if (auth.status === 'authenticated' && !attempted.current) finish();
  }, [auth.status, finish]);

  useEffect(() => {
    if (phase === 'error' && error) errorRef.current?.focus();
  }, [error, phase]);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const controller = timelineRef.current;
    if (!controller || !event.currentTarget.reportValidity() || !controller.submit()) return;
    attempted.current = true;
    setError(null);
    setPersistenceWarning(null);
    const request = new AbortController();
    requestRef.current = request;
    try {
      const result = await auth.login({ email, password }, request.signal);
      if (!mounted.current) return;
      if (!result) {
        controller.fail();
        setError('changed');
        return;
      }
      if (!result.persisted) setPersistenceWarning(tr('login.loginNotSaved'));
      controller.succeed();
    } catch (cause) {
      if (!mounted.current) return;
      controller.fail();
      setError({ cause });
    } finally {
      if (requestRef.current === request) requestRef.current = null;
    }
  };

  const successVisible = phase === 'success' || phase === 'boot' || phase === 'exit';
  const animateSuccess = successVisible && !reducedMotion;
  // Retain the inert form for the initial fade only. Never focus, announce or
  // submit it during success, even if WebGL fails or the tab is suspended.
  const formVisible = !successVisible || (animateSuccess && phase === 'success');
  useLayoutEffect(() => {
    const page = pageRef.current;
    const timeline = timelineRef.current;
    if (!page || !timeline || !animateSuccess) return;
    const unsubscribe = timeline.subscribe((frame) => paintLoginSuccess(page, frame));
    return () => {
      unsubscribe();
      loginFlights.delete(page);
    };
  }, [animateSuccess]);
  const formInteractive = phase === 'intro' || phase === 'idle' || phase === 'error';

  if (auth.status === 'authenticated' && !attempted.current) {
    return (
      <main className="min-h-dvh grid place-items-center bg-bg">
        <Loading label={tr('login.sessionReady')} />
      </main>
    );
  }

  return (
    <main
      ref={pageRef}
      className="group/login relative min-h-dvh overflow-x-hidden bg-bg"
      data-login-phase={phase}
      data-login-success={successVisible ? (animateSuccess ? 'motion' : 'static') : undefined}
    >
      <LoginSpaceScene celebrate={animateSuccess} />
      {formInteractive && (
        <div className="absolute top-3 right-4 z-20 sm:top-5 sm:right-6">
          <LanguageSelect />
        </div>
      )}

      {successVisible && (
        <>
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className={
              animateSuccess
                ? 'sr-only'
                : 'fixed inset-0 z-10 grid place-content-center justify-items-center gap-4 bg-bg/90 text-ink'
            }
          >
            {!animateSuccess && <Logo size={80} />}
            {tr('login.loginSuccess')}
          </div>
          {persistenceWarning && (
            <p
              role="alert"
              className="fixed inset-x-4 bottom-6 z-20 mx-auto max-w-lg bg-paper-raised p-3 text-center text-body-small text-ink"
            >
              {persistenceWarning}
            </p>
          )}
        </>
      )}

      {successVisible && (
        <div className="fixed right-5 top-5 z-20 sm:right-8">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => timelineRef.current?.skip()}
            aria-label={tr('login.skipSuccess')}
          >
            {tr('login.skip')}
          </Button>
        </div>
      )}

      {/* Keep the mark outside the form's entrance transform. Its position must remain
          stable when validation, status or success content changes the panel height. */}
      <div
        inert={successVisible}
        aria-hidden={successVisible || undefined}
        className="login-content relative z-10 mx-auto w-full max-w-lg px-5 pb-5 pt-[max(2.5rem,calc(50svh-19rem))] min-[400px]:pt-[max(1rem,calc(50svh-19rem))] sm:px-8 sm:pb-10"
      >
        <header className="mb-8 flex flex-col items-center gap-2 text-center text-ink [@media(max-height:620px)]:mb-4">
          <h1
            aria-label="Agent Chamber"
            className="grid w-full place-items-center font-display font-medium tracking-tight"
          >
            {/* Both layers occupy one cell. Keep the full name for reduced motion,
                loading and WebGL loss without moving the form underneath. */}
            <span
              aria-hidden="true"
              className="col-start-1 row-start-1 flex flex-col items-center gap-2 text-heading group-has-[[data-layout=satellites][data-renderer=ready]]/login:invisible"
            >
              <span
                data-login-mark=""
                aria-hidden="true"
                className="inline-flex size-16 sm:size-20 [@media(max-height:620px)]:size-14 [&_span]:size-full [&_svg]:size-full"
              >
                <Logo size={80} />
              </span>
              <span className={BRAND_LETTERING}>Agent Chamber</span>
            </span>
            {/* Empty inline boxes reserve the cap height and silhouette width of
                the 3D initial. The browser centers each word with its real font. */}
            <span
              aria-hidden="true"
              className="invisible relative isolate col-start-1 row-start-1 grid place-items-center self-end text-[length:clamp(var(--text-heading),13.5vw,calc(var(--text-display)*1.3))] leading-tight group-has-[[data-layout=satellites][data-renderer=ready]]/login:visible"
            >
              <span
                data-login-halo=""
                className="pointer-events-none absolute -z-10 h-[2.5em] w-[6em] -translate-x-[0.55em] bg-[radial-gradient(ellipse_closest-side,var(--color-teal-shimmer),transparent)] opacity-35"
              />
              <span
                data-login-word="agent"
                className="col-start-1 row-start-1 w-max whitespace-nowrap"
              >
                <span
                  data-login-initial=""
                  className="mr-[0.025em] inline-block h-[1cap] w-[1.12cap]"
                />
                <span
                  data-login-suffix=""
                  className={cn('inline-block opacity-0', BRAND_LETTERING)}
                >
                  gent
                </span>
              </span>
              <span
                data-login-word="chamber"
                className="col-start-1 row-start-1 w-max whitespace-nowrap"
              >
                <span
                  data-login-initial=""
                  className="mr-[0.04em] inline-block h-[1cap] w-[0.958cap]"
                />
                <span
                  data-login-suffix=""
                  className={cn('inline-block opacity-0', BRAND_LETTERING)}
                >
                  hamber
                </span>
              </span>
            </span>
          </h1>
          <p className="flex w-full max-w-60 items-center justify-center gap-3 text-body-small font-normal tracking-code text-ink2 min-[400px]:max-w-72 min-[400px]:gap-4 min-[400px]:text-step-15">
            <span
              aria-hidden="true"
              className="h-px flex-1 bg-linear-to-r from-transparent to-teal/70"
            />
            <span className="pl-[0.15em]">{tr('login.tagline')}</span>
            <span
              aria-hidden="true"
              className="h-px flex-1 bg-linear-to-l from-transparent to-teal/70"
            />
          </p>
        </header>

        {formVisible && (
          <div
            className={cn(
              'relative mx-auto max-w-md py-2',
              successVisible ? 'login-panel-depart' : 'login-panel-enter',
            )}
          >
            <span className="absolute left-0 top-0 h-px w-12 bg-teal/60" aria-hidden="true" />
            <span className="absolute right-0 bottom-0 h-px w-12 bg-teal/60" aria-hidden="true" />
            <section
              className={cn(
                'login-glass brackets relative border p-6 before:opacity-60 sm:p-8',
                'border-line shadow-[inset_0_1px_0_var(--color-strong),0_10px_24px_-20px_var(--color-lift-shadow)]',
                phase === 'error' && 'login-panel-error border-rose',
              )}
              aria-label={tr('login.signInHeading')}
            >
              {!successVisible && <LoginFeedback submitting={phase === 'submitting'} />}
              <div className="login-form-transition">
                <form
                  className="[&_input]:scroll-my-4 [&_button]:scroll-my-4 [&_label]:text-body-small [&_label]:font-sans [&_label]:tracking-normal [&_label]:text-ink2"
                  onSubmit={onSubmit}
                  inert={!formInteractive}
                  onInput={(event) => {
                    // One sweep per burst. Never restart an in-flight animation or inspect the value.
                    if (!reducedMotion && event.target instanceof HTMLInputElement) {
                      event.target.closest('.login-entry')?.setAttribute('data-writing', '');
                    }
                  }}
                  onAnimationEnd={(event) => {
                    if (event.animationName === 'loginWriting' && event.target instanceof Element)
                      event.target.removeAttribute('data-writing');
                  }}
                  onBlur={(event) =>
                    event.target.closest('.login-entry')?.removeAttribute('data-writing')
                  }
                >
                  <fieldset disabled={!formInteractive} className="contents">
                    <div className="space-y-5">
                      <Field label={tr('common.email')}>
                        <Input
                          name="email"
                          type="email"
                          inputMode="email"
                          autoComplete="username"
                          required
                          value={email}
                          onChange={(event) => setEmail(event.target.value)}
                          icon="human"
                          placeholder="name@example.com"
                          className="text-step-15"
                          wrapperClassName="login-entry min-h-11"
                          error={Boolean(error)}
                        />
                      </Field>
                      <Field label={tr('login.password')}>
                        <Input
                          name="password"
                          type={showPassword ? 'text' : 'password'}
                          autoComplete="current-password"
                          required
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                          icon="lock"
                          placeholder={tr('login.enterPassword')}
                          className="text-step-15"
                          wrapperClassName="login-entry min-h-11"
                          error={Boolean(error)}
                          trailing={
                            <IconButton
                              className="border-transparent hover:border-transparent"
                              name={showPassword ? 'eye-off' : 'eye'}
                              aria-label={
                                showPassword ? tr('login.hidePassword') : tr('login.showPassword')
                              }
                              aria-pressed={showPassword}
                              onClick={() => setShowPassword((visible) => !visible)}
                            />
                          }
                        />
                      </Field>
                    </div>
                    <Button
                      type="submit"
                      variant="primary"
                      size="lg"
                      icon="arrow"
                      className="login-submit mt-6 w-full active:scale-[.985] [&>span]:min-h-[46px] [&>span]:py-0 [&>span]:text-step-15"
                      loading={phase === 'submitting' || successVisible}
                      loadingLabel={tr('login.signingIn')}
                    >
                      {tr('login.signIn')}
                    </Button>
                  </fieldset>
                </form>
                {phase === 'submitting' && (
                  <p role="status" className="sr-only">
                    {tr('login.checkingCredentials')}
                  </p>
                )}
                {error && (
                  <div
                    ref={errorRef}
                    role="alert"
                    tabIndex={-1}
                    aria-atomic="true"
                    className="mt-5 border-l-2 border-rose bg-rose/5 px-4 py-3"
                  >
                    <div className="flex items-center gap-2 text-body-small text-rose">
                      <Icon name="alert" size={14} />
                      {tr('login.signInFailed')}
                    </div>
                    <p className="text-body-small text-ink2 mt-2">
                      {error === 'changed'
                        ? tr('login.loginChanged')
                        : authErrorMessage(error.cause)}
                    </p>
                  </div>
                )}
                <p className="mt-5 text-center text-body-small text-ink2">
                  {tr('login.requestAccount')}
                </p>
              </div>
            </section>
          </div>
        )}
      </div>
    </main>
  );
}
