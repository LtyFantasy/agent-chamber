'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Docs 安全 Markdown、章节位置与 hash 定位。
 * [代码职责] 映射 outline position 到真实标题，处理有效/失效 hash，并保留受控文档链接导航。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —「Web Next Docs：文档空间目录、搜索与阅读」。
 * [关键不变量] 有效 section/slug 保留滚动与 programmatic focus；失效 section-N 或 container 目标聚焦文档标题；
 *            空 hash/有效切换清除 stale 提示；不得停在 body 或把不可信路径当站内 href；
 *            编辑预览与阅读器共用安全 Markdown 边界。
 * [关联代码] src/scenes/docs/DocReader.tsx — 标题与提示；src/lib/docs-routes.ts — hash 生成；
 *           tests/docspace.test.tsx、docspace-markdown.test.tsx — 定位与安全回归。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type RefObject,
} from 'react';
import { type DocDetail } from '@agent-chamber/shared';
import { type Components } from 'react-markdown';
import { useAuth } from '../../components/auth/AuthProvider';
import { MarkdownContent, safeMarkdownHref } from '../../components/MarkdownContent';
import { findSpaceDocumentByPath } from '../../lib/docs-api';
import {
  docSpaceHref,
  isDocRouteId,
  resolveMarkdownDocPath,
  type DocBrowseQuery,
} from '../../lib/docs-routes';
import { withAuthRetry } from '../../lib/auth-retry';
import { useToast } from '../../ui';
import type { DocNavigationGuard } from './DocEditor';

function normalizeHeading(value: string) {
  return value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
}

function headingSlug(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

function readFragment() {
  try {
    return decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return window.location.hash.slice(1);
  }
}

/** Find the actual heading for each outline position. Continuation chunks share the preceding heading. */
export function useDocSections(
  body: RefObject<HTMLDivElement | null>,
  title: RefObject<HTMLHeadingElement | null>,
  doc: DocDetail,
  content: string,
  flags: ReadonlyMap<number, boolean> | null,
  onOutline: (positions: Set<number>) => void,
  onHashResolved?: (staleSection: boolean) => void,
) {
  useLayoutEffect(() => {
    const container = body.current;
    if (!container || !flags) return;
    const headings = Array.from(
      container.querySelectorAll<HTMLElement>(':scope > :is(h1,h2,h3,h4,h5,h6)'),
    );
    const positions = new Map<string, HTMLElement>();
    const slugCounts = new Map<string, number>();
    const outlinePositions = new Set<number>();
    for (const heading of headings) {
      const slug = headingSlug(heading.textContent ?? '');
      if (!slug) continue;
      const count = slugCounts.get(slug) ?? 0;
      slugCounts.set(slug, count + 1);
      heading.id = count ? `${slug}-${count}` : slug;
    }

    let cursor = 0;
    let previous = container as HTMLElement;
    let previousPath: string | null | undefined;
    for (const section of doc.sections ?? []) {
      const name = normalizeHeading(section.heading ?? '');
      const continuation = flags.get(section.position);
      let target = previous;
      if (
        section.position === 0 &&
        title.current &&
        (section.headingText ?? section.heading) === doc.title
      ) {
        target = title.current;
      } else if (section.headingLevel > 0 && name && continuation !== true) {
        const index = headings.findIndex(
          (heading, index) =>
            index >= cursor &&
            Number(heading.tagName.slice(1)) === section.headingLevel &&
            normalizeHeading(heading.textContent ?? '') === name,
        );
        if (
          index >= 0 &&
          (continuation === false || index === cursor || section.headingPath !== previousPath)
        ) {
          target = headings[index];
          cursor = index + 1;
        }
      }
      const id = `section-${section.position}`;
      positions.set(id, target);
      if (!target.dataset.docPosition) {
        if (name && target !== container) outlinePositions.add(section.position);
        target.dataset.docPosition = id;
        // Reserve the shareable position ID and keep native Markdown slug anchors in the lookup.
        if (target.id) target.dataset.docSlug = target.id;
        target.id = id;
      }
      previous = target;
      previousPath = section.headingPath;
    }

    onOutline(outlinePositions);

    const jump = () => {
      const fragment = readFragment();
      if (!fragment) {
        onHashResolved?.(false);
        return;
      }
      const target =
        positions.get(fragment) ??
        headings.find((heading) => heading.id === fragment || heading.dataset.docSlug === fragment);
      const staleSection = !target && /^section-\d+$/.test(fragment);
      const destination = staleSection || target === container ? title.current : target;
      destination?.scrollIntoView?.({ block: 'start' });
      if (destination && destination !== container) {
        destination.tabIndex = -1;
        destination.focus({ preventScroll: true });
      }
      onHashResolved?.(staleSection);
    };

    if (window.location.hash) jump();
    window.addEventListener('hashchange', jump);
    return () => {
      window.removeEventListener('hashchange', jump);
      positions.forEach((node) => {
        if (!node.dataset.docPosition) return;
        node.id = node.dataset.docSlug ?? '';
        delete node.dataset.docPosition;
        delete node.dataset.docSlug;
      });
    };
  }, [body, title, doc, content, flags, onOutline, onHashResolved]);
}

function isPlainClick(event: MouseEvent<HTMLAnchorElement>) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function DocMarkdown({
  content,
  doc,
  query,
  bodyRef,
  guard,
}: {
  content: string;
  doc?: DocDetail;
  query: DocBrowseQuery;
  bodyRef?: RefObject<HTMLDivElement | null>;
  /** Relative links resolve to a real document only after the workspace permits leaving the draft. */
  guard?: DocNavigationGuard;
}) {
  const tr = useUiText();
  const router = useRouter();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const linkRequest = useRef<AbortController | null>(null);
  const pathCache = useRef(new Map<string, string | null>());

  useEffect(() => () => linkRequest.current?.abort(), [doc, query]);

  const relativeLink = useCallback(
    async (path: string | null, hash: string) => {
      if (!doc) return;
      linkRequest.current?.abort();
      if (!path) {
        toast(tr('docs.linkUnavailable'), 'error');
        return;
      }
      const controller = new AbortController();
      linkRequest.current = controller;
      const { signal } = controller;
      try {
        let id = pathCache.current.get(path);
        if (id === undefined) {
          const target = await withAuthRetry(
            { getAccessToken, refreshAccessToken },
            (token) => findSpaceDocumentByPath(doc.spaceId, path, token, signal),
            signal,
          );
          if (signal.aborted) return;
          id = target?.id ?? null;
          pathCache.current.set(path, id);
        }
        if (!id) {
          toast(tr('docs.linkTargetMissing'), 'error');
        } else if (id === doc.id && hash) {
          window.location.hash = hash;
        } else {
          const href = docSpaceHref(doc.spaceId, query, id, hash);
          // Resolve while this component is still mounted; only the final synchronous navigation may discard a draft.
          if (guard) guard(() => router.push(href, { scroll: false }));
          else router.push(href, { scroll: false });
        }
      } catch {
        if (!signal.aborted) toast(tr('docs.linkReadFailed'), 'error');
      }
    },
    [tr, doc, getAccessToken, guard, query, refreshAccessToken, router, toast],
  );

  const components = useMemo<Components>(
    () => ({
      // Common Markdown owns safe images/tables/code; this scene overrides only links.
      a: ({ href, children, title, ...attrs }) => {
        const safeHref = safeMarkdownHref(href);
        if (!safeHref) return <span>{children}</span>;
        href = safeHref;
        // Preserve GFM's same-page footnote attributes and Markdown's normal URL sanitization.
        const other = {
          title,
          id: attrs.id,
          'aria-label': attrs['aria-label'],
          'aria-describedby': attrs['aria-describedby'],
        };
        if (/^(?:https?:\/\/|mailto:|\/\/)/i.test(href))
          return (
            <a {...other} href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          );

        const hashIndex = href.indexOf('#');
        const hash = hashIndex >= 0 ? href.slice(hashIndex) : '';
        const platform =
          /^\/docs\/([a-f0-9-]{36})(?:\/([a-f0-9-]{36}))?(?:\?([^#]*))?(?:#.*)?$/i.exec(href);
        if (platform) {
          const id = platform[2] || new URLSearchParams(platform[3]).get('doc');
          if (isDocRouteId(platform[1]) && id && isDocRouteId(id)) {
            const spaceId = platform[1].toLowerCase();
            const docId = id.toLowerCase();
            if (spaceId === doc?.spaceId && docId === doc.id && hash)
              return (
                <a {...other} href={hash}>
                  {children}
                </a>
              );
            return (
              <Link
                {...other}
                href={docSpaceHref(
                  spaceId,
                  spaceId === doc?.spaceId ? query : undefined,
                  docId,
                  hash,
                )}
                scroll={false}
              >
                {children}
              </Link>
            );
          }
        }

        const path = doc ? resolveMarkdownDocPath(href, doc.path) : undefined;
        if (path !== undefined)
          return (
            <a
              {...other}
              href={href}
              data-doc-guard-handled="true"
              onClick={(event) => {
                if (!isPlainClick(event)) return;
                event.preventDefault();
                // Lookup and not-found feedback stay in this mounted component; relativeLink guards only the final push.
                void relativeLink(path, hash);
              }}
            >
              {children}
            </a>
          );
        return (
          <a {...other} href={href}>
            {children}
          </a>
        );
      },
    }),
    [doc, query, relativeLink, guard],
  );

  return (
    <MarkdownContent
      content={content}
      components={components}
      bodyRef={bodyRef}
      externalImages="allow"
    />
  );
}
