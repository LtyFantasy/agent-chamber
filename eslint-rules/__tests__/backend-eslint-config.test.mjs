/**
 * Regression suite for the wiring in `apps/backend/.eslintrc.js` (B0904 P3-2, extended by B1001).
 *
 * The two rule suites prove the rules work; this one proves the workspace actually RUNS them. Both
 * halves fail silently: removing a rule from `.eslintrc.js` leaves every rule test green while
 * nothing enforces the rule in a real lint, and an `ignorePatterns` gap leaves a test file linted
 * (the P3-2 false red) or, worse, exempts source that should be policed.
 *
 * **Scope boundary (B1001), stated here because the two halves look inconsistent otherwise**: this
 * wiring guarantees the **e2e directory** (`apps/backend/test/**`, 92 files) is linted. `src/**`
 * unit tests (`*.spec.ts` / `*.test.ts`, 261 files) stay exempt **on purpose** — pulling them in is a
 * separate card, and B1001 measured 2,848 errors there. "test is linted, spec is not" is therefore
 * the intended state, not a missing pattern.
 *
 * The questions are answered by the real config through `ESLint` (`isPathIgnored`,
 * `calculateConfigForFile`), not by grepping the `.eslintrc.js` text — a text match would keep
 * passing if the pattern were spelled in a way ESLint resolves differently.
 *
 * Run from the monorepo root: `node --test eslint-rules/__tests__/*.test.mjs` (the shell expands the
 * pattern; Node 22+ would treat a bare `*` argument as a glob and pass on zero matches, which is why
 * `scripts/ci-check.sh` counts the files itself).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ESLint, repoRoot } from './helpers/eslint-runtime.mjs';

/** The workspace whose `.eslintrc.js` owns both rulesdir rules. */
const backendDir = join(repoRoot, 'apps/backend');

/** One config-aware instance: `cwd` is what makes ESLint resolve this workspace's `.eslintrc.js`. */
const eslint = new ESLint({ cwd: backendDir });

describe('apps/backend ESLint wiring', () => {
  it('registers both rulesdir rules as errors for business modules', async () => {
    const config = await eslint.calculateConfigForFile('src/modules/probe/zz.ts');
    assert.deepEqual(config.rules['rulesdir/no-handwritten-pagination-envelope'], ['error']);
    assert.deepEqual(config.rules['rulesdir/no-magic-string-compare'], ['error']);
  });

  it('lints business-module source (the ignore patterns must not swallow it)', async () => {
    assert.equal(await eslint.isPathIgnored('src/modules/probe/zz.ts'), false);
  });

  it('exempts *.spec.ts files', async () => {
    assert.equal(await eslint.isPathIgnored('src/modules/probe/zz.spec.ts'), true);
  });

  it('exempts *.test.ts files next to the source they cover', async () => {
    // P3-2: before this pattern existed, `src/modules/**/foo.test.ts` was linted, so a fixture
    // literal like `{ hasNext }` turned lint red on a file that is not production code.
    assert.equal(await eslint.isPathIgnored('src/modules/probe/zz.test.ts'), true);
  });

  it('still exempts the unit tests and the build output', async () => {
    assert.equal(await eslint.isPathIgnored('dist/main.js'), true);
    assert.equal(await eslint.isPathIgnored('.eslintrc.js'), true);
  });

  it('lints the backend e2e directory instead of silently exempting it (B1001)', async () => {
    // Before B1001 `test/` sat in ignorePatterns, so these 92 files reached no static gate at all
    // (board 88220936). `isPathIgnored` alone would not prove much — resolve the REAL config and
    // check the rule surface it produces, which also proves the file resolves inside a tsconfig
    // project (type-aware lint fails with "not found in any of the provided project(s)" otherwise).
    assert.equal(await eslint.isPathIgnored('test/app.e2e-spec.ts'), false);
    const config = await eslint.calculateConfigForFile('test/app.e2e-spec.ts');
    // Rules that MUST still run on e2e: these are the ones that caught real defects (unused
    // bindings, floating promises, handwritten pagination envelopes).
    assert.deepEqual(config.rules['rulesdir/no-handwritten-pagination-envelope'], ['error']);
    assert.deepEqual(config.rules['@typescript-eslint/no-floating-promises'], ['error']);
    assert.deepEqual(config.rules['@typescript-eslint/no-unused-vars'][0], 'warn');
    // Deliberate test-fixture relaxations (each carries its why in `.eslintrc.js`), plus the
    // exemption B1001 finally made REAL: `no-magic-string-compare: off` never matched
    // `*.e2e-spec.ts` before (that name ends in `-spec.ts`, not `.spec.ts`), which is exactly why 20
    // of them reported the moment the directory left `ignorePatterns`. Pinned here so a future
    // "fix" cannot silently re-break the match set.
    assert.deepEqual(config.rules['@typescript-eslint/no-explicit-any'], ['off']);
    assert.deepEqual(config.rules['rulesdir/no-magic-string-compare'], ['off']);
  });
});
