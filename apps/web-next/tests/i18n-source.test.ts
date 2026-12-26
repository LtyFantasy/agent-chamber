/** @jest-environment node */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

it('keeps UI copy in the catalogs and leaves the native installer commands intact', () => {
  const root = join(process.cwd(), 'src');
  const unexpected: string[] = [];
  for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const path = join(root, name);
    const file = relative(root, path).split(sep).join('/');
    if (!/\.tsx?$/.test(file) || file === 'i18n/locale.ts' || file === 'scenes/remote/connector-install.ts') continue;
    const source = ts.createSourceFile(file, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      // TypeScript separates comments and template expressions from the displayed literals.
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
        const text = node.text.trim();
        if (!/[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return;
        if (file === 'scenes/remote/AccessDialog.tsx' && text.startsWith('--name ')) return;
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        unexpected.push(file + ':' + (line + 1));
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(unexpected).toEqual([]);
});
