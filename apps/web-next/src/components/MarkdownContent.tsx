'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | Docs 与经验共享的安全 Markdown 边界
 * [功能概念] 不受信任 Markdown、鉴权附件与外部资源控制。
 * [代码职责] 统一 GFM 渲染、URL 清洗、附件 blob 读取和外部图片策略。
 * [权威文档] DocSpace `Agent Chamber` → `docs/frontend/frontend-architecture.md`
 *   → `Web Next Experiences：目录、详情与治理`；Docs 路由仍归 `Web Next Docs`。
 * [关键不变量] 默认阻断外部图片；Docs 必须显式 opt-in；附件请求不得把令牌放进 URL。
 * [关联代码] `src/scenes/docs/DocMarkdown.tsx`、`tests/experience-markdown.test.tsx`。
 * [修改检查]
 *   □ 已读权威文档并核对 URL 与附件合同
 *   □ 已核对 Docs 和经验两类调用方
 *   □ 行为、合同、不变量或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复已完成根因、影响面、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { useUiText } from '../i18n/client';
import { useEffect, useMemo, useState, type RefObject } from 'react';
import { API_PREFIX } from '@agent-chamber/shared';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { HttpError, httpReadBlob } from '../lib/http';
import { useAuthenticatedRead } from '../lib/use-authenticated-read';
import { isDocRouteId } from '../lib/docs-routes';
import styles from '../scenes/docs/DocMarkdown.module.css';

function attachmentPath(src: string) {
  if (typeof window === 'undefined') return null;
  try {
    const url = new URL(src, window.location.origin);
    if (url.origin !== window.location.origin || url.search || url.hash) return null;
    const prefix = `${API_PREFIX}/attachments/`;
    if (!url.pathname.startsWith(prefix)) return null;
    const [id, action, ...extra] = url.pathname.slice(prefix.length).split('/');
    return (action === 'content' || action === 'thumbnail') &&
      extra.length === 0 &&
      isDocRouteId(id)
      ? url.pathname.slice(API_PREFIX.length)
      : null;
  } catch {
    return null;
  }
}

const inlineImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function AttachmentImage({ path, alt, title }: { path: string; alt: string; title?: string }) {
  const tr = useUiText();
  const read = useMemo(
    () => async (token: string, signal: AbortSignal) => {
      const blob = await httpReadBlob({ path, accessToken: token, signal });
      if (!inlineImageTypes.has(blob.type))
        throw new HttpError('invalid-response', tr('components.notAnImage'));
      return blob;
    },
    [tr, path],
  );
  const { state } = useAuthenticatedRead(read);
  const blob = state.status === 'ready' ? state.data : null;
  const [src, setSrc] = useState('');

  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  if (state.status === 'error')
    return (
      <span role="img" aria-label={alt || tr('components.imageAttachment')}>
        {tr('components.imageError', { value: alt ? ` · ${alt}` : '' })}
      </span>
    );
  return src && blob ? (
    <img src={src} alt={alt} title={title} />
  ) : (
    <span role="status">{tr('components.imageLoading', { value: alt ? ` · ${alt}` : '' })}</span>
  );
}

export function safeMarkdownHref(href: string | undefined) {
  if (!href) return null;
  const value = href.trim();
  if (!value) return null;
  if (/^(?:https?:|mailto:)/i.test(value) || value.startsWith('//')) return value;
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return null;
  return value;
}

export const markdownDisplayComponents: Components = {
  pre: ({ node: _node, children, ...props }) => (
    <pre {...props} role="region" aria-label={uiText('components.codeBlock')} tabIndex={0}>
      {children}
    </pre>
  ),
  table: ({ node: _node, children, ...props }) => (
    <div
      role="region"
      aria-label={uiText('components.table')}
      tabIndex={0}
      className={styles.tableViewport}
    >
      <table {...props}>{children}</table>
    </div>
  ),
  img: ({ src, alt = '', title }) => {
    if (typeof src !== 'string' || !src) return alt ? <span>{alt}</span> : null;
    const path = attachmentPath(src);
    return path ? (
      <AttachmentImage key={path} path={path} alt={alt} title={title} />
    ) : (
      <img src={src} alt={alt} title={title} loading="lazy" referrerPolicy="no-referrer" />
    );
  },
  a: ({ node: _node, href, children, ...props }) => {
    const safeHref = safeMarkdownHref(href);
    if (!safeHref) return <span>{children}</span>;
    if (/^(?:https?:\/\/|mailto:|\/\/)/i.test(safeHref)) {
      return (
        <a {...props} href={safeHref} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    }
    return (
      <a {...props} href={safeHref}>
        {children}
      </a>
    );
  },
};

export interface MarkdownContentProps {
  content: string;
  components?: Components;
  bodyRef?: RefObject<HTMLDivElement | null>;
  /** Docs retain the historical allow behavior; public shared experiences must block third-party image beacons. */
  externalImages?: 'allow' | 'block';
}

/** Pure safe Markdown boundary shared by DocSpace and experiences; no document routing policy lives here. */
export function MarkdownContent({
  content,
  components,
  bodyRef,
  externalImages = 'block',
}: MarkdownContentProps) {
  const tr = useUiText();
  const merged = useMemo(() => {
    const result: Components = { ...markdownDisplayComponents, ...components };
    if (externalImages === 'block')
      result.img = ({ src, alt = '' }) => {
        if (typeof src === 'string') {
          const path = attachmentPath(src);
          if (path) return <AttachmentImage key={path} path={path} alt={alt} />;
        }
        return (
          <span
            role="img"
            aria-label={alt || tr('components.blockedImage')}
            className="inline-block border border-line px-3 py-2 text-body-small text-ink2"
          >
            {tr('components.externalImageBlocked', { value: alt ? ` · ${alt}` : '' })}
          </span>
        );
      };
    return result;
  }, [tr, components, externalImages]);
  return (
    <div className={styles.markdown} ref={bodyRef}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={merged} skipHtml>
        {content}
      </ReactMarkdown>
    </div>
  );
}
