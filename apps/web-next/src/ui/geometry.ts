/** Avatar initials use a fixed geometric ratio, not a page-level type scale. */
export const AVATAR_FONT_RATIO = 0.38;
/** Ring center values use a fixed geometric ratio, not a page-level type scale. */
export const RING_FONT_RATIO = 0.22;
/** Guard-approved centralized Avatar font geometry. */
export function avatarFontSize(size: number): number {
  return size * AVATAR_FONT_RATIO;
}
/** Guard-approved centralized Ring font geometry. */
export function ringFontSize(size: number): number {
  return size * RING_FONT_RATIO;
}
