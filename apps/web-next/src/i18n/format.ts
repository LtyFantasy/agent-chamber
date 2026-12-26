/** AGENT-CODE-HOOK | docs/frontend/i18n.md · Web Next
 * Only application labels take this path. Native tool output, document text and names are data.
 */
import { createTranslator } from 'next-intl';
import type english from './messages/en.json';
import type { Locale } from './locale';

export type Messages = typeof english;
export type MessageKey = {
  [Group in keyof Messages]: `${Group}.${keyof Messages[Group] & string}`
}[keyof Messages];

type Values = Record<string, string | number | boolean | null | undefined>;

/** Keep numbers intact for ICU plurals. Hidden JSX fragments must stay empty. */
export function createUi(locale: Locale, messages: Messages) {
  const translate = createTranslator({ locale, messages });
  const t = (key: MessageKey, values?: Values) => {
    if (!values) return translate(key);
    const params = Object.fromEntries(Object.entries(values).map(([name, value]) =>
      [name, typeof value === 'string' || typeof value === 'number' ? value : ''],
    ));
    return translate(key, params);
  };
  return { locale, t };
}

export type Ui = ReturnType<typeof createUi>;

/** Imperative browser-only callers (API errors, clipboard actions and formatters).
 * SSR never writes here. Server metadata and initial render use a request-local Ui.
 */
let browser: Ui | undefined;
export function bindBrowserUi(ui: Ui) {
  browser = ui;
}

function browserUi() {
  if (!browser) throw new Error('UI language is not initialized');
  return browser;
}

export function uiText(key: MessageKey, values?: Values) {
  return browserUi().t(key, values);
}

export function uiLocale() {
  return browserUi().locale;
}

/** Memoize one formatter per call site and replace it when the browser changes languages. */
export function localFormatter<T>(make: (locale: Locale) => T) {
  let cached: { locale: Locale; instance: T } | undefined;
  return () => {
    const locale = uiLocale();
    if (cached?.locale !== locale) cached = { locale, instance: make(locale) };
    return cached.instance;
  };
}
