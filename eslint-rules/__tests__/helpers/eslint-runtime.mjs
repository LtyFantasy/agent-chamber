/**
 * ESLint 8 runtime resolution shared by the `eslint-rules/` regression suites (B0904).
 *
 * Why a resolver instead of a bare `require('eslint')`: the rules live at the monorepo root
 * (`eslint-rules/`) while the lint toolchain is a devDependency of the workspace packages
 * (`apps/backend`). pnpm publicly hoists `*eslint*` to the root `node_modules`,
 * so a plain require normally resolves; the explicit workspace candidates keep the suite runnable
 * when that hoisting changes. Nothing is installed here — a missing runtime is a hard failure with
 * the fix spelled out, because a silently skipped rule suite is the exact failure mode (a guard
 * that stops guarding) this suite exists to prevent.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** Monorepo root (`eslint-rules/` sits here); this file is three levels below it. */
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Workspaces that own the lint toolchain; consulted only when root hoisting does not expose it. */
const workspaceDirs = ['apps/backend', 'apps/web'].map((relative) => join(repoRoot, relative));

/**
 * Resolve one module id, root hoisting first and the owning workspaces second.
 *
 * @param {string} request module id, e.g. `eslint`
 * @returns {string|null} absolute path of the entry file, or null when no candidate resolves
 */
function tryResolve(request) {
  for (const paths of [undefined, workspaceDirs]) {
    try {
      return paths ? require.resolve(request, { paths }) : require.resolve(request);
    } catch {
      // Candidate missed; fall through to the next resolution root.
    }
  }
  return null;
}

/**
 * Resolve a module id or fail loudly with the reason and the fix.
 *
 * @param {string} request module id, e.g. `@typescript-eslint/parser`
 * @returns {string} absolute path of the entry file
 */
export function requirePackage(request) {
  const resolved = tryResolve(request);
  if (resolved === null) {
    throw new Error(
      `Cannot resolve "${request}" from ${repoRoot}. The lint toolchain is a devDependency of ` +
        'apps/backend; run `pnpm install --frozen-lockfile` at the monorepo root first.',
    );
  }
  return resolved;
}

/** `eslint@8` entry. RuleTester's 8.x API (`parserOptions`), not the v9 `languageOptions` shape. */
const eslint = require(requirePackage('eslint'));

/** ESLint's official rule test harness; the suites plug `node:test` in as its describe/it pair. */
export const RuleTester = eslint.RuleTester;

/** Bare linter, for the message-text and configuration assertions RuleTester cannot express. */
export const Linter = eslint.Linter;

/** Config-aware API: `isPathIgnored` proves the workspace config actually exempts test files. */
export const ESLint = eslint.ESLint;

/** `@typescript-eslint/parser` entry — required for the TypeScript-only signatures under test. */
export const typescriptParserPath = requirePackage('@typescript-eslint/parser');

/**
 * Filename inside the pagination rule's scope (`**\/src/modules/**`), so its visitor is registered.
 *
 * @param {string} basename file name, e.g. `probe.ts`
 * @returns {string} absolute path inside the business-module layer
 */
export function modulesFile(basename) {
  return join(repoRoot, 'apps/backend/src/modules/probe', basename);
}

/**
 * Filename outside the pagination rule's scope — the helper/DTO layer that owns the shape.
 *
 * @param {string} basename file name, e.g. `pagination.ts`
 * @returns {string} absolute path outside the business-module layer
 */
export function utilsFile(basename) {
  return join(repoRoot, 'apps/backend/src/common/utils', basename);
}
