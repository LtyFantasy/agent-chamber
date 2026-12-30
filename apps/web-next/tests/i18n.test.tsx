import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createTranslator } from 'next-intl';
import LanguageSelect from '../src/components/LanguageSelect';
import { LanguageProvider, useUiText } from '../src/i18n/client';
import { createUi, localFormatter, uiText, type Messages, type MessageKey } from '../src/i18n/format';
import { LANGUAGES, LOCALE_COOKIE, selectLocale, type Locale } from '../src/i18n/locale';
import en from '../src/i18n/messages/en.json';
import zhCN from '../src/i18n/messages/zh-CN.json';
import ja from '../src/i18n/messages/ja.json';
import ko from '../src/i18n/messages/ko.json';
import { ToastProvider } from '../src/ui';
import { HttpError } from '../src/lib/http';
import { useAuthenticatedRead } from '../src/lib/use-authenticated-read';
import { auditActionLabel, auditEntityLabel } from '../src/lib/audit-labels';

const catalogs = { en, 'zh-CN': zhCN, ja, ko } satisfies Record<Locale, Messages>;
const auth = {
  status: 'authenticated', user: { id: 'reader' },
  getAccessToken: () => 'test', refreshAccessToken: jest.fn(),
};
jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => auth }));
const refresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

it.each([
  ['ko', 'ja-JP,en;q=0.9', 'ko'],
  ['invalid', 'es-ES,ZH-hans-CN;q=0.8,en;q=0.3', 'zh-CN'],
  [undefined, 'fr, en-US;q=0.2,ja-JP;q=0.9,ko;q=0.9', 'ja'],
  [undefined, 'zh;q=0, en;q=0, ko-KR', 'ko'],
  [undefined, 'zh-TW', 'zh-CN'],
  ['__proto__', 'ja;q=2,ko;q=wrong,zh/xx,*', 'en'],
  [undefined, null, 'en'],
])('negotiates %s and %s as %s', (cookie, header, expected) => {
  expect(selectLocale(cookie ?? undefined, header)).toBe(expected);
});

function entries(messages: Messages) {
  return Object.entries(messages).flatMap(([group, options]) =>
    Object.entries(options).map(([name, text]) => {
      const variables = Array.from(text.matchAll(/\{(\w+)(?:,|\})/g), match => match[1]);
      return { key: `${group}.${name}` as MessageKey, variables: Array.from(new Set(variables)).sort() };
    }),
  ).sort((a, b) => a.key.localeCompare(b.key));
}

it.each(Object.keys(LANGUAGES) as Locale[])('%s has complete, renderable ICU messages with matching variables', (locale) => {
  const messages = catalogs[locale];
  const keys = entries(messages);
  expect(keys).toEqual(entries(en));
  // next-intl normally falls back to the key on a format error. Surface the exact key in CI.
  const t = createTranslator({ locale, messages, onError(error) { throw error; } });
  const empty = keys.filter(({ key, variables }) => {
    const params = Object.fromEntries(variables.map((name, i) => [name, i + 1]));
    const rendered = t(key, params);
    return !rendered.trim() || rendered === key;
  });
  expect(empty).toEqual([]);
});

it.each(Object.keys(LANGUAGES) as Locale[])('%s distinguishes Antigravity setup, waiting and delivery', (locale) => {
  const { t } = createUi(locale, catalogs[locale]);
  for (const key of ['remote.antigravityHistory', 'remote.antigravityScope'] as const) {
    expect(t(key)).toContain('Agent Chamber');
    expect(t(key)).toContain('Gemini Helium');
  }
  expect(t('remote.antigravityReady')).toContain('Gemini Helium');
  expect(t('remote.antigravityPermissionsHint')).toContain('Antigravity');
  expect(t('remote.antigravityUpdateRequired')).toContain('Chamber Connector');
  expect(t('remote.antigravityCreate')).toContain('Gemini Helium');
  expect(t('remote.antigravitySetup')).toContain('antigravity-manifest --allow-create');
  expect(t('remote.antigravityAmbiguous')).not.toBe(t('remote.antigravityUnavailable'));
  expect(t('remote.antigravityCreationUnknown')).not.toBe(t('remote.sessionCreated'));
  expect(t('remote.antigravityWaiting')).not.toBe(t('remote.antigravityReady'));
  expect(t('remote.attachmentFailed')).not.toBe(t('remote.uploadFailed'));
});

it('uses plural rules while leaving interpolated names and punctuation untouched', () => {
  const { t } = createUi('en', en);
  expect(t('components.pendingExperiences', { value: 1 })).toBe('1 experience awaiting review');
  expect(t('components.pendingExperiences', { value: 2 })).toBe('2 experiences awaiting review');
  const name = "我的プロジェクト {value} · 한글 <strong> 'Dev'";
  expect(t('components.currentPage', { value: name })).toContain(name);
  expect(t('settings.svgHint')).toContain('<svg');
});

function Workspace() {
  const tr = useUiText();
  return <ToastProvider><LanguageSelect /><h1>{tr('nav.settings')}</h1><input aria-label="draft" /></ToastProvider>;
}

it('saves an explicit preference and synchronizes the mounted UI and imperative helpers', () => {
  const format = localFormatter(locale => new Intl.DateTimeFormat(locale, { dateStyle: 'long' }));
  const view = render(<LanguageProvider locale="en" messages={en}><Workspace /></LanguageProvider>);
  const draft = screen.getByLabelText('draft');
  fireEvent.change(draft, { target: { value: '草稿 abc 原文' } });
  const picker = screen.getByRole('combobox', { name: en.components.language });
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(Object.values(LANGUAGES));
  const original = format();
  fireEvent.change(picker, { target: { value: 'ja' } });
  expect(document.cookie).toContain(`${LOCALE_COOKIE}=ja`);
  expect(refresh).toHaveBeenCalledTimes(1);
  view.rerender(<LanguageProvider locale="ja" messages={ja}><Workspace /></LanguageProvider>);
  expect(screen.getByRole('heading')).toHaveTextContent(ja.nav.settings);
  expect(screen.getByRole('combobox', { name: ja.components.language })).toHaveValue('ja');
  expect(uiText('nav.settings')).toBe(ja.nav.settings);
  expect(auditActionLabel('reset_api_key')).toBe(ja.auditAction.reset_api_key);
  expect(auditEntityLabel('board_member')).toBe(ja.auditEntity.board_member);
  expect(auditEntityLabel('old_extension')).toBe('old_extension');
  expect(format()).not.toBe(original);
  expect(format().resolvedOptions().locale).toBe('ja');
  expect(screen.getByLabelText('draft')).toBe(draft);
  expect(draft).toHaveValue('草稿 abc 原文');
  document.cookie = `${LOCALE_COOKIE}=; Path=/; Max-Age=0`;
});

it('retranslates an existing 404 without repeating the read or replacing the failure', async () => {
  const error = new HttpError('http', 'original detail', 404);
  const read = jest.fn().mockRejectedValue(error);
  const { result, rerender } = renderHook(
    (message: string) => useAuthenticatedRead(read, 0, message),
    { initialProps: zhCN.docs.documentUnavailable },
  );
  await waitFor(() => expect(result.current.state).toMatchObject({ status: 'error', message: zhCN.docs.documentUnavailable }));
  rerender(ko.docs.documentUnavailable);
  expect(result.current.state).toMatchObject({ status: 'error', message: ko.docs.documentUnavailable, error });
  expect(read).toHaveBeenCalledTimes(1);
});

it('keeps the current language and explains how to persist changes when cookies are blocked', async () => {
  const setCookie = jest.spyOn(document, 'cookie', 'set').mockImplementation(() => {});
  try {
    render(<LanguageProvider locale="en" messages={en}><Workspace /></LanguageProvider>);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ko' } });
    expect(await screen.findByText(en.components.cookieError)).toBeInTheDocument();
    expect(screen.getByRole('combobox')).toHaveValue('en');
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    setCookie.mockRestore();
  }
});
