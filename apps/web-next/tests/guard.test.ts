/** Guard fixtures prove later edits cannot bypass centralized Tokens or import mock records. */
const { inspectSource, scan } = require('../scripts/style-guard.cjs');
describe('Animus Token boundary guard', () => {
  it.each([
    ['<div className="text-amber-400 bg-blue-500" />', 'built-in Tailwind'],
    ['const style = { color: "#123456" };', 'raw HEX'],
    ['const style = { color: "#abc" };', 'raw HEX'],
    ['const narrative = "approved color #F2F4F5";', 'raw HEX'],
    ['<div className="bg-[#fff] text-[#abc]" />', 'raw HEX'],
    ['const style = {fontSize: avatarFontSize(size) + 17};', 'fontSize'],
    ['const style = { color: "rgb(255, 0, 0)" };', 'numeric RGB'],
    ['const style = { color: "rgba(255, 0, 0, .5)" };', 'numeric RGB'],
    ['const style = { fontFamily: "monospace" };', 'font family'],
    ['.label {font-family: monospace;}', 'font family'],
    ['const fill = color + "66";', 'alpha concatenation'],
    ['<p className="text-[17px]" />', 'type size'],
    ['<text fontSize="17" />', 'fontSize'],
    ['const style = {fontSize: size * 0.4};', 'fontSize'],
    ['<div className="bg-white text-black" />', 'uncontrolled color'],
    ['<svg fill="white" stroke="black" />', 'raw SVG color'],
    ['.x { color: white; background: black; }', 'raw CSS color'],
    ['import { User } from "../demo/data";', 'Demo business'],
    ['import { useStore } from "../store";', 'Demo business'],
    ['fetch("/api/v1/tasks")', 'real API calls'],
  ])('rejects bad fixture %s', (source, message) => expect(inspectSource('ui/Fixture.tsx', source).join()).toContain(message));
  it('allows semantic roles, centralized geometry and declaration owners only', () => {
    expect(inspectSource('pages/Fixture.tsx', '<div className="text-rose border-line/70 bg-ink/85" style={{ color: "var(--color-teal)" }} />')).toEqual([]);
    expect(inspectSource('ui/primitives.tsx', 'const style = {fontSize: avatarFontSize(size)};')).toEqual([]);
    expect(inspectSource('ui/charts.tsx', 'const style = {fontSize: ringFontSize(size)};')).toEqual([]);
    expect(inspectSource('theme/tokens.css', ':root { --color-role: #123456; }')).toEqual([]);
    expect(inspectSource('app/Fixture.css', '.label {font-family: var(--font-sans);color:inherit;}')).toEqual([]);
    expect(inspectSource('ui/Fixture.tsx', '// PR #482\nconst a = {fontFamily:"inherit",fill:"currentColor"};')).toEqual([]);
    expect(inspectSource('lib/http.ts', 'await fetch(`${API_PREFIX}/auth/login`)')).toEqual([]);
  });
  it('limits every raw transport to lib/http.ts and never exempts literal API prefixes', () => {
    expect(inspectSource('scenes/LoginPage.tsx', 'fetch("/auth/login")').join()).toContain('lib/http.ts');
    expect(inspectSource('lib/other-api.ts', 'fetch("/users/me")').join()).toContain('lib/http.ts');
    expect(inspectSource('lib/other-api.ts', 'const u = "/api/v1/tasks";').join()).toContain('shared API_PREFIX');
    expect(inspectSource('lib/other-api.ts', 'const xhr = new XMLHttpRequest();').join()).toContain('XMLHttpRequest');
    expect(inspectSource('lib/other-api.ts', 'const stream = new EventSource("/events");').join()).toContain('EventSource');
  });
  it('proves the transport rules still fire on the fixtures the old alternation silently missed', () => {
    // The retired rule was /\b(?:fetch\(|axios\.|\/api\/v1\/)/ — its leading \b can never sit before "/".
    expect(/\/api\/v1\//.test('const u = "/api/v1/tasks";')).toBe(true);
    expect(inspectSource('lib/other-api.ts', 'const u = "/api/v1/tasks";')).not.toEqual([]);
    // XMLHttpRequest/EventSource were absent from the rule entirely; both now fail outside the owner.
    expect(inspectSource('lib/other-api.ts', 'new XMLHttpRequest()')).not.toEqual([]);
    expect(inspectSource('lib/other-api.ts', 'new EventSource("/events")')).not.toEqual([]);
  });
  it('lets only the http owner use native fetch while forbidding it the alternatives', () => {
    expect(inspectSource('lib/http.ts', 'const base = API_PREFIX; await fetch(`${base}/x`);')).toEqual([]);
    expect(inspectSource('lib/http.ts', 'await axios.get(url);').join()).toContain('native fetch');
    expect(inspectSource('lib/http.ts', 'new EventSource("/events");').join()).toContain('native fetch');
    expect(inspectSource('lib/http.ts', 'const u = "/api/v1/users";').join()).toContain('shared API_PREFIX');
    // The owner must derive its root from the shared constant rather than inventing a second one.
    expect(inspectSource('lib/http.ts', 'await fetch("/x");').join()).toContain('shared API_PREFIX');
  });
  it('keeps one visible focus frame for composite inputs without weakening other controls', () => {
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const forms = readFileSync(join(__dirname, '../src/ui/forms.tsx'), 'utf8');
    const globals = readFileSync(join(__dirname, '../src/app/globals.css'), 'utf8');
    expect(forms).toContain("'composite-control min-w-0 flex-1");
    expect(globals).toContain(':focus-visible:not(.composite-control)');
  });
  it('checks the actual source tree', () => expect(scan()).toEqual([]));
});
