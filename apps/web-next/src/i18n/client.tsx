'use client';

import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { bindBrowserUi, createUi, uiLocale, uiText, type Messages, type Ui } from './format';
import type { Locale } from './locale';

const LanguageContext = createContext<Ui | null>(null);

/** Publish a language change to browser helpers and React in the same commit, before paint.
 * Keep the authenticated subtree mounted so unsaved drafts and native streams survive refresh.
 */
export function LanguageProvider({ locale, messages, children }: {
  locale: Locale;
  messages: Messages;
  children: ReactNode;
}) {
  const incoming = useMemo(() => createUi(locale, messages), [locale, messages]);
  const [active, setActive] = useState(incoming);
  useLayoutEffect(() => {
    bindBrowserUi(incoming);
    setActive(incoming);
  }, [incoming]);
  return <LanguageContext.Provider value={active}>{children}</LanguageContext.Provider>;
}

export function useUiText() {
  return useContext(LanguageContext)?.t ?? uiText;
}

export function useUiLocale() {
  return useContext(LanguageContext)?.locale ?? uiLocale();
}
