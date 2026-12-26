import { readFileSync } from 'node:fs';
import { resolveColor, resolveTokenValue, resolveDuration, canvasFont, createPaintResolver } from '../src/theme/resolve';
import { COLOR_SWATCHES, TOKENS } from '../src/theme/tokens';
import { DEFAULT_THEME, THEME_BOOTSTRAP_SCRIPT, THEME_STORAGE_KEY, THEMES, isThemeId } from '../src/theme/themes';

const CSS = readFileSync(new URL('../src/theme/tokens.css', import.meta.url), 'utf8');

/** Install exactly one real theme group into jsdom; inline custom properties preserve alias resolution. */
function installTokens(theme = DEFAULT_THEME) {
  document.documentElement.removeAttribute('style');
  const install = (source: string) => {
    for (const match of source.matchAll(/(--(?:color|font|text)-[\w-]+)\s*:\s*([^;]+);/g)) {
      if (!match[1].includes('--line-height')) document.documentElement.style.setProperty(match[1], match[2].trim());
    }
  };
  install(CSS.match(/@theme\s+static\s*\{([\s\S]*?)^\}/m)?.[1] ?? '');
  if (theme !== DEFAULT_THEME) {
    const group = CSS.match(new RegExp(`\\[data-theme='${theme}'\\],\\s*\\[data-theme-preview='${theme}'\\]\\s*\\{([\\s\\S]*?)^\\}`, 'm'))?.[1];
    if (!group) throw new Error(`Missing theme group: ${theme}`);
    install(group);
  }
  document.documentElement.dataset.theme = theme;
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-mode');
  installTokens();
});

describe.each(THEMES)('$englishName Token contract', ({ id, mode }) => {
  it('resolves every base and semantic color through computed style without an alternate map', () => {
    installTokens(id);
    const names = [...CSS.matchAll(/(--color-[\w-]+)\s*:/g)].map((match) => match[1]);
    expect(new Set(names).size).toBeGreaterThan(70);
    for (const name of new Set(names)) expect(resolveColor(name)).toMatch(/^rgba\(/);
    for (const { token } of COLOR_SWATCHES) expect(resolveColor(`var(${token})`)).toMatch(/^rgba\(/);
    expect(THEMES.find((theme) => theme.id === id)?.mode).toBe(mode);
  });
});

describe('shared theme mechanisms', () => {
  const globals = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');

  it('declares native light/dark UI behavior from the root mode attribute', () => {
    expect(globals).toMatch(/html\s*\{[^}]*color-scheme:\s*light;/s);
    expect(globals).toMatch(/html\[data-mode='dark'\]\s*\{[^}]*color-scheme:\s*dark;/s);
  });
  it('keeps the Shell scan transparent without animation and visible only during a single pass', () => {
    const scan = globals.match(/\.scan-overlay::after\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(scan).toMatch(/\bopacity:\s*0\s*;/);
    expect(scan).toMatch(/\banimation:\s*scanY\s+[^;]*\s1\s+both;/);
    const frames = globals.match(/@keyframes scanY\s*\{([\s\S]*?)^\}/m)?.[1] ?? '';
    expect(frames).toMatch(/10%\s*\{[^}]*opacity:\s*1;/);
    expect(frames).toMatch(/100%\s*\{[^}]*opacity:\s*0;/);
  });
  it('statically keeps the four-color preview on single-source Animus references', () => {
    const defaults = CSS.match(/@theme\s+static\s*\{([\s\S]*?)^\}/m)?.[1] ?? '';
    const roles = [
      ['--color-bg', '--color-palette-canvas', 'canvas'],
      ['--color-paper', '--color-palette-paper', 'paper'],
      ['--color-teal', '--color-palette-teal', 'teal'],
      ['--color-teal-l', '--color-palette-teal-light', 'teal-light'],
    ] as const;
    const previewStart = CSS.indexOf('\n[data-theme-preview] {');
    expect(previewStart).toBeGreaterThan(CSS.lastIndexOf("[data-theme-preview='"));
    const preview = CSS.slice(previewStart).match(/^\[data-theme-preview\]\s*\{([\s\S]*?)^\}/m)?.[1] ?? '';
    const animus = CSS.match(/^\[data-theme-preview='animus'\]\s*\{([\s\S]*?)^\}/m)?.[1] ?? '';
    for (const [semantic, palette, reference] of roles) {
      const referenceToken = `--color-reference-animus-${reference}`;
      expect(CSS.match(new RegExp(`${referenceToken}:`, 'g'))).toHaveLength(1);
      expect(defaults).toMatch(new RegExp(`${referenceToken}:\\s*#[\\da-f]{6};`, 'i'));
      expect(defaults).toContain(`${palette}: var(${referenceToken});`);
      expect(preview).toContain(`${semantic}: var(${palette});`);
      expect(animus).toContain(`${palette}: var(${referenceToken});`);
    }
    expect(preview.match(/--color-[\w-]+:/g)).toHaveLength(4);
    expect(animus.match(/--color-[\w-]+:/g)).toHaveLength(4);
    expect(animus).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(/i);
    // Declaration guard only; computed cascades under both root modes are verified in Chromium.
  });

  it('recursively follows aliases and invalidates cached paints after a theme revision', () => {
    document.documentElement.style.setProperty('--role-accent', 'var(--role-accent-deep)');
    document.documentElement.style.setProperty('--role-accent-deep', 'var(--color-teal)');
    expect(resolveTokenValue('--role-accent')).toBe('#1cc6bf');
    const paint = createPaintResolver();
    expect(paint(TOKENS.teal, 0.5)).toBe('rgba(28, 198, 191, 0.5)');
    document.documentElement.style.setProperty('--color-teal', '#39d2c9');
    expect(paint(TOKENS.teal, 0.5)).toBe('rgba(28, 198, 191, 0.5)');
    paint.invalidate();
    expect(paint(TOKENS.teal, 0.5)).toBe('rgba(57, 210, 201, 0.5)');
  });

  it('rejects alias cycles, unknown tokens and unsupported paint instead of drawing black', () => {
    document.documentElement.style.setProperty('--role-a', 'var(--role-b)');
    document.documentElement.style.setProperty('--role-b', 'var(--role-a)');
    expect(() => resolveTokenValue('--role-a')).toThrow('Circular theme token alias');
    expect(() => resolveColor('var(--color-unknown)')).toThrow('Unknown theme token');
    document.documentElement.style.setProperty('--color-invalid', 'color-mix(in srgb, currentColor, transparent)');
    expect(() => resolveColor('--color-invalid')).toThrow('Unsupported theme color');
  });

  it('bootstrap restores only allowlisted storage and defaults for absent or invalid values', () => {
    for (const stored of ['obsidian', null, 'not-a-theme']) {
      localStorage.clear();
      if (stored) localStorage.setItem(THEME_STORAGE_KEY, stored);
      document.documentElement.dataset.theme = 'animus';
      new Function(THEME_BOOTSTRAP_SCRIPT)();
      expect(document.documentElement.dataset.theme).toBe(stored === 'obsidian' ? 'obsidian' : 'animus');
      expect(document.documentElement.dataset.mode).toBe(stored === 'obsidian' ? 'dark' : 'light');
    }
    expect(isThemeId('iris')).toBe(true);
    expect(isThemeId('__proto__')).toBe(false);
  });

  it('resolves normalized durations and Canvas typography while keeping numeric paint out of TS', () => {
    for (const [token, value, expected] of [['--duration-test-seconds', '1.2s', 1200], ['--duration-test-leading-dot', '.3s', 300]] as const) {
      document.documentElement.style.setProperty(token, value);
      expect(resolveDuration(token)).toBe(expected);
    }
    expect(canvasFont()).toContain('JetBrains Mono');
    expect(canvasFont()).toContain('12px');
    for (const path of ['../src/theme/tokens.ts', '../src/theme/themes.ts', '../src/theme/ThemeProvider.tsx']) {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8');
      expect(source).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(/i);
    }
  });
});
