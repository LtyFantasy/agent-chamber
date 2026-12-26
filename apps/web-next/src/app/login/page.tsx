import { requestUi } from '../../i18n/server';
import type { Metadata } from 'next';
import LoginPage from '../../scenes/LoginPage';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await requestUi();
  return { title: t('app.signInTitle'), description: t('app.signInDescription') };
}

/** Next 16 supplies searchParams asynchronously; the scene applies the shared same-origin guard. */
export default async function LoginRoute({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  return <LoginPage next={Array.isArray(next) ? next[0] : next ?? null} />;
}
