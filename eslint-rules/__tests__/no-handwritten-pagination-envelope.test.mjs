/**
 * Regression suite for `eslint-rules/no-handwritten-pagination-envelope.js` (B0802 rule, B0904 tests).
 *
 * A lint rule fails silently: neuter one branch and `pnpm lint` keeps exiting 0 while the guard it
 * stood for is gone. B0904 measured exactly that on this rule (`ENVELOPE_KEYS.includes(name)` forced
 * to `false` → backend lint still exit 0). These cases pin both halves of the contract — what the
 * rule must report, and what it must leave alone — so a dead branch turns this suite red instead of
 * shipping green.
 *
 * The rule only ever sees `.ts` files under `src/modules/**`, so the suite parses with
 * `@typescript-eslint/parser`: the interface/type-literal false-positive surface is TypeScript-only
 * syntax and cannot be expressed to Espree at all.
 *
 * Run from the monorepo root: `node --test eslint-rules/__tests__/*.test.mjs` (the shell expands the
 * pattern; Node 22+ would treat a bare `*` argument as a glob and pass on zero matches, which is why
 * `scripts/ci-check.sh` counts the files itself).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  RuleTester,
  Linter,
  typescriptParserPath,
  modulesFile,
  utilsFile,
} from './helpers/eslint-runtime.mjs';

const require = createRequire(import.meta.url);
/** The rule under test (CommonJS, resolved from the monorepo root `eslint-rules/`). */
const rule = require('../no-handwritten-pagination-envelope.js');

// Let RuleTester's per-case runner be `node:test`, so every case below is one reported test.
RuleTester.describe = describe;
RuleTester.it = it;

/** In-scope filename used by cases that do not care about the exact module path. */
const probeFile = modulesFile('probe.ts');

const ruleTester = new RuleTester({
  parser: typescriptParserPath,
  parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
});

ruleTester.run('no-handwritten-pagination-envelope', rule, {
  valid: [
    {
      name: 'interface signature declares the shape, it does not build one',
      filename: modulesFile('page.dto.ts'),
      code: 'interface NotificationDeliveryPage {\n  hasNext: boolean;\n  hasPrev: boolean;\n  totalPages: number;\n}',
    },
    {
      name: 'type-literal signature declares the shape, it does not build one',
      filename: modulesFile('page.types.ts'),
      code: 'type Page = { hasNext: boolean; totalPages: number };',
    },
    {
      name: 'destructuring reads an envelope instead of constructing one',
      filename: probeFile,
      code: 'const { hasNext, hasPrev, totalPages } = envelope;',
    },
    {
      name: 'builder call keeps the 7-key shape inside the helper',
      filename: probeFile,
      code: 'const page = buildPaginatedResponse({ items, total, page, pageSize });',
    },
    {
      name: 'helper source outside src/modules is not policed',
      filename: utilsFile('pagination.ts'),
      code: 'export const envelope = { items, total, page, pageSize, totalPages, hasNext, hasPrev };',
    },
    {
      name: 'method shorthand is a member, not a pagination field',
      filename: probeFile,
      code: 'const page = { hasNext() { return true; } };',
    },
    {
      name: 'async generator method shorthand is skipped as well',
      filename: probeFile,
      code: 'const page = { async *hasNext() { yield true; } };',
    },
    {
      name: 'getter is skipped',
      filename: probeFile,
      code: 'const page = { get hasNext() { return true; } };',
    },
    {
      name: 'setter is skipped',
      filename: probeFile,
      code: 'const page = { set totalPages(value: number) {} };',
    },
    {
      name: 'symbol key is not a static string key',
      filename: probeFile,
      code: "const page = { [Symbol.for('hasNext')]: true };",
    },
    {
      name: 'computed key from a variable is not statically resolvable',
      filename: probeFile,
      code: "const key = 'hasNext';\nconst page = { [key]: true };",
    },
    {
      name: 'template key with interpolation is not statically resolvable',
      filename: probeFile,
      code: 'const suffix = "xt";\nconst page = { [`hasNe${suffix}`]: true };',
    },
    {
      name: 'spread-only literal owns no keys',
      filename: probeFile,
      code: 'const page = { ...base };',
    },
    {
      name: 'partition keys without an envelope key are not a hit',
      filename: probeFile,
      code: 'const page = { items: [], total: 0, page: 1, pageSize: 20 };',
    },
    {
      name: 'keys that merely contain an envelope key are not a hit',
      filename: probeFile,
      code: 'const page = { hasNextPage: false, totalPagesCount: 3 };',
    },
  ],

  invalid: [
    {
      name: 'hasNext',
      filename: probeFile,
      code: 'const page = { hasNext: true };',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      name: 'hasPrev',
      filename: probeFile,
      code: 'const page = { hasPrev: false };',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      name: 'totalPages',
      filename: probeFile,
      code: 'const page = { totalPages: 3 };',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      name: 'a whole 7-key envelope reports once, at the first hit key',
      filename: probeFile,
      code: 'const page = {\n  items: [],\n  total: 0,\n  page: 1,\n  pageSize: 20,\n  totalPages: 1,\n  hasNext: false,\n  hasPrev: false,\n};',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 6 }],
    },
    {
      name: 'string literal key',
      filename: probeFile,
      code: "const page = { 'hasNext': true };",
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      name: 'computed string literal key',
      filename: probeFile,
      code: "const page = { ['hasNext']: true };",
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      // B0904 P3-1: this shape used to fall through `staticKeyName` as "not statically resolvable"
      // while `['hasNext']` was reported — the same intent, two behaviours. A no-interpolation
      // template literal has exactly one static value, so it must be reported.
      name: 'template literal key without interpolation is statically resolvable',
      filename: probeFile,
      code: 'const page = {\n  items: [],\n  [`totalPages`]: 3,\n};',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 3 }],
    },
    {
      name: 'spread followed by an envelope key',
      filename: probeFile,
      code: 'const page = { ...base, hasNext: true };',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      name: 'Object.assign second argument is an object literal',
      filename: probeFile,
      code: "Object.assign(target, { hasNext: false });",
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      name: 'nested envelope literal is still a handwritten envelope',
      filename: probeFile,
      code: 'const response = { data: [], meta: { totalPages: 1 } };',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 1 }],
    },
    {
      name: 'two hit keys on separate lines report once, anchored at the first',
      filename: probeFile,
      code: 'const page = {\n  items: [],\n  hasNext: false,\n  total: 0,\n  hasPrev: false,\n};',
      errors: [{ messageId: 'handwrittenPaginationEnvelope', line: 3 }],
    },
  ],
});

/**
 * Message contract beyond "an error exists": RuleTester's `messageId` check cannot see the rendered
 * text, so the "one envelope lists every hit key once" promise is asserted here through a plain
 * Linter run.
 */
describe('no-handwritten-pagination-envelope message contract', () => {
  /** Render the rule's message for one source file, the way ESLint would. */
  const lint = (code, filename = probeFile) => {
    const linter = new Linter();
    linter.defineParser('ts', require(typescriptParserPath));
    linter.defineRule('envelope', rule);
    return linter.verify(
      code,
      {
        parser: 'ts',
        parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
        rules: { envelope: 'error' },
      },
      filename,
    );
  };

  it('lists every hit key of one object exactly once, in property order', () => {
    const messages = lint('const page = { totalPages: 3, hasNext: false, hasPrev: false };');
    assert.equal(messages.length, 1, JSON.stringify(messages, null, 2));
    assert.match(messages[0].message, /declares 'totalPages', 'hasNext', 'hasPrev'/);
  });

  it('does not repeat a key declared twice in the same literal', () => {
    const messages = lint("const page = { hasNext: false, 'hasNext': true };");
    assert.equal(messages.length, 1, JSON.stringify(messages, null, 2));
    assert.match(messages[0].message, /declares 'hasNext'\./);
  });

  it('names the offending file and line in the message', () => {
    const messages = lint('const page = {\n  hasNext: false,\n};');
    assert.equal(messages.length, 1, JSON.stringify(messages, null, 2));
    assert.equal(messages[0].line, 2);
    assert.match(messages[0].message, /offending object at .*probe\.ts:2\./);
  });
});
