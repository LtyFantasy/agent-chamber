/** AGENT-CODE-HOOK | docs/frontend/i18n.md · Web Next
 * Share the locale allowlist between server negotiation and the browser control.
 * URLs and user-authored content never depend on the display language.
 */
export const LANGUAGES = {
  en: 'English',
  'zh-CN': '简体中文',
  ja: '日本語',
  ko: '한국어',
} as const;

export type Locale = keyof typeof LANGUAGES;
export const LOCALE_COOKIE = 'NEXT_LOCALE';
export const FALLBACK_LOCALE: Locale = 'en';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(LANGUAGES, value);
}

/** Cookie values are exact. Accept-Language also supplies regional tags and quality weights. */
export function selectLocale(preference?: string, acceptLanguage?: string | null): Locale {
  if (isLocale(preference)) return preference;
  const choices = (acceptLanguage ?? '').split(',').map((part) => {
    const [tag, quality] = part.trim().toLowerCase().split(/\s*;\s*/);
    const weight = quality === undefined ? 1 : Number(/^q=(\d+(?:\.\d+)?|\.\d+)$/.exec(quality)?.[1]);
    return { tag, weight };
  }).filter(({ weight }) => weight > 0 && weight <= 1).sort((a, b) => b.weight - a.weight);

  for (const { tag } of choices) {
    if (!/^[a-z]{2}(?:-[a-z0-9]{1,8})*$/.test(tag)) continue;
    const code = tag.split('-')[0];
    if (code === 'zh') return 'zh-CN';
    if (isLocale(code)) return code;
  }
  return FALLBACK_LOCALE;
}
