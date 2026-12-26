type QueryRecord = Record<string, string | string[] | undefined>;

export interface DocBrowseQuery {
  /** Page in the space directory, retained until the reader links back to it. */
  spacePage: number;
  view: 'tree' | 'category';
  folder: string;
  foldersPage: number;
  docsPage: number;
  category: string;
  q: string;
}

const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
const limitedText = (value: string | string[] | undefined, max: number) => (first(value)?.trim() ?? '').slice(0, max);
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isDocRouteId(id: string): boolean {
  return uuidPattern.test(id);
}

export function parseDocPage(value: string | string[] | undefined): number {
  const raw = first(value);
  const page = raw && /^\d+$/.test(raw) ? Number(raw) : 1;
  return Number.isSafeInteger(page) && page > 0 && page <= 1_000_000 ? page : 1;
}

export function parseDocBrowseQuery(params: QueryRecord): DocBrowseQuery {
  return {
    spacePage: parseDocPage(params.spacePage),
    view: first(params.view) === 'category' ? 'category' : 'tree',
    folder: limitedText(params.folder, 1024),
    foldersPage: parseDocPage(params.foldersPage),
    docsPage: parseDocPage(params.docsPage),
    category: limitedText(params.category, 100),
    q: limitedText(params.q, 200),
  };
}

export function getLegacyDocId(params: QueryRecord): string | undefined {
  // Preserve invalid nonempty IDs so the compatibility URL gets the same missing state as a bad path.
  return first(params.doc)?.trim().toLowerCase() || undefined;
}

export function docDirectoryHref(page = 1): string {
  return page > 1 ? `/docs?page=${page}` : '/docs';
}

export function docSpaceHref(spaceId: string, query?: DocBrowseQuery, docId?: string, hash = ''): string {
  const params = new URLSearchParams();
  if (query) {
    if (query.spacePage > 1) params.set('spacePage', String(query.spacePage));
    if (query.view === 'category') params.set('view', query.view);
    if (query.folder) params.set('folder', query.folder);
    if (query.foldersPage > 1) params.set('foldersPage', String(query.foldersPage));
    if (query.docsPage > 1) params.set('docsPage', String(query.docsPage));
    if (query.category) params.set('category', query.category);
    if (query.q) params.set('q', query.q);
  }
  const search = params.toString();
  return '/docs/' + encodeURIComponent(spaceId)
    + (docId ? '/' + encodeURIComponent(docId) : '')
    + (search ? '?' + search : '') + hash;
}

export function docSectionHash(position: number | undefined): string {
  return position === undefined ? '' : `#section-${position}`;
}

/** Equivalent to the old Web's strict POSIX .md resolver. undefined leaves other URL types alone. */
export function resolveMarkdownDocPath(href: string, currentPath: string): string | null | undefined {
  const target = href.split('#')[0];
  if (!target.endsWith('.md')) return undefined;
  const directory = currentPath.slice(0, currentPath.lastIndexOf('/') + 1);
  const segments: string[] = [];
  for (const part of (target.startsWith('/') ? target : directory + target).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!segments.length) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  const resolved = segments.join('/');
  return resolved.startsWith('..') ? null : resolved;
}
