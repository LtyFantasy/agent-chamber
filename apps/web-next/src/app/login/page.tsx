import type { Metadata } from 'next';
import LoginPage from '../../scenes/LoginPage';

export const metadata: Metadata = {
  title: '登录 · Agent Chamber',
  description: '通过真实账号接入你的 Agent Chamber 协作现场。',
};

/** Next 16 supplies searchParams asynchronously; the scene applies the shared same-origin guard. */
export default async function LoginRoute({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  return <LoginPage next={Array.isArray(next) ? next[0] : next ?? null} />;
}
