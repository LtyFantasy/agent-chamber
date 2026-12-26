import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Providers from './providers';
import { THEME_BOOTSTRAP_SCRIPT } from '../theme/themes';
import './globals.css';

/** Branding distinguishes the real authentication entry from still-pending business scenes. */
export const metadata: Metadata = {
  title: 'Agent Chamber · 协作现场',
  icons: { icon: '/favicon.svg' },
  description: '接入 Agent Chamber 协作现场；真实认证与 Overview 数据总览已接入真实数据，其余业务页面仍在迁移。',
};

/** Only the two critical latin fonts are preloaded; all other subsets load on demand. */
export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN" data-theme="animus" data-mode="light" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} /><link rel="preload" href="/fonts/jost-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /><link rel="preload" href="/fonts/jetbrainsmono-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /></head>
      <body><Providers>{children}</Providers></body>
    </html>
  );
}
