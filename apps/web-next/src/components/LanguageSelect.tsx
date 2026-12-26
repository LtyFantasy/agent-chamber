'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { useUiLocale, useUiText } from '../i18n/client';
import { isLocale, LANGUAGES, LOCALE_COOKIE } from '../i18n/locale';
import { Icon, iconButtonClassName, Select, useToast } from '../ui';

/** AGENT-CODE-HOOK | docs/frontend/i18n.md · Web Next
 * A native language list works with touch, keyboard and assistive technology.
 * Refreshing server components preserves the URL, editor state and active connection.
 */
export default function LanguageSelect({ expanded = false }: { expanded?: boolean }) {
  const locale = useUiLocale();
  const tr = useUiText();
  const router = useRouter();
  const { toast } = useToast();
  const [pending, startTransition] = useTransition();

  function choose(value: string) {
    if (!isLocale(value) || value === locale) return;
    const preference = `${LOCALE_COOKIE}=${value}`;
    try {
      document.cookie = `${preference}; Path=/; Max-Age=31536000; SameSite=Lax`;
      if (document.cookie.split(/;\s*/).includes(preference)) {
        startTransition(() => router.refresh());
        return;
      }
    } catch {
      // Some embedded browsers disallow both reading and writing cookies.
    }
    toast(tr('components.cookieError'), 'warning');
  }

  const label = tr('components.language');
  return (
    <label
      className={expanded
        ? 'flex items-center gap-3 text-body-small text-ink2'
        : iconButtonClassName('relative shrink-0 focus-within:outline-2 focus-within:outline-teal-d')}
      title={label}
    >
      {expanded ? label : <Icon name="globe" size={15} />}
      <Select
        aria-label={label}
        value={locale}
        disabled={pending}
        onChange={(event) => choose(event.currentTarget.value)}
        className={expanded ? 'w-auto' : 'absolute inset-0 size-full min-h-0 max-sm:min-h-0 cursor-pointer opacity-0'}
      >
        {Object.entries(LANGUAGES).map(([code, name]) =>
          <option key={code} lang={code} value={code}>{name}</option>,
        )}
      </Select>
    </label>
  );
}
