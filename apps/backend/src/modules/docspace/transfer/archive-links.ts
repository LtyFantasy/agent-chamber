/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace ZIP transfer foundations
 * =============================================================================
 * [功能概念] Bounded portable archives and durable private artifacts, without business mutations.
 * [代码职责] Own per-occurrence Markdown href rewriting/restoration; bypass diagram IR.
 * [权威文档] DocSpace plans/docspace-unified-zip.md §1/§2/§5;
 *   docs/modules/docspace-transfer.md (DocSpace 大空间导入导出, 2fbe45ee-f019-4240-b148-d0620118e2a3).
 * [关键不变量] No whole-archive Buffer; source revisions and file checksums are different identities.
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与当前归档/文件存储/链接消费者的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复先核根因、影响面与风险匹配测试，再验证实际结果
 * =============================================================================
 */
import type { DocSpaceArchiveLink } from '@agent-chamber/shared';
import { resolveHrefToDocPath } from '../link-health';
import { relativeArchiveHref } from './archive-paths';
import { DocTransferError } from './transfer-error';

/** Exact href span in one document; offsets are JS string indices, never byte revisions. */
interface HrefSpan {
  /** Start index. */ start: number;
  /** Exclusive end. */ end: number;
  /** Exact href. */ href: string;
  /** Complete source autolink or Markdown link token, used only for symmetric autolink conversion. */
  wrapperStart?: number;
  /** Exclusive token end. */
  wrapperEnd?: number;
  /** Only lexical source autolinks receive a manifest syntax marker. */
  sourceSyntax?: 'autolink';
}
/** Source index supplied before writing any document, so circular/forward references need no placeholders. */
export interface ArchiveLinkContext {
  /** Current source document metadata. */
  document: { sourceDocId: string; logicalPath: string; entryPath: string; docType: string | null };
  /** Complete included source document index. */
  documents: ReadonlyArray<{ sourceDocId: string; logicalPath: string; entryPath: string }>;
  /** Complete included source attachment index. */
  attachments: ReadonlyArray<{ sourceAttachmentId: string; entryPath: string }>;
  /** Space in platform /docs/<space>?doc=<id> URLs. */
  sourceSpaceId: string;
  /** Optional exact platform origin; other absolute origins remain external. */
  platformOrigin?: string;
  /** Optional separate API origin for actual attachment URLs; never grants document-host equivalence. */
  attachmentOrigin?: string;
  /** Historical JSON paired included attachments by UUID across absolute hosts; never enable for new ZIP export. */
  legacyAttachmentOrigins?: boolean;
}
/** One file's archive text and exact restoration instructions. */
export interface ArchiveLinkRewriteResult {
  /** Rewritten content, or unchanged diagram IR JSON. */
  content: string;
  /** Per-occurrence links for the manifest. */
  links: DocSpaceArchiveLink[];
  /** Unchanged external/missing references for explicit manifest reporting; never fetched. */
  unresolved: Array<{ href: string; reason: string }>;
}
/** Ranges of fenced/inline code; avoids treating examples as actionable links without copying the file. */
function codeRanges(content: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let fence: { marker: string; length: number; start: number } | undefined;
  const lines = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm;
  for (const match of content.matchAll(lines)) {
    const start = match.index!;
    if (!fence) fence = { marker: match[1][0], length: match[1].length, start };
    else if (match[1][0] === fence.marker && match[1].length >= fence.length && !match[2].trim()) {
      ranges.push({ start: fence.start, end: match.index! + match[0].length });
      fence = undefined;
    }
  }
  if (fence) ranges.push({ start: fence.start, end: content.length });
  const ticks = /`+/g;
  let opening: { start: number; length: number } | undefined;
  let rangeCursor = 0;
  for (const match of content.matchAll(ticks)) {
    while (ranges[rangeCursor] && ranges[rangeCursor].end <= match.index!) rangeCursor++;
    if (ranges[rangeCursor] && ranges[rangeCursor].start <= match.index!) continue;
    let escapes = 0;
    for (let i = match.index! - 1; i >= 0 && content[i] === '\\'; i--) escapes++;
    if (!opening && escapes % 2) continue;
    if (!opening) opening = { start: match.index!, length: match[0].length };
    else if (opening.length === match[0].length) {
      ranges.push({ start: opening.start, end: match.index! + match[0].length });
      opening = undefined;
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}
/** Recognize Markdown destinations, reference definitions, autolinks and quoted HTML href/src; preserve delimiters. */
function hrefSpans(content: string): HrefSpan[] {
  const spans: HrefSpan[] = [];
  const ranges = codeRanges(content);
  const add = (
    start: number,
    end: number,
    wrapperStart?: number,
    wrapperEnd?: number,
    sourceSyntax?: 'autolink',
  ) => {
    if (end > start)
      spans.push({
        start,
        end,
        href: content.slice(start, end),
        wrapperStart,
        wrapperEnd,
        sourceSyntax,
      });
  };
  const labels: number[] = [];
  let codeCursor = 0;
  /** Only actual unescaped link labels introduce destinations; prose containing ]( is literal. */
  const escaped = (index: number) => {
    let count = 0;
    for (let j = index - 1; j >= 0 && content[j] === '\\'; j--) count++;
    return count % 2 === 1;
  };
  for (let i = 0; i < content.length - 1; i++) {
    while (ranges[codeCursor] && ranges[codeCursor].end <= i) codeCursor++;
    if (ranges[codeCursor] && ranges[codeCursor].start <= i) {
      i = ranges[codeCursor].end - 1;
      continue;
    }
    if (content[i] === '[' && !escaped(i)) {
      labels.push(i);
      continue;
    }
    if (content[i] !== ']' || escaped(i) || labels.length === 0) continue;
    const labelStart = labels.pop()!;
    if (content[i + 1] !== '(') continue;
    let start = i + 2;
    while (/\s/.test(content[start] ?? '') && start < content.length) start++;
    if (content[start] === '<') {
      const end = content.indexOf('>', start + 1);
      if (end >= 0) {
        add(start + 1, end, labelStart, content[end + 1] === ')' ? end + 2 : undefined);
        i = end;
      }
      continue;
    }
    let depth = 0;
    let end = start;
    for (; end < content.length; end++) {
      const char = content[end];
      if (char === '\\') {
        end++;
        continue;
      }
      if (char === '(') depth++;
      if (char === ')') {
        if (depth === 0) break;
        depth--;
      }
      if ((char === '\n' || char === '\r') && depth === 0) break;
      if (/\s/.test(char) && depth === 0 && /^\s+['"]/.test(content.slice(end, end + 10))) break;
    }
    let trimmedEnd = end;
    while (trimmedEnd > start && /\s/.test(content[trimmedEnd - 1])) trimmedEnd--;
    if (end < content.length)
      add(start, trimmedEnd, labelStart, content[end] === ')' ? end + 1 : undefined);
    i = end;
  }
  const definitions = /^[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*(?:<([^>\r\n]+)>|(\S+))/gm;
  for (const match of content.matchAll(definitions)) {
    const href = match[1] ?? match[2];
    const start = match.index! + match[0].indexOf(href, match[0].indexOf(':') + 1);
    add(start, start + href.length);
  }
  for (const match of content.matchAll(
    /<((?:https?:\/\/|\/docs\/|\/api\/v1\/attachments\/)[^<>\r\n]+)>/gi,
  ))
    add(
      match.index! + 1,
      match.index! + 1 + match[1].length,
      match.index!,
      match.index! + match[0].length,
      'autolink',
    );
  for (const tag of content.matchAll(/<(?:a|img|source)\b[^>]*>/gi)) {
    for (const attr of tag[0].matchAll(/\b(?:href|src)\s*=\s*(["'])(.*?)\1/gi)) {
      const offset = attr[0].indexOf(attr[1]) + 1;
      add(tag.index! + attr.index! + offset, tag.index! + attr.index! + offset + attr[2].length);
    }
  }
  const sorted = spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let previousEnd = -1;
  let range = 0;
  return sorted.filter((span) => {
    while (ranges[range] && ranges[range].end <= span.start) range++;
    if ((ranges[range] && ranges[range].start < span.end) || span.start < previousEnd) return false;
    previousEnd = span.end;
    return true;
  });
}
/** Replace spans in source order without cascading one replacement into another. */
function replaceSpans(
  content: string,
  spans: HrefSpan[],
  replacements: ReadonlyMap<number, string>,
  wholeTokens: ReadonlySet<number> = new Set(),
): string {
  let cursor = 0;
  const pieces: string[] = [];
  spans.forEach((span, index) => {
    const replacement = replacements.get(index);
    if (replacement === undefined) return;
    const start = wholeTokens.has(index) ? span.wrapperStart! : span.start;
    const end = wholeTokens.has(index) ? span.wrapperEnd! : span.end;
    pieces.push(content.slice(cursor, start), replacement);
    cursor = end;
  });
  pieces.push(content.slice(cursor));
  return pieces.join('');
}
/** Escape only label punctuation that could create nested destinations or code spans. */
function autolinkLabel(href: string): string {
  return Array.from(href)
    .map((char) => (['\\', '[', ']', '`'].includes(char) ? '\\' + char : char))
    .join('');
}
/** Convert only included same-platform targets; external URLs and missing targets remain visible. */
export function rewriteArchiveLinks(
  content: string,
  context: ArchiveLinkContext,
): ArchiveLinkRewriteResult {
  if (context.document.docType === 'diagram') return { content, links: [], unresolved: [] };
  const docs = new Map(context.documents.map((doc) => [doc.sourceDocId.toLowerCase(), doc]));
  const logical = new Map(context.documents.map((doc) => [doc.logicalPath, doc]));
  const attachments = new Map(
    context.attachments.map((file) => [file.sourceAttachmentId.toLowerCase(), file]),
  );
  const links: DocSpaceArchiveLink[] = [];
  const unresolved: ArchiveLinkRewriteResult['unresolved'] = [];
  const spans = hrefSpans(content);
  const replacements = new Map<number, string>();
  const wholeTokens = new Set<number>();
  spans.forEach((span, occurrence) => {
    const href = span.href;
    const anchorAt = href.indexOf('#');
    const anchor = anchorAt < 0 ? '' : href.slice(anchorAt);
    const beforeAnchor = anchorAt < 0 ? href : href.slice(0, anchorAt);
    if (!beforeAnchor || /^(?:mailto:|data:|javascript:)/i.test(href)) return;
    const absolute = /^(?:https?:)?\/\//i.test(href);
    let url: URL;
    try {
      url = new URL(href, 'https://archive.invalid');
    } catch {
      return;
    }
    if (
      absolute &&
      !(
        context.legacyAttachmentOrigins &&
        /^\/api\/v1\/attachments\/([a-f0-9-]{36})\/content$/i.test(url.pathname) &&
        attachments.has(url.pathname.split('/')[4].toLowerCase())
      ) &&
      (!context.platformOrigin ||
        url.origin !==
          new URL(
            /^\/api\/v1\/attachments\//i.test(url.pathname)
              ? context.attachmentOrigin || context.platformOrigin
              : context.platformOrigin,
          ).origin)
    ) {
      unresolved.push({ href, reason: 'external_reference' });
      return;
    }
    let targetType: DocSpaceArchiveLink['targetType'] = 'document';
    let style: DocSpaceArchiveLink['style'] = 'platform';
    let sourceTargetId: string | undefined;
    let targetEntry: string | undefined;
    const platformDoc = url.pathname.match(/^\/docs\/([^/]+)$/);
    const attachment = url.pathname.match(/^\/api\/v1\/attachments\/([a-f0-9-]{36})\/content$/i);
    if (platformDoc && url.searchParams.has('doc')) {
      const id = url.searchParams.get('doc')!.toLowerCase();
      const target =
        platformDoc[1].toLowerCase() === context.sourceSpaceId.toLowerCase()
          ? docs.get(id)
          : undefined;
      sourceTargetId = target?.sourceDocId;
      targetEntry = target?.entryPath;
    } else if (attachment) {
      const target = attachments.get(attachment[1].toLowerCase());
      targetType = 'attachment';
      sourceTargetId = target?.sourceAttachmentId;
      targetEntry = target?.entryPath;
    } else if (!absolute) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(beforeAnchor);
      } catch {
        return;
      }
      const path = resolveHrefToDocPath(decoded, context.document.logicalPath);
      const target = path ? logical.get(path) : undefined;
      if (!path) return;
      style = 'logical-relative';
      sourceTargetId = target?.sourceDocId;
      targetEntry = target?.entryPath;
    } else {
      unresolved.push({ href, reason: 'external_reference' });
      return;
    }
    if (!sourceTargetId || !targetEntry) {
      unresolved.push({ href, reason: 'target_not_in_archive' });
      return;
    }
    const archiveHref = relativeArchiveHref(context.document.entryPath, targetEntry, anchor);
    links.push({
      occurrence,
      originalHref: href,
      archiveHref,
      targetType,
      sourceTargetId,
      style,
      anchor,
      ...(span.sourceSyntax === 'autolink' ? { sourceSyntax: 'autolink' as const } : {}),
    });
    if (span.sourceSyntax === 'autolink') {
      replacements.set(occurrence, `[${autolinkLabel(href)}](${archiveHref})`);
      wholeTokens.add(occurrence);
    } else replacements.set(occurrence, archiveHref);
  });
  return { content: replaceSpans(content, spans, replacements, wholeTokens), links, unresolved };
}
/** Import uses the complete preallocated mapping once; it never guesses a target UUID from a filename. */
export function restoreArchiveLinks(
  content: string,
  links: ReadonlyArray<DocSpaceArchiveLink>,
  target: {
    /** Canonical target document URL by source ID; source autolinks require absolute HTTP(S). */ documentHref: (
      sourceId: string,
    ) => string | undefined;
    /** Canonical target attachment URL by source ID; source autolinks require absolute HTTP(S). */ attachmentHref: (
      sourceId: string,
    ) => string | undefined;
  },
  docType: string | null = null,
): string {
  if (docType === 'diagram') {
    if (links.length)
      throw new DocTransferError(
        'invalid_archive',
        'Diagram IR cannot contain Markdown rewrite instructions.',
      );
    return content;
  }
  const spans = hrefSpans(content);
  const replacements = new Map<number, string>();
  const wholeTokens = new Set<number>();
  for (const link of links) {
    if (
      !spans[link.occurrence] ||
      spans[link.occurrence].href !== link.archiveHref ||
      replacements.has(link.occurrence)
    )
      throw new DocTransferError(
        'invalid_archive',
        'Archive href occurrence does not match its manifest.',
      );
    if (link.style === 'logical-relative') {
      replacements.set(link.occurrence, link.originalHref);
      continue;
    }
    let href = (link.targetType === 'document' ? target.documentHref : target.attachmentHref)(
      link.sourceTargetId,
    );
    if (!href)
      throw new DocTransferError('invalid_archive', 'Archive link target mapping is incomplete.');
    if (link.sourceSyntax === 'autolink') {
      let absolute: URL;
      try {
        absolute = new URL(href);
      } catch {
        throw new DocTransferError(
          'invalid_archive',
          'Autolink target mapping must provide an absolute HTTP(S) URL.',
        );
      }
      if (!['http:', 'https:'].includes(absolute.protocol))
        throw new DocTransferError(
          'invalid_archive',
          'Autolink target mapping must provide an absolute HTTP(S) URL.',
        );
      href = absolute.href;
      const span = spans[link.occurrence];
      if (
        span.wrapperStart === undefined ||
        span.wrapperEnd === undefined ||
        content.slice(span.wrapperStart, span.wrapperEnd) !==
          `[${autolinkLabel(link.originalHref)}](${link.archiveHref})`
      )
        throw new DocTransferError(
          'invalid_archive',
          'Archive autolink wrapper does not match its manifest.',
        );
      wholeTokens.add(link.occurrence);
    }
    const original = new URL(link.originalHref, 'https://archive.invalid');
    if (link.targetType === 'document') original.searchParams.delete('doc');
    const extraQuery = original.searchParams.toString();
    if (extraQuery) href += (href.includes('?') ? '&' : '?') + extraQuery;
    replacements.set(
      link.occurrence,
      link.sourceSyntax === 'autolink' ? `<${href}${link.anchor}>` : href + link.anchor,
    );
  }
  return replaceSpans(content, spans, replacements, wholeTokens);
}
