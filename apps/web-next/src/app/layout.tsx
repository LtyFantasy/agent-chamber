import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { requestUi } from '../i18n/server';
import { LanguageProvider } from '../i18n/client';
import Providers from './providers';
import { THEME_BOOTSTRAP_SCRIPT } from '../theme/themes';
import './globals.css';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await requestUi();
  return {
    title: t('app.appTitle'),
    icons: { icon: '/favicon.svg' },
    description: t('app.appDescription'),
  };
}

/** Only the two critical latin fonts are preloaded; all other subsets load on demand. */
export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  const { locale, messages } = await requestUi();
  return (
    <html lang={locale} data-theme="animus" data-mode="light" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} /><link rel="preload" href="/fonts/jost-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /><link rel="preload" href="/fonts/jetbrainsmono-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /></head>
      <body>
        <LanguageProvider locale={locale} messages={messages}>
          <Providers>{children}</Providers>
        </LanguageProvider>
      </body>
    </html>
  );
}
