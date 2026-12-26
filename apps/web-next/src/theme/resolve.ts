/** Numeric paint encoding is centralized here; callers supply Token names, never RGB values. */
import type { TokenName } from './tokens';

const VAR_PATTERN = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/;
const HEX_PATTERN = /^#([\da-f]{3,8})$/i;
const RGB_PATTERN = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d*(?:\.\d+)?))?\s*\)$/i;

/** Recursively resolve role aliases through computed style, rejecting missing values and cycles. */
export function resolveTokenValue(token: TokenName | string, element?: Element): string {
  const target = element ?? (typeof document !== 'undefined' ? document.documentElement : undefined);
  if (!target || typeof getComputedStyle === 'undefined') {
    throw new Error(`Cannot resolve theme token before DOM initialization: ${token}`);
  }
  const style = getComputedStyle(target);
  const visit = (name: string, chain: string[]): string => {
    if (chain.includes(name)) throw new Error(`Circular theme token alias: ${[...chain, name].join(' → ')}`);
    const value = style.getPropertyValue(name).trim();
    if (!value) throw new Error(`Unknown theme token: ${name}`);
    const match = value.match(VAR_PATTERN);
    if (!match) return value;
    if (match[2] && chain.includes(name)) return match[2].trim();
    return visit(match[1], [...chain, name]);
  };
  const match = token.trim().match(VAR_PATTERN);
  const resolved = visit(match?.[1] ?? token, []);
  const nested = resolved.match(VAR_PATTERN);
  return nested ? visit(nested[1], [match?.[1] ?? token]) : resolved;
}

/** Convert a resolved hex/rgb paint to the numeric RGBA form required by Canvas and Three. */
export function resolveColor(token: TokenName | string, alpha?: number, element?: Element): string {
  const value = resolveTokenValue(token, element);
  let r: number;
  let g: number;
  let b: number;
  let a = 1;
  const hex = value.match(HEX_PATTERN)?.[1];
  if (hex) {
    const expanded = hex.length <= 4 ? [...hex].map((part) => part + part).join('') : hex;
    if (expanded.length !== 6 && expanded.length !== 8) throw new Error(`Unsupported theme color: ${value}`);
    r = parseInt(expanded.slice(0, 2), 16);
    g = parseInt(expanded.slice(2, 4), 16);
    b = parseInt(expanded.slice(4, 6), 16);
    if (expanded.length === 8) a = parseInt(expanded.slice(6, 8), 16) / 255;
  } else {
    const rgb = value.match(RGB_PATTERN);
    if (!rgb) throw new Error(`Unsupported theme color: ${value}`);
    r = Number(rgb[1]);
    g = Number(rgb[2]);
    b = Number(rgb[3]);
    if (rgb[4] !== undefined) a = Number(rgb[4]);
  }
  const outputAlpha = Math.max(0, Math.min(1, a * (alpha ?? 1)));
  return `rgba(${r}, ${g}, ${b}, ${Number(outputAlpha.toFixed(4))})`;
}

export interface PaintResolver {
  (token: TokenName | string, alpha?: number): string;
  /** Drop cached base paints after a theme revision without recreating the animation loop. */
  invalidate: () => void;
}

/** Cache resolved base paints for animation frames; alpha changes never re-read computed style. */
export function createPaintResolver(element?: Element): PaintResolver {
  const cache = new Map<string, string>();
  const resolver = ((token: TokenName | string, alpha?: number) => {
    const cached = cache.get(token) ?? resolveColor(token, undefined, element);
    cache.set(token, cached);
    if (alpha === undefined) return cached;
    const rgb = cached.match(RGB_PATTERN);
    if (!rgb) throw new Error(`Unsupported cached theme color: ${cached}`);
    const outputAlpha = Math.max(0, Math.min(1, Number(rgb[4] ?? 1) * alpha));
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${Number(outputAlpha.toFixed(4))})`;
  }) as PaintResolver;
  resolver.invalidate = () => cache.clear();
  return resolver;
}

/** Resolve a Token with composed alpha without exposing numeric RGB to callers. */
export function withAlpha(token: TokenName | string, alpha: number, element?: Element): string {
  return resolveColor(token, alpha, element);
}

/** Resolve CSS time to milliseconds after browser normalization (1500ms may become 1.5s). */
export function resolveDuration(token: TokenName | string, element?: Element): number {
  const value = resolveTokenValue(token, element);
  const match = value.match(/^(\d+(?:\.\d+)?|\.\d+)(ms|s)$/);
  if (!match) throw new Error(`Unsupported duration token: ${token} = ${value}`);
  const duration = Number(match[1]) * (match[2] === 's' ? 1000 : 1);
  if (!Number.isFinite(duration) || duration < 0) throw new Error(`Invalid duration token: ${token}`);
  return duration;
}

/** Canvas font shorthand derives both size and family from Tokens; callers choose semantic roles. */
export function canvasFont(element?: Element, sizeToken: TokenName | string = '--text-code', familyToken: TokenName | string = '--font-mono'): string {
  return `${resolveTokenValue(sizeToken, element)} ${resolveTokenValue(familyToken, element)}`;
}
