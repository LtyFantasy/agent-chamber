/** AGENT-CODE-HOOK | docs/frontend/i18n.md · Web Next
 * Request scope is shared by metadata and the layout. Send only the selected catalog to the client.
 */
import { cache } from 'react';
import { cookies, headers } from 'next/headers';
import { createUi, type Messages } from './format';
import { LOCALE_COOKIE, selectLocale, type Locale } from './locale';

const catalogs: Record<Locale, () => Promise<{ default: Messages }>> = {
  en: () => import('./messages/en.json'),
  'zh-CN': () => import('./messages/zh-CN.json'),
  ja: () => import('./messages/ja.json'),
  ko: () => import('./messages/ko.json'),
};

export const requestUi = cache(async () => {
  const [cookieJar, requestHeaders] = await Promise.all([cookies(), headers()]);
  const locale = selectLocale(cookieJar.get(LOCALE_COOKIE)?.value, requestHeaders.get('accept-language'));
  const { default: messages } = await catalogs[locale]();
  return { ...createUi(locale, messages), messages };
});
