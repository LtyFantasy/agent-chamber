/**
 * Regression suite for `eslint-rules/no-magic-string-compare.js` (B0904).
 *
 * The rule is a blacklist scanner over `=== / !== / == / !=` operands. Silence is its failure mode:
 * drop the `COMPARE_OPERATORS` guard, flip the `MAGIC_STRINGS` lookup, or stop lowercasing the
 * literal, and lint keeps exiting 0 while every enum comparison in the business layer goes
 * unchecked. These cases pin the four operators, both operand orders, case folding, the
 * two-sides-hit count, and the surfaces the rule deliberately does NOT cover.
 *
 * The rule is parser-agnostic (it only looks at `BinaryExpression`/`Literal`), so this suite runs on
 * the default Espree parser — no TypeScript syntax is required to state its contract.
 *
 * Run from the monorepo root: `node --test eslint-rules/__tests__/*.test.mjs` (the shell expands the
 * pattern; Node 22+ would treat a bare `*` argument as a glob and pass on zero matches, which is why
 * `scripts/ci-check.sh` counts the files itself).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { RuleTester, Linter } from './helpers/eslint-runtime.mjs';

const require = createRequire(import.meta.url);
/** The rule under test (CommonJS, resolved from the monorepo root `eslint-rules/`). */
const rule = require('../no-magic-string-compare.js');

// Let RuleTester's per-case runner be `node:test`, so every case below is one reported test.
RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
});

ruleTester.run('no-magic-string-compare', rule, {
  valid: [
    {
      name: 'value outside the blacklist is left alone',
      code: "status === 'not-a-business-value';",
    },
    {
      name: 'enum member comparison is the intended replacement',
      code: 'status === MessageType.CHAT;',
    },
    {
      name: 'numeric comparison is not a string comparison',
      code: 'code === 404;',
    },
    {
      name: 'identifier on both sides is not a literal',
      code: 'left === right;',
    },
    {
      name: 'near-miss values are only exact matches',
      code: "status === 'activated' || status === 'active ';",
    },
    {
      name: 'assignment of a blacklist value is not a comparison',
      code: "entity.status = 'active';",
    },
    {
      // Documented gap, not a contract: the rule inspects `Literal` nodes only.
      name: 'template literal is not a string literal',
      code: 'status === `active`;',
    },
    {
      // Documented gap: `switch (x) { case 'active': }` is a SwitchCase, never a BinaryExpression.
      name: 'switch-case label is not a comparison expression',
      code: "switch (status) {\n  case 'active':\n    break;\n}",
    },
    {
      // Documented gap: blacklist matching only fires on comparison operators.
      name: 'call argument is not a comparison',
      code: "['active'].includes(status);",
    },
    {
      name: 'concatenation is not a comparison operator',
      code: "const label = status + 'active';",
    },
    {
      name: 'in-operator lookup is not a comparison operator',
      code: "const found = 'active' in registry;",
    },
  ],

  invalid: [
    {
      name: 'strict equality',
      code: "status === 'active';",
      errors: [{ messageId: 'noMagicStringCompare', line: 1 }],
    },
    {
      name: 'strict inequality',
      code: "status !== 'active';",
      errors: [{ messageId: 'noMagicStringCompare', line: 1 }],
    },
    {
      name: 'loose equality',
      code: "status == 'active';",
      errors: [{ messageId: 'noMagicStringCompare', line: 1 }],
    },
    {
      name: 'loose inequality',
      code: "status != 'active';",
      errors: [{ messageId: 'noMagicStringCompare', line: 1 }],
    },
    {
      name: 'literal on the left is reported too',
      code: "'active' === status;",
      errors: [{ messageId: 'noMagicStringCompare', line: 1 }],
    },
    {
      name: 'matching is case-insensitive',
      code: "status === 'ACTIVE';",
      errors: [{ messageId: 'noMagicStringCompare', line: 1 }],
    },
    {
      name: 'both operands on the blacklist report twice',
      code: "'active' === 'pending';",
      errors: [
        { messageId: 'noMagicStringCompare', line: 1 },
        { messageId: 'noMagicStringCompare', line: 1 },
      ],
    },
    {
      name: 'optional chaining on the left still exposes the literal',
      code: "task?.status === 'done';",
      errors: [{ messageId: 'noMagicStringCompare', line: 1 }],
    },
    {
      name: 'snake_case enum values are covered',
      code: "const isRunning = (task) => {\n  return task.status === 'in_progress';\n};",
      errors: [{ messageId: 'noMagicStringCompare', line: 2 }],
    },
    {
      name: 'the report points at the offending line, not the file',
      code: "function isChat(message) {\n  // guard\n  return message.type === 'chat';\n}",
      errors: [{ messageId: 'noMagicStringCompare', line: 3 }],
    },
  ],
});

/** Run the rule over one snippet and return ESLint messages (message text and per-value loops). */
function lint(code) {
  const linter = new Linter();
  linter.defineRule('magic', rule);
  return linter.verify(code, {
    parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
    rules: { magic: 'error' },
  });
}

/**
 * Live blacklist size, pinned on purpose.
 *
 * B0904 round-1 measured the hole this closes: the per-value cases are generated FROM the rule
 * source, so deleting `'revoked'` (87 → 86) only shortens the loop — the remaining 109 cases all
 * passed and the shrink was silent. Comparing the count makes every add/remove a red test, which is
 * the intended review stop: changing `MAGIC_STRINGS` must update this number in the same commit.
 */
const EXPECTED_BLACKLIST_VALUES = 87;

/**
 * Blacklist values read straight out of the rule source.
 *
 * Sampling a handful of values (the `invalid` block above) leaves the rest unguarded, so this
 * suite generates one case per live value. The extraction is deliberately loud: a renamed array, a
 * quoting change or a collapsed block throws instead of yielding zero values and passing vacuously
 * (the floor below and the exact count in `blacklist coverage` both fail on an empty parse).
 * Comments are stripped first, because the array's own comments quote retired values (`'public'`)
 * that must not be treated as live entries.
 *
 * @returns {string[]} unique blacklist values declared in the rule
 */
function blacklistValues() {
  const source = readFileSync(new URL('../no-magic-string-compare.js', import.meta.url), 'utf8');
  const block = source.match(/const MAGIC_STRINGS = \[([\s\S]*?)\n\];/);
  assert.ok(block, 'MAGIC_STRINGS array literal not found in the rule source');
  const values = [...block[1].replace(/\/\/[^\n]*/g, '').matchAll(/'([^']+)'/g)].map(
    (match) => match[1],
  );
  assert.ok(
    values.length >= 40,
    `expected at least 40 live blacklist values, parsed ${values.length} — the extraction broke, not the list`,
  );
  return [...new Set(values)];
}

/**
 * Message contract RuleTester cannot express: the reader needs the ORIGINAL literal (the property
 * value is echoed verbatim, so a `'ACTIVE'` hit shows `'ACTIVE'`, not the lowercased key).
 */
describe('no-magic-string-compare message contract', () => {
  it('echoes the original literal instead of the lowercased lookup key', () => {
    const messages = lint("status === 'ACTIVE';");
    assert.equal(messages.length, 1, JSON.stringify(messages, null, 2));
    assert.match(messages[0].message, /Magic string comparison: 'ACTIVE'\./);
  });

  it('explains the fix (enum or constant) in the message', () => {
    const messages = lint("status === 'active';");
    assert.equal(messages.length, 1, JSON.stringify(messages, null, 2));
    assert.match(messages[0].message, /Use enum or constant instead\./);
  });
});

/**
 * Full blacklist coverage: every live value must be reported when compared (so a broken matching
 * branch fails here), AND the list size is pinned — generated cases alone cannot notice an entry
 * being deleted, because the loop simply gets shorter (measured 87 → 86 still green before the pin).
 */
describe('no-magic-string-compare blacklist coverage', () => {
  it('declares exactly the reviewed number of blacklist values', () => {
    const values = blacklistValues();
    assert.equal(
      values.length,
      EXPECTED_BLACKLIST_VALUES,
      `MAGIC_STRINGS has ${values.length} live values, expected ${EXPECTED_BLACKLIST_VALUES}. ` +
        'Adding or removing an entry is a guard change: update EXPECTED_BLACKLIST_VALUES in the same ' +
        'commit so the edit is reviewed instead of silently shrinking the blacklist.',
    );
  });

  for (const value of blacklistValues()) {
    it(`reports a comparison against '${value}'`, () => {
      const messages = lint(`status === '${value}';`);
      assert.equal(messages.length, 1, JSON.stringify(messages, null, 2));
      assert.equal(messages[0].messageId, 'noMagicStringCompare');
    });
  }
});
