/** Portable paths and per-occurrence links, deliberately small and independent of services. */
import { createHash } from 'node:crypto';
import {
  allocateDocumentEntryPaths,
  assertArchiveEntryPath,
  attachmentEntryPath,
} from './archive-paths';
import { rewriteArchiveLinks, restoreArchiveLinks, type ArchiveLinkContext } from './archive-links';
const SPACE = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEDIA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const docs = [
  { sourceDocId: A, logicalPath: 'guides/start.md', entryPath: 'documents/guides/start.md' },
  { sourceDocId: B, logicalPath: '中文 空格.md', entryPath: 'documents/中文 空格.md' },
];
function context(index = 0): ArchiveLinkContext {
  return {
    document: { ...docs[index], docType: null },
    documents: docs,
    attachments: [{ sourceAttachmentId: MEDIA, entryPath: `attachments/${MEDIA}/图 像.png` }],
    sourceSpaceId: SPACE,
    platformOrigin: 'https://platform.example.com',
  };
}
const target = {
  documentHref: (id: string) => (id === A ? '/docs/target?doc=new-a' : '/docs/target?doc=new-b'),
  attachmentHref: () => '/api/v1/attachments/new-media/content',
};
describe('archive paths and link restoration', () => {
  it('recognizes a separate exact API origin for attachments while document URLs remain Web-origin scoped', () => {
    const original = `[media](http://api.test/api/v1/attachments/${MEDIA}/content) [foreign doc](http://api.test/docs/${SPACE}?doc=${B})`;
    const result = rewriteArchiveLinks(original, {
      ...context(),
      attachmentOrigin: 'http://api.test',
    });
    expect(result.links).toHaveLength(1);
    expect(result.links[0].targetType).toBe('attachment');
    expect(result.unresolved).toEqual([
      { href: `http://api.test/docs/${SPACE}?doc=${B}`, reason: 'external_reference' },
    ]);
  });
  it('readable safe hierarchy separates logical paths from reserved/root/collision names', () => {
    const input = [
      { sourceDocId: A, logicalPath: 'README.md', docType: null },
      { sourceDocId: B, logicalPath: '../CON.md', docType: null },
      { sourceDocId: MEDIA, logicalPath: '../con.md', docType: 'diagram' },
    ];
    const paths = allocateDocumentEntryPaths(input);
    expect(paths.get(A)).toBe('documents/README.md');
    for (const path of paths.values()) expect(() => assertArchiveEntryPath(path)).not.toThrow();
    expect(paths).toEqual(allocateDocumentEntryPaths([...input].reverse()));
    expect(new Set([...paths.values()].map((p) => p.toLowerCase())).size).toBe(3);
    expect(attachmentEntryPath(MEDIA, '../a b.png')).toBe(`attachments/${MEDIA}/.._a b.png`);
  });
  it.each([
    '../x',
    '/x',
    'C:/x',
    'a\\b',
    'a/../b',
    'a//b',
    'a/',
    'a/CON.txt',
    'a/trailing.',
    'a/zero\0',
  ])('rejects unsafe archive entry %j', (entry) => {
    expect(() => assertArchiveEntryPath(entry)).toThrow();
  });
  it('stable collision suffixes cannot collide with a naturally named source document', () => {
    const suffix = createHash('sha256').update(A).digest('hex').slice(0, 16);
    const input = [
      { sourceDocId: A, logicalPath: 'a?.md', docType: null },
      { sourceDocId: B, logicalPath: 'a*.md', docType: null },
      { sourceDocId: MEDIA, logicalPath: `a_~${suffix}.md`, docType: null },
    ];
    const paths = allocateDocumentEntryPaths(input);
    expect(new Set(paths.values()).size).toBe(3);
    expect(paths.get(MEDIA)).toBe(`documents/a_~${suffix}.md`);
    expect(paths).toEqual(allocateDocumentEntryPaths([...input].reverse()));
  });
  it('a source file cannot occupy an archive directory needed by another document', () => {
    const paths = allocateDocumentEntryPaths([
      { sourceDocId: A, logicalPath: 'guide', docType: null },
      { sourceDocId: B, logicalPath: 'guide/start.md', docType: null },
    ]);
    expect(paths.get(A)).not.toBe('documents/guide');
    expect(paths.get(B)).toBe('documents/guide/start.md');
  });
  it('long Unicode names remain portable and keep their extension', () => {
    const paths = allocateDocumentEntryPaths([
      { sourceDocId: A, logicalPath: '中文'.repeat(100) + '.md', docType: null },
    ]);
    expect(paths.get(A)!.endsWith('.md')).toBe(true);
    expect(() => assertArchiveEntryPath(paths.get(A)!)).not.toThrow();
    expect(Buffer.byteLength(paths.get(A)!.split('/')[1])).toBeLessThanOrEqual(255);
  });
  it('escaped labels and plain prose containing ]( are not rewritten as links', () => {
    const url = `/docs/${SPACE}?doc=${B}`;
    const source = String.raw`\[example](${url}) stray](${url})`;
    expect(rewriteArchiveLinks(source, context())).toEqual({
      content: source,
      links: [],
      unresolved: [],
    });
  });
  it('platform UUID and ordinary relative .md resolve to same file but restore each occurrence differently', () => {
    const platform = `/docs/${SPACE}?doc=${B}#章节`;
    const logical = '../中文 空格.md#章节';
    const source = `[平台](${platform}) [路径](<${logical}>) [再次](${platform})`;
    const result = rewriteArchiveLinks(source, context());
    expect(result.links.map((l) => l.style)).toEqual(['platform', 'logical-relative', 'platform']);
    expect(
      result.links.every(
        (l) => l.archiveHref === '../%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC.md#章节',
      ),
    ).toBe(true);
    expect(restoreArchiveLinks(result.content, result.links, target)).toBe(
      `[平台](/docs/target?doc=new-b#章节) [路径](<${logical}>) [再次](/docs/target?doc=new-b#章节)`,
    );
  });
  it('source autolinks export as clickable Markdown links rather than relative pseudo-autolinks', () => {
    const href = `https://platform.example.com/docs/${SPACE}?doc=${B}#section`;
    const result = rewriteArchiveLinks(`<${href}>`, context());
    expect(result.links).toHaveLength(1);
    expect(result.content).toBe(`[${href}](${result.links[0].archiveHref})`);
    expect(result.links[0]).toMatchObject({ sourceSyntax: 'autolink' });
  });
  it('autolink plus following ordinary link restore the original syntax without occurrence drift', () => {
    const href = `https://platform.example.com/docs/${SPACE}?doc=${B}#section`;
    const result = rewriteArchiveLinks(
      `<${href}>\n[after](/docs/${SPACE}?doc=${A}#later)`,
      context(),
    );
    const absoluteTarget = {
      ...target,
      documentHref: (id: string) => 'https://target.example.com' + target.documentHref(id),
    };
    expect(restoreArchiveLinks(result.content, result.links, absoluteTarget)).toBe(
      '<https://target.example.com/docs/target?doc=new-b#section>\n[after](https://target.example.com/docs/target?doc=new-a#later)',
    );
    expect(result.links).toHaveLength(2);
    expect(result.links[1]).not.toHaveProperty('sourceSyntax');
  });
  it('autolink restoration rejects a relative target instead of guessing the source host', () => {
    const href = `https://platform.example.com/docs/${SPACE}?doc=${B}`;
    const result = rewriteArchiveLinks(`<${href}>`, context());
    expect(() => restoreArchiveLinks(result.content, result.links, target)).toThrow(
      'Autolink target mapping must provide an absolute HTTP(S) URL.',
    );
  });
  it.each([null, 'diagram'])(
    'collision suffix and final diagram extension fit 255-byte basename (type=%s)',
    (docType) => {
      const input = [
        { sourceDocId: A, logicalPath: 'a'.repeat(237) + '.md', docType },
        { sourceDocId: B, logicalPath: 'A'.repeat(237) + '.md', docType },
      ];
      const paths = allocateDocumentEntryPaths(input);
      expect(new Set([...paths.values()].map((path) => path.toLowerCase())).size).toBe(2);
      for (const path of paths.values()) {
        expect(Buffer.byteLength(path.split('/').at(-1)!)).toBeLessThanOrEqual(255);
        expect(path.endsWith(docType === 'diagram' ? '.json' : '.md')).toBe(true);
        expect(() => assertArchiveEntryPath(path)).not.toThrow();
      }
      expect(input[0].logicalPath).toBe('a'.repeat(237) + '.md');
      expect(paths).toEqual(allocateDocumentEntryPaths([...input].reverse()));
    },
  );
  it('same-origin URLs and attachment query/anchors restore through complete ID maps', () => {
    const source = `![img](https://platform.example.com/api/v1/attachments/${MEDIA}/content?download=1#preview) [doc](https://platform.example.com/docs/${SPACE}?doc=${B}#section)`;
    const result = rewriteArchiveLinks(source, context());
    expect(result.links).toHaveLength(2);
    expect(restoreArchiveLinks(result.content, result.links, target)).toBe(
      '![img](/api/v1/attachments/new-media/content?download=1#preview) [doc](/docs/target?doc=new-b#section)',
    );
  });
  it('external host resembling platform and unavailable internal target remain visible/unfetched', () => {
    const source = `[external](https://other.example.com/docs/${SPACE}?doc=${B}) [missing](/docs/${SPACE}?doc=dddddddd-dddd-4ddd-8ddd-dddddddddddd)`;
    const result = rewriteArchiveLinks(source, context());
    expect(result.content).toBe(source);
    expect(result.links).toEqual([]);
    expect(result.unresolved.map((r) => r.reason)).toEqual([
      'external_reference',
      'target_not_in_archive',
    ]);
  });
  it('forward and circular links use a complete map without placeholder document writes', () => {
    const first = rewriteArchiveLinks(`[B](/docs/${SPACE}?doc=${B})`, context(0));
    const second = rewriteArchiveLinks(`[A](/docs/${SPACE}?doc=${A})`, context(1));
    expect(restoreArchiveLinks(first.content, first.links, target)).toBe(
      '[B](/docs/target?doc=new-b)',
    );
    expect(restoreArchiveLinks(second.content, second.links, target)).toBe(
      '[A](/docs/target?doc=new-a)',
    );
  });
  it('fences/code spans stay literal; reference definitions and HTML preserve independent occurrences', () => {
    const url = `/docs/${SPACE}?doc=${B}`;
    const source =
      '`[example](' +
      url +
      ')`\n```md\n[example](' +
      url +
      ')\n```\n[ref][r]\n[r]: ' +
      url +
      '\n<a href="' +
      url +
      '">go</a>';
    const result = rewriteArchiveLinks(source, context());
    expect(result.links).toHaveLength(2);
    const restored = restoreArchiveLinks(result.content, result.links, target);
    expect(restored).toContain('`[example](' + url + ')`');
    expect(restored).toContain('[r]: /docs/target?doc=new-b');
    expect(restored).toContain('<a href="/docs/target?doc=new-b">');
  });
  it('diagram IR is transferred as JSON bytes, not interpreted as Markdown', () => {
    const content = JSON.stringify({ label: `[link](/docs/${SPACE}?doc=${B})` });
    const result = rewriteArchiveLinks(content, {
      ...context(),
      document: { ...context().document, docType: 'diagram' },
    });
    expect(result).toEqual({ content, links: [], unresolved: [] });
    expect(restoreArchiveLinks(content, [], target, 'diagram')).toBe(content);
  });
  it('changed archive occurrence or incomplete target mapping fails rather than guessing from filename', () => {
    const result = rewriteArchiveLinks(`[B](/docs/${SPACE}?doc=${B})`, context());
    expect(() => restoreArchiveLinks('[changed](other.md)', result.links, target)).toThrow();
    expect(() =>
      restoreArchiveLinks(result.content, result.links, {
        ...target,
        documentHref: () => undefined,
      }),
    ).toThrow();
  });
});
