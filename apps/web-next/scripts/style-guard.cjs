/** Enforce the Animus Token boundary, including SVG/CSS paint and dynamic font geometry. */
const fs = require('node:fs');
const path = require('node:path');
/** Only centralized declarations own raw paint/font values. No per-page exemptions. */
const declarations = new Set(['theme/tokens.css', 'app/fonts.css']);
/**
 * Only this file may open a transport. The previous single alternation
 * `/\b(?:fetch\(|axios\.|\/api\/v1\/)/` could never match the literal prefix: a word boundary needs a
 * word character on one side, and `/` is not one. Each transport therefore gets its own pattern, and the
 * literal-prefix pattern carries no leading boundary. XMLHttpRequest/EventSource/WebSocket are matched
 * through `new` because all three are constructors — a bare identifier rule would also fire on prose
 * comments that merely name them, including this owner file's own doc hook.
 */
const httpOwner = 'lib/http.ts';
const transportRules = [
  [/\bfetch\s*\(/, 'real API calls'],
  [/\bnew\s+XMLHttpRequest\b/, 'raw XMLHttpRequest calls'],
  [/\bnew\s+EventSource\b/, 'raw EventSource calls'],
  [/\bnew\s+WebSocket\b/, 'raw WebSocket calls'],
  [/\bsendBeacon\s*\(/, 'raw sendBeacon calls'],
  [/\baxios\./, 'axios calls'],
];
/** Literal API prefix: the path must come from the shared API_PREFIX, never be typed twice. */
const literalApiPrefix = /\/api\/v1\//;
/** Returns actionable violations and can be called with injected fixtures. */
function inspectSource(relative, source) {
  const failures = [];
  if (!declarations.has(relative)) {
    const checks = [
      [/#(?:[\da-f]{8}|[\da-f]{6})\b|[\"'=:,(\[]\s*#[\da-f]{3,4}\b/i, 'raw HEX bypasses theme'],
      [/\b(?:bg|text|border|from|via|to|fill|stroke|ring|shadow|outline|divide|decoration|accent)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)\b/, 'built-in Tailwind color bypasses theme'],
      [/\b(?:bg|text|border|fill|stroke)-(?:white|black)\b/, 'uncontrolled color keyword'],
      [/\b(?:fill|stroke|color|stop-color)\s*=\s*[\"'](?:white|black)[\"']/i, 'raw SVG color keyword bypasses theme'],
      [/(?:^|[;{]\s*)(?:color|background|background-color|fill|stroke)\s*:\s*(?:white|black)\b/im, 'raw CSS color keyword bypasses theme'],
      [/\btext-\[[\d.]+(?:px|rem|em)\]/, 'arbitrary type size bypasses role'],
      [/font-size\s*:\s*[\d.]+(?:px|rem|em)\b/, 'CSS type size bypasses role'],
      [/\.font\s*=\s*[\"'`][\d.]+px/, 'Canvas type size bypasses resolver'],
      [/(?:\bcolor|\bc|\.color|\.accent|\.phosphor)\s*\+\s*(?:[\"'][\da-f]{2}[\"']|\([^\n]*[\"'][\da-f]{2}[\"'])/i, 'HEX alpha concatenation bypasses resolver'],
      [/fontFamily\s*[:=]\s*(?:\{\s*)?[\"'](?!(?:var\(|inherit[\"']|initial[\"']|unset[\"']|revert[\"']))[^\"']+[\"']/, 'font family bypasses role'],
      [/font-family\s*:(?!\s*(?:var\(|inherit\b|initial\b|unset\b|revert\b))[^;\n]+/, 'CSS font family bypasses role'],
    ];
    if (relative !== 'theme/resolve.ts' && /\brgba?\(\s*(?:\d|\.\d)/i.test(source)) failures.push(`${relative}: numeric RGB bypasses theme`);
    for (const [pattern, reason] of checks) if (pattern.test(source)) failures.push(`${relative}: ${reason}`);
    const fontSizes = source.match(/fontSize\s*[:=]\s*[^,}\n]+/g) ?? [];
    for (const expression of fontSizes) {
      if (!/^fontSize\s*[:=]\s*(?:avatarFontSize|ringFontSize)\(size\)\s*$/.test(expression)) failures.push(`${relative}: dynamic or literal fontSize bypasses named geometry`);
    }
  }
  if (/^(ui|components|theme|notifications)\//.test(relative) && /(?:from\s*|import\s*\()[\"'][^\"']*(?:demo\/|\/store[\"']|\/data[\"'])/.test(source)) failures.push(`${relative}: public UI imports Demo business state`);
  const ownsTransport = relative === httpOwner;
  if (!ownsTransport) {
    for (const [pattern, reason] of transportRules) {
      if (pattern.test(source)) failures.push(`${relative}: ${reason} belong to ${httpOwner}`);
    }
    if (literalApiPrefix.test(source)) failures.push(`${relative}: literal API prefixes (like /api/v1/) belong to ${httpOwner}; use the shared API_PREFIX`);
  }
  if (ownsTransport) {
    for (const [pattern, reason] of transportRules.slice(1)) {
      if (pattern.test(source)) failures.push(`${relative}: the http owner must use native fetch, not ${reason}`);
    }
    if (literalApiPrefix.test(source)) failures.push(`${relative}: the http owner must use the shared API_PREFIX, never a literal /api/v1/`);
    if (!/\bAPI_PREFIX\b/.test(source)) failures.push(`${relative}: the http owner must derive its root from the shared API_PREFIX`);
  }
  if (/from\s*[\"'][^\"']*\/demo(?:\/|[\"'])/.test(source)) failures.push(`${relative}: retired Demo must not be imported`);
  return failures;
}

/** Scan only app source; generated font metadata and build artifacts are not UI code. */
function scan(directory = path.join(__dirname, '../src')) {
  const failures = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(?:ts|tsx|css)$/.test(file)) failures.push(...inspectSource(path.relative(directory, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')));
    }
  }
  walk(directory);
  return failures;
}
module.exports = { inspectSource, scan };
if (require.main === module) {
  const failures = scan();
  if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
  else console.log('Animus Token boundary guard: PASS');
}
