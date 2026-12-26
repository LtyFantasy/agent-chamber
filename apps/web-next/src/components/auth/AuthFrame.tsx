'use client';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { buildLoginRedirect, LOGIN_PATH } from '@agent-chamber/shared';
import Shell from '../Shell';
import { Button, ErrorState, Loading, Logo } from '../../ui';
import { useAuth } from './AuthProvider';
import { remoteLinkFragment } from '../../lib/remote-link';

/** Minimal non-workbench frame used only while authentication is unresolved. */
function AuthLoading({ label }: { label: string }) {
  return (
    <main className="relative min-h-dvh grid place-items-center overflow-hidden bg-bg">
      <div className="pointer-events-none absolute inset-0 grid-bg" aria-hidden="true" />
      <div className="relative brackets bg-paper/80 px-8 py-7 flex items-center gap-5">
        <Logo size={42} />
        <div>
          <div className="label text-step-10">SESSION / RESTORE</div>
          <Loading label={label} className="mt-3" />
        </div>
      </div>
    </main>
  );
}

/** Route guard and recovery gate; Login owns its own post-success timeline. */
export default function AuthFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  const auth = useAuth();
  const isLogin = pathname === LOGIN_PATH;

  useEffect(() => {
    if (isLogin || auth.status !== 'anonymous') return;
    if (auth.anonymousReason === 'logout' || auth.anonymousReason === 'external') {
      router.replace(LOGIN_PATH);
      return;
    }
    const { pathname: currentPath, search, hash } = window.location;
    // Do not encode the pairing locator in ?next, where a reverse proxy would log it.
    if (currentPath === '/remote' && hash.startsWith('#connect=')) {
      router.replace(
        buildLoginRedirect(currentPath, '', '') + remoteLinkFragment(currentPath, hash),
      );
      return;
    }
    router.replace(buildLoginRedirect(currentPath, search, hash));
  }, [auth.anonymousReason, auth.status, isLogin, pathname, router]);

  if (auth.status === 'restoring') return <AuthLoading label="正在验证本地会话" />;
  if (auth.status === 'recovery-error') {
    return (
      <main className="relative min-h-dvh grid place-items-center overflow-y-auto bg-bg px-4 py-10">
        <div className="pointer-events-none absolute inset-0 grid-bg" aria-hidden="true" />
        <section
          className="relative w-full max-w-lg panel p-6 sm:p-8"
          aria-labelledby="session-recovery-title"
        >
          <Logo size={42} />
          <h1 id="session-recovery-title" className="font-display text-heading font-light mt-5">
            会话暂未恢复
          </h1>
          <ErrorState
            className="mt-6"
            title="无法完成服务端验证"
            description={auth.recoveryError ?? '请检查网络后重试。'}
            onRetry={auth.retryRestore}
            retryLabel="重新验证会话"
          />
          <p className="text-body-small text-mute-strong mt-5">
            本地凭据已保留；只有服务端明确返回 401 时才会清除。若问题持续，请确认 API 服务已启动。
          </p>
          <Button
            variant="ghost"
            size="sm"
            className="mt-4"
            onClick={() => window.location.reload()}
          >
            重新载入页面
          </Button>
        </section>
      </main>
    );
  }
  if (isLogin) return children;
  if (auth.status === 'anonymous') return <AuthLoading label="正在前往登录" />;
  // 工作区的生命周期绑定已验证主体和权限，资料变化或同账号续期不销毁编辑器。
  return (
    <>
      <Shell key={`${auth.user?.id}:${auth.user?.role}`}>{children}</Shell>
      {auth.recoveryError && (
        <div
          role="alert"
          className="fixed inset-x-4 top-4 z-50 mx-auto flex max-w-lg flex-wrap items-center gap-3 border border-line bg-strong p-3 text-body-small text-ink"
        >
          <span className="min-w-0 flex-1">
            会话同步暂时失败，仍在使用上次验证的账号。请先保留草稿。
          </span>
          <Button size="sm" onClick={auth.retryRestore}>
            重新验证会话
          </Button>
        </div>
      )}
    </>
  );
}
