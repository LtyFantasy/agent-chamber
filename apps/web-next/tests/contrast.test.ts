import { readFileSync } from 'node:fs';
import { COLOR_SWATCHES, TOKENS } from '../src/theme/tokens';
import { THEMES } from '../src/theme/themes';

/** Per-theme functional contrast; declarations are grouped so no same-name Map can erase a theme. */
const CSS = readFileSync(new URL('../src/theme/tokens.css', import.meta.url), 'utf8');
type Declarations = ReadonlyMap<string, string>;

function declarations(theme?: string): Declarations {
  const values = new Map<string, string>();
  const defaults = CSS.match(/@theme\s+static\s*\{([\s\S]*?)^\}/m)?.[1] ?? '';
  const add = (source: string) => {
    for (const match of source.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) values.set(match[1], match[2].trim());
  };
  add(defaults);
  if (theme && theme !== 'animus') {
    const selector = new RegExp(`\\[data-theme='${theme}'\\],\\s*\\[data-theme-preview='${theme}'\\]\\s*\\{([\\s\\S]*?)^\\}`, 'm');
    const themed = CSS.match(selector)?.[1];
    if (!themed) throw new Error(`Missing complete theme declarations: ${theme}`);
    add(themed);
  }
  return values;
}

function resolver(colors: Declarations) {
  return function resolve(name: string, chain: string[] = []): string {
    const value = colors.get(name);
    if (!value) throw new Error(`Unknown theme token: ${name}`);
    const alias = value.match(/^var\(\s*(--[\w-]+)\s*\)$/);
    if (!alias) return value;
    if (chain.includes(name)) throw new Error(`Circular token alias: ${[...chain, name].join(' -> ')}`);
    return resolve(alias[1], [...chain, name]);
  };
}

type Rgba = [number, number, number, number];
function paint(value: string): Rgba {
  const hex = value.match(/^#([\da-f]{6})$/i)?.[1];
  if (hex) return [0, 2, 4].map((index) => parseInt(hex.slice(index, index + 2), 16)).concat(1) as Rgba;
  const rgb = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4] ?? 1)];
  throw new Error(`Unsupported paint value: ${value}`);
}

const channel = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: Rgba) => 0.2126 * channel(r / 255) + 0.7152 * channel(g / 255) + 0.0722 * channel(b / 255);
function ratio(foreground: Rgba, background: Rgba): number {
  const [high, low] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}
function over([r, g, b, a]: Rgba, base: Rgba): Rgba {
  return [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a), 1];
}

describe.each(THEMES)('$englishName functional text contrast', ({ id }) => {
  const colors = declarations(id);
  const resolve = resolver(colors);
  const token = (name: string) => paint(resolve(name));
  const bg = token(TOKENS.bg);
  const paper = token(TOKENS.paper);
  const input = over(token(TOKENS.input), bg);
  const tint = over([...token(TOKENS.teal).slice(0, 3), 0.1] as Rgba, bg);

  it('keeps helper text readable on its actual neutral surfaces', () => {
    for (const surface of [bg, paper, input]) expect(ratio(token(TOKENS.muteStrong), surface)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(TOKENS.mute), bg)).toBeLessThan(ratio(token(TOKENS.muteStrong), bg));
  });

  it('keeps functional accent text readable on neutral, input, tint and light surfaces', () => {
    for (const surface of [bg, paper, input, tint, token(TOKENS.tealLight)]) {
      expect(ratio(token(TOKENS.tealDeep), surface)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps main-action and inverse/code surfaces readable', () => {
    expect(ratio(token(TOKENS.onTeal), token(TOKENS.teal))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(TOKENS.onInverse), token(TOKENS.inverse))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(TOKENS.codeText), token(TOKENS.inverse))).toBeGreaterThanOrEqual(4.5);
  });

  it('resolves all declarations independently and exposes semantic roles in /ui', () => {
    for (const name of colors.keys()) if (name.startsWith('--color-')) expect(paint(resolve(name))).toHaveLength(4);
    const swatches = COLOR_SWATCHES.map(({ token: value }) => value);
    for (const role of [TOKENS.muteStrong, TOKENS.onTeal, TOKENS.inverse, TOKENS.onInverse, TOKENS.paperRaised, TOKENS.backgroundGlow]) {
      expect(swatches).toContain(role);
    }
  });
});

it('preserves the unchanged default Animus action aliases', () => {
  const resolve = resolver(declarations());
  expect(resolve(TOKENS.muteStrong)).toBe(resolve('--color-palette-mute-strong'));
  expect(resolve(TOKENS.onTeal)).toBe(resolve('--color-palette-ink'));
  expect(resolve(TOKENS.teal)).toBe('#1cc6bf');
});
