'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Web Next 文档阅读区：标题/正文、full Markdown 复制与受权限/native 类型门控的编辑入口。
 *
 * [代码职责]
 *   - 独立读取正文或图快照；复制每次拉 fresh full 并等待剪贴板；编辑只替换工作区正文。
 *
 * [权威文档]
 *   - 主文档: DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — 「Web Next Docs：文档空间目录、搜索与阅读」
 *
 * [关键不变量]
 *   - 标题、摘要、标签与更新时间的文字不因窄屏而隐藏或截断。
 *   - 标题窄屏用 text-title、sm 起回到 text-heading，不新增字号 Token。
 *   - bodyRef / useDocSections 与章节锚点行为不受版式收紧影响。
 *   - 失效 section-N hash 聚焦文档标题并提示段落可能更新；有效锚点保留原滚动聚焦。
 *   - diagram 不显示复制/编辑；git:* 可复制但只读；revision 刷新所有已挂载读面。
 *
 * [关联代码]
 *   - apps/web-next/src/scenes/docs/DocSpaceScene.tsx — 窄屏紧凑空间上下文与阅读区摆放
 *   - apps/web-next/tests/docspace.test.tsx、docspace-editor.test.tsx、docspace-markdown.test.tsx — 阅读、写入与真实 Markdown 回归
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { DOC_TYPE_DIAGRAM, type DocDetail } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  readDiagramSnapshot,
  readDocContent,
  readDocContinuationFlags,
  readFullDocContent,
} from '../../lib/docs-api';
import { type DocBrowseQuery } from '../../lib/docs-routes';
import { useUiLocale } from '../../i18n/client';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Drawer, ErrorState, Skeleton, Tag, useToast } from '../../ui';
import type { DocNavigationGuard } from './DocEditor';
import { DocDate } from './docs-display';
import { DocMarkdown, useDocSections } from './DocMarkdown';
import { DocInformation } from './DocInformation';

/** Preserve the original snapshot's standalone policy inside the sandboxed, opaque-origin srcDoc. */
const embedHeaders = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:">
  <script>(function () {
    var match = window.matchMedia.bind(window);
    window.matchMedia = function (query) {
      if (query !== '(prefers-color-scheme: light)') return match(query);
      return { media: query, matches: true, addEventListener: function () {}, removeEventListener: function () {}, addListener: function () {}, removeListener: function () {} };
    };
    document.documentElement.setAttribute('data-embed', 'true');
  })();</script>
  <style>
    html[data-embed="true"] body .toolbar { display: flex !important }
    html[data-embed="true"] #btn-present { display: none !important }
    html[data-embed="true"] body .diagram-nav { display: inline-flex !important }
    html[data-embed="true"] body .diagram-nav > button:not([data-view]) { display: none !important }
  </style>`;

function DiagramBody({ title, html }: { title: string; html: string }) {
  const head = /<head(?:\s[^>]*)?>/i;
  const srcDoc = head.test(html)
    ? html.replace(head, (element) => element + embedHeaders)
    : embedHeaders + html;
  return (
    <iframe
      title={title}
      sandbox="allow-scripts allow-downloads"
      referrerPolicy="no-referrer"
      allow="clipboard-write"
      srcDoc={srcDoc}
      className="h-[min(68dvh,48rem)] min-h-72 w-full border border-line bg-paper"
    />
  );
}

function MarkdownBody({
  doc,
  query,
  content,
  title,
  flags,
  onOutline,
  onHashResolved,
  guard,
}: {
  doc: DocDetail;
  query: DocBrowseQuery;
  content: string;
  title: RefObject<HTMLHeadingElement | null>;
  flags: ReadonlyMap<number, boolean> | null;
  onOutline: (positions: Set<number>) => void;
  onHashResolved: (staleSection: boolean) => void;
  guard: DocNavigationGuard;
}) {
  const tr = useUiText();
  const body = useRef<HTMLDivElement>(null);
  useDocSections(body, title, doc, content, flags, onOutline, onHashResolved);
  return content.trim() ? (
    <DocMarkdown doc={doc} query={query} bodyRef={body} content={content} guard={guard} />
  ) : (
    <div ref={body} className="text-body-small text-ink2">
      {tr('docs.emptyDocument')}
    </div>
  );
}

const noFlags: ReadonlyMap<number, boolean> = new Map();

function CopyMarkdown({ docId }: { docId: string }) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [copying, setCopying] = useState(false);

  async function copy() {
    if (copying) return;
    setCopying(true);
    try {
      // Copy is deliberately fresh on every click; only a fulfilled clipboard Promise is success.
      const full = await withAuthRetry({ getAccessToken, refreshAccessToken }, (token) =>
        readFullDocContent(docId, token, new AbortController().signal),
      );
      await navigator.clipboard.writeText(full.content);
      toast(tr('docs.markdownCopied'), 'success');
    } catch {
      toast(tr('docs.markdownCopyFailed'), 'error');
    } finally {
      setCopying(false);
    }
  }

  return (
    <Button
      size="sm"
      icon="copy"
      loading={copying}
      loadingLabel={tr('common.copyPending')}
      onClick={() => void copy()}
    >
      {tr('docs.copyMarkdown')}
    </Button>
  );
}

/** Same-path siblings and continuation chunks have identical structure in the outline. */
function getRepeatedHeadingPositions(doc: DocDetail) {
  const sections = doc.sections ?? [];
  return sections.flatMap((section, index) => {
    const previous = sections[index - 1];
    return section.headingLevel > 0 &&
      section.headingPath &&
      previous?.headingLevel === section.headingLevel &&
      previous.headingPath === section.headingPath
      ? [section.position]
      : [];
  });
}

export function DocReader({
  doc,
  query,
  showInformation,
  informationOpen,
  closeInformation,
  canWrite,
  onEdit,
  revision,
  guard,
}: {
  doc: DocDetail;
  query: DocBrowseQuery;
  showInformation: boolean;
  informationOpen: boolean;
  closeInformation: () => void;
  canWrite: boolean;
  onEdit: () => void;
  revision: number;
  guard: DocNavigationGuard;
}) {
  const tr = useUiText();
  const diagram = doc.docType === DOC_TYPE_DIAGRAM;
  const locale = useUiLocale();
  const diagramLanguage = diagram && locale === 'zh-CN' ? 'zh-CN' : 'en';
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      diagram
        ? readDiagramSnapshot(doc, token, signal, diagramLanguage)
        : readDocContent(doc, token, signal),
    [doc, diagram, diagramLanguage],
  );
  const { state, retry } = useAuthenticatedRead(read, revision);
  const repeated = useMemo(() => (diagram ? [] : getRepeatedHeadingPositions(doc)), [diagram, doc]);
  const continuationRead = useCallback(
    (token: string, signal: AbortSignal) => readDocContinuationFlags(doc, repeated, token, signal),
    [doc, repeated],
  );
  const { state: continuations } = useAuthenticatedRead(repeated.length ? continuationRead : null);
  const flags =
    !repeated.length || continuations.status === 'error'
      ? noFlags
      : continuations.status === 'ready'
        ? continuations.data
        : null;
  const title = useRef<HTMLHeadingElement>(null);
  const [outline, setOutline] = useState<Set<number>>(new Set());
  const [staleSection, setStaleSection] = useState(false);
  const positions = !diagram && state.status === 'ready' ? outline : undefined;

  useEffect(() => {
    if (state.status !== 'ready' || (!diagram && window.location.hash)) return;
    setStaleSection(false);
    title.current?.focus({ preventScroll: true });
    const main = title.current?.closest('main');
    if (main) main.scrollTop = 0;
  }, [diagram, state.status]);

  return (
    <>
      <article
        aria-label={doc.title}
        className="panel brackets min-w-0 self-start px-4 py-4 sm:px-8 sm:py-8 min-[1380px]:px-11"
      >
        <header className="mb-4 space-y-2 border-b border-line pb-4 sm:mb-5 sm:space-y-3 sm:pb-6">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {doc.docType && (
              <Tag tone={diagram ? 'teal' : 'line'}>
                {diagram ? tr('docs.diagram') : doc.docType}
              </Tag>
            )}
            <span className="mono break-all text-caption text-ink2">{doc.path}</span>
          </div>
          <h2
            ref={title}
            tabIndex={-1}
            className="break-words font-display text-title font-light text-ink sm:text-heading"
          >
            {doc.title}
          </h2>
          {staleSection && (
            <p role="status" className="border-l border-teal pl-3 text-body-small text-ink2">
              {tr('docs.sectionChanged')}
            </p>
          )}
          {doc.summary && <p className="break-words text-body text-ink2">{doc.summary}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {!diagram && <CopyMarkdown docId={doc.id} />}
            {canWrite && (doc.source ?? 'native') === 'native' && !diagram && (
              <Button size="sm" icon="file" onClick={onEdit}>
                {tr('common.edit')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-caption text-ink2">
            {doc.updatedAt && (
              <span>
                {tr('common.updatedAt')} <DocDate value={doc.updatedAt} time />
              </span>
            )}
            {doc.source && doc.source !== 'native' && <Tag>{tr('docs.readOnlyMirrorBadge')}</Tag>}
            {doc.tags?.map((tag) => (
              <Tag key={tag} className="max-w-full whitespace-normal break-all">
                {tag}
              </Tag>
            ))}
          </div>
          {diagram && <p className="text-caption text-ink2">{tr('docs.diagramSnapshotOnly')}</p>}
          {!diagram && (doc.source ?? 'native') !== 'native' && (
            <p className="text-caption text-ink2">
              {tr('docs.mirrorCopyOnly', { value: doc.source })}
            </p>
          )}
        </header>
        {state.status === 'loading' && (
          <Skeleton label={diagram ? tr('docs.loadingDiagram') : tr('docs.loadingContent')} />
        )}
        {state.status === 'error' && (
          <ErrorState
            title={diagram ? tr('docs.diagramFailed') : tr('docs.contentFailed')}
            description={state.message}
            onRetry={retry}
          />
        )}
        {state.status === 'ready' &&
          (diagram ? (
            <DiagramBody title={doc.title} html={state.data} />
          ) : (
            <MarkdownBody
              doc={doc}
              query={query}
              content={state.data}
              title={title}
              flags={flags}
              onOutline={setOutline}
              onHashResolved={setStaleSection}
              guard={guard}
            />
          ))}
      </article>
      {showInformation && (
        <aside
          aria-label={tr('docs.documentInfo')}
          className="sticky top-4 max-h-[calc(100dvh-var(--spacing-header)-2rem)] min-w-0 self-start overflow-y-auto"
        >
          <DocInformation doc={doc} query={query} positions={positions} revision={revision} />
        </aside>
      )}
      <Drawer
        open={!showInformation && informationOpen}
        onClose={closeInformation}
        title={tr('docs.documentInfo')}
        backdrop="context"
      >
        <DocInformation
          doc={doc}
          query={query}
          positions={positions}
          onNavigate={closeInformation}
          revision={revision}
        />
      </Drawer>
    </>
  );
}
