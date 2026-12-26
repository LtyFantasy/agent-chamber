/**
 * CSS custom-property names shared by DOM, SVG, Canvas and Three; values live only in tokens.css.
 * A new semantic role must also join COLOR_SWATCHES so the real /ui swatch list and the contrast test stay in sync.
 */
export const TOKENS = {
  bg: '--color-bg',
  paper: '--color-paper',
  ink: '--color-ink',
  ink2: '--color-ink2',
  mute: '--color-mute',
  muteStrong: '--color-mute-strong',
  teal: '--color-teal',
  tealDeep: '--color-teal-d',
  tealLight: '--color-teal-l',
  onTeal: '--color-on-teal',
  inverse: '--color-inverse',
  onInverse: '--color-on-inverse',
  paperRaised: '--color-paper-raised',
  backgroundGlow: '--color-background-glow',
  amber: '--color-amber',
  rose: '--color-rose',
  violet: '--color-violet',
  pureWhite: '--color-pure-white',
  pureBlack: '--color-pure-black',
  idle: '--color-idle',
  offline: '--color-offline',
  codeText: '--color-code-text',
  line: '--color-line',
  lineStrong: '--color-line2',
  glass: '--color-glass',
  input: '--color-input',
  strong: '--color-strong',
  bracket: '--color-bracket',
  grid: '--color-grid',
  track: '--color-track',
  trackStrong: '--color-track-strong',
  guide: '--color-guide',
  meshLight: '--color-mesh-light',
  meshEdge: '--color-mesh-edge',
  meshPoint: '--color-mesh-point',
  meshShard: '--color-mesh-shard',
  meshShardNeutral: '--color-mesh-shard-neutral',
  meshLine: '--color-mesh-line',
  vignette: '--color-vignette',
  /**
   * 记忆星图（Hument 观测台）的固定深空表面。星图无论站点主题明暗都保持宇宙视口，
   * 但基底随主题微调（青屿偏青、宣纸偏暖褐、深潜偏墨蓝、紫晶偏堇紫）。
   */
  observatoryVoid: '--color-observatory-void',
  observatoryDeep: '--color-observatory-deep',
  observatoryPanel: '--color-observatory-panel',
  observatoryInk: '--color-observatory-ink',
  observatoryDim: '--color-observatory-dim',
  observatoryDust: '--color-observatory-dust',
  fontDisplay: '--font-display',
  fontMono: '--font-mono',
  fontSans: '--font-sans',
  textCode: '--text-code',
  heading: '--text-heading',
  loginIntro: '--duration-login-intro',
  loginError: '--duration-login-error',
  loginSuccess: '--duration-login-success',
  loginBoot: '--duration-login-boot',
  loginExit: '--duration-login-exit',
  loginReduced: '--duration-login-reduced',
} as const;

/** A paint reference accepted by public visual components. */
export type TokenName = (typeof TOKENS)[keyof typeof TOKENS];
export type PaintToken = `var(${TokenName})`;

/** Fixture-free swatch manifest consumed by /ui and resolved in the browser. */
export const COLOR_SWATCHES = [
  { name: 'Canvas', token: TOKENS.bg },
  { name: 'Paper', token: TOKENS.paper },
  { name: 'Ink', token: TOKENS.ink },
  { name: 'Ink 2', token: TOKENS.ink2 },
  { name: 'Mute', token: TOKENS.mute },
  { name: 'Mute Strong', token: TOKENS.muteStrong },
  { name: 'Teal', token: TOKENS.teal },
  { name: 'Teal Deep', token: TOKENS.tealDeep },
  { name: 'On Teal', token: TOKENS.onTeal },
  { name: 'Inverse', token: TOKENS.inverse },
  { name: 'On Inverse', token: TOKENS.onInverse },
  { name: 'Paper Raised', token: TOKENS.paperRaised },
  { name: 'Background Glow', token: TOKENS.backgroundGlow },
  { name: 'Amber', token: TOKENS.amber },
  { name: 'Rose', token: TOKENS.rose },
  { name: 'Violet', token: TOKENS.violet },
  { name: 'Pure White', token: TOKENS.pureWhite },
  { name: 'Idle', token: TOKENS.idle },
  { name: 'Offline', token: TOKENS.offline },
  { name: 'Code', token: TOKENS.codeText },
  { name: 'Observatory Void', token: TOKENS.observatoryVoid },
  { name: 'Observatory Panel', token: TOKENS.observatoryPanel },
  { name: 'Observatory Ink', token: TOKENS.observatoryInk },
  { name: 'Observatory Dim', token: TOKENS.observatoryDim },
  { name: 'Observatory Dust', token: TOKENS.observatoryDust },
] as const satisfies readonly { name: string; token: TokenName }[];

/** Typography specimens use the same named scale exposed by Tailwind. */
export const TYPE_SPECIMENS = [
  { name: 'DISPLAY', className: 'text-display font-display font-light', token: '--text-display' },
  { name: 'H1', className: 'text-heading font-display font-light', token: '--text-heading' },
  { name: 'TITLE', className: 'text-title font-display', token: '--text-title' },
  { name: 'BODY', className: 'text-body font-sans', token: '--text-body' },
  { name: 'LABEL', className: 'text-label font-display tracking-label', token: '--text-label' },
  { name: 'MONO', className: 'text-code font-mono', token: '--text-code' },
  { name: 'CAPTION', className: 'text-step-9-5 font-mono tracking-tag', token: '--text-step-9-5' },
] as const;
