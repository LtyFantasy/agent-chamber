'use client';

/**
 * AGENT-CODE-HOOK | Web Next 文档信息
 * 权威文档：DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs。
 * linkHealth=null 只表示尚未检查；broken 永远展示真实 href。版本详情按需读取，diff=null
 * 与零差异不可合并，且不提供恢复写操作。revision 会刷新当前挂载的反链和版本列表。
 */
import Link from 'next/link';
import { useCallback, useState } from 'react';
import { DOC_TYPE_DIAGRAM, type DocDetail, type DocVersionSummary } from '@agent-chamber/shared';
import { readDocBacklinks, readDocVersion, readDocVersions } from '../../lib/docs-api';
import { docSectionHash, docSpaceHref, type DocBrowseQuery } from '../../lib/docs-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Kv, Modal, Skeleton, Tabs, useToast } from '../../ui';
import { DocDate } from './docs-display';

const infoCard = 'panel brackets min-w-0 space-y-3 p-4';
const infoLine = 'border-l border-line pl-3 text-body-small text-ink2';

function InfoFailure({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div role="alert" className="space-y-2 text-caption text-rose">
      <p>{message}</p>
      <Button onClick={retry} size="sm">
        重试
      </Button>
    </div>
  );
}

function Backlinks({ doc, query, onNavigate, revision }: DocInformationProps) {
  const read = useCallback(
    (token: string, signal: AbortSignal) => readDocBacklinks(doc, token, signal),
    [doc],
  );
  const { state, retry } = useAuthenticatedRead(read, revision);
  const [expanded, setExpanded] = useState(false);
  const data = state.status === 'ready' ? state.data : null;
  const sources = data?.sources ?? [];
  return (
    <section className={infoCard}>
      <h2 className="label">被引用{data ? ' · ' + data.docCount : ''}</h2>
      {state.status === 'loading' && <Skeleton label="正在读取引用" lines={2} />}
      {state.status === 'error' && <InfoFailure message={state.message} retry={retry} />}
      {data && sources.length === 0 && <p className="text-caption text-ink2">暂无文档引用。</p>}
      {sources.length > 0 && (
        <ul className="space-y-2">
          {sources.slice(0, expanded ? sources.length : 5).map((source) => (
            <li className={infoLine} key={source.sourceDocId}>
              <Link
                href={docSpaceHref(
                  doc.spaceId,
                  query,
                  source.sourceDocId,
                  docSectionHash(source.links[0]?.sectionPosition),
                )}
                title={source.sourcePath}
                scroll={false}
                onClick={onNavigate}
                className="block break-words text-teal-d hover:underline"
              >
                {source.sourceTitle || source.sourcePath}
              </Link>
              {source.links.length > 1 && (
                <details className="text-caption">
                  <summary className="min-h-8 cursor-pointer content-center">
                    {source.links.length} 处引用
                  </summary>
                  <ul className="space-y-1">
                    {source.links.map((link) => (
                      <li key={`${link.sectionPosition}:${link.href}`}>
                        <Link
                          href={docSpaceHref(
                            doc.spaceId,
                            query,
                            source.sourceDocId,
                            docSectionHash(link.sectionPosition),
                          )}
                          scroll={false}
                          onClick={onNavigate}
                          className="block break-words hover:underline"
                        >
                          {link.headingPath || '文档正文'}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
      {sources.length > 5 && (
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起引用' : `显示其余 ${sources.length - 5} 篇`}
        </Button>
      )}
    </section>
  );
}

const versionSources: Record<string, string> = {
  upsert: '写入',
  patch: '更新',
  import: '导入',
  append: '追加',
};

function VersionMetadata({ version }: { version: DocVersionSummary }) {
  return (
    <dl className="grid gap-2 border-b border-line pb-4 text-caption sm:grid-cols-2">
      <Kv k="版本" v={`v${version.version}`} />
      <Kv k="来源" v={versionSources[version.source] ?? version.source} />
      <Kv k="写入者" v={<span className="mono break-all">{version.authorActorId}</span>} />
      <Kv k="内容大小" v={`${version.contentSize} 字节`} />
      <div className="sm:col-span-2">
        <Kv k="创建时间" v={<DocDate value={version.createdAt} time />} />
      </div>
      <div className="sm:col-span-2">
        <Kv k="内容哈希" v={<span className="mono break-all">{version.contentHash}</span>} />
      </div>
    </dl>
  );
}

function Revisions({ doc, revision }: { doc: DocDetail; revision: number }) {
  const read = useCallback(
    (token: string, signal: AbortSignal) => readDocVersions(doc, token, signal),
    [doc],
  );
  const { state, retry } = useAuthenticatedRead(read, revision);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [tab, setTab] = useState('diff');
  const versions = state.status === 'ready' ? state.data : [];
  return (
    <section className={infoCard}>
      <h2 className="label">版本记录</h2>
      {state.status === 'loading' && <Skeleton label="正在读取版本记录" lines={2} />}
      {state.status === 'error' && <InfoFailure message={state.message} retry={retry} />}
      {state.status === 'ready' &&
        (!versions.length ? (
          <p className="text-caption text-ink2">暂无可读版本记录。</p>
        ) : (
          <>
            <ol className="space-y-2">
              {versions.slice(0, expanded ? versions.length : 4).map((version) => (
                <li key={version.version} className={infoLine}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="max-w-full justify-start [&>span]:px-0"
                    onClick={() => {
                      setSelected(version.version);
                      setTab('diff');
                    }}
                  >
                    <span className="mono text-ink">v{version.version}</span>
                    <span className="text-caption">
                      {versionSources[version.source] ?? version.source}
                    </span>
                  </Button>
                  <div className="text-caption">
                    <DocDate value={version.createdAt} time />
                  </div>
                </li>
              ))}
            </ol>
            {versions.length > 4 && (
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? '收起版本' : '显示全部保留版本'}
              </Button>
            )}
          </>
        ))}
      <Modal
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={selected ? `版本 v${selected}` : '版本详情'}
        className="max-w-4xl"
      >
        {selected !== null && (
          <VersionDetailWithTabs doc={doc} version={selected} tab={tab} onTab={setTab} />
        )}
      </Modal>
    </section>
  );
}

/** Keep Tabs controlled at the dialog level so switching versions never inherits a hidden panel. */
function VersionDetailWithTabs({
  doc,
  version,
  tab,
  onTab,
}: {
  doc: DocDetail;
  version: number;
  tab: string;
  onTab: (tab: string) => void;
}) {
  const read = useCallback(
    (token: string, signal: AbortSignal) => readDocVersion(doc, version, token, signal),
    [doc, version],
  );
  const { state, retry } = useAuthenticatedRead(read);
  if (state.status === 'loading') return <Skeleton label="正在读取版本详情" lines={5} />;
  if (state.status === 'error') return <InfoFailure message={state.message} retry={retry} />;
  const detail = state.data;
  const diff = (
    <div className="space-y-3">
      {detail.diff ? (
        <>
          <p className="text-body-small text-ink2">
            从 v{detail.diff.fromVersion} 到 v{detail.version}：新增 {detail.diff.added} 行，删除{' '}
            {detail.diff.removed} 行。
          </p>
          {detail.diff.added === 0 && detail.diff.removed === 0 && (
            <p role="status" className="text-body-small text-teal-d">
              与前一保留版本相比没有行级差异。
            </p>
          )}
          <div
            role="region"
            aria-label="统一差异"
            tabIndex={0}
            className="max-w-full overflow-x-auto border border-line bg-input p-3"
          >
            <pre className="min-w-max font-mono text-caption leading-relaxed">
              {detail.diff.unified.split('\n').map((line, index) => (
                <div
                  key={index}
                  className={
                    line.startsWith('+')
                      ? 'bg-teal/10 px-1 text-teal-d'
                      : line.startsWith('-')
                        ? 'bg-rose/10 px-1 text-rose'
                        : 'px-1 text-ink2'
                  }
                >
                  {line || ' '}
                </div>
              ))}
            </pre>
          </div>
        </>
      ) : (
        <p className="text-body-small text-ink2">这是当前最早保留的版本，没有可对比的前一版本。</p>
      )}
    </div>
  );
  const snapshot = (
    <div
      role="region"
      aria-label="版本全文快照"
      tabIndex={0}
      className="max-w-full overflow-auto border border-line bg-input p-3"
    >
      <pre className="min-w-max whitespace-pre font-mono text-caption text-ink2">
        {detail.content}
      </pre>
    </div>
  );
  return (
    <div className="space-y-4">
      <VersionMetadata version={detail} />
      <Tabs
        label={`版本 v${version} 内容视图`}
        value={tab}
        onChange={onTab}
        items={[
          { id: 'diff', label: '与前版差异', content: diff },
          { id: 'snapshot', label: '全文快照', content: snapshot },
        ]}
      />
    </div>
  );
}

interface DocInformationProps {
  doc: DocDetail;
  query: DocBrowseQuery;
  positions?: ReadonlySet<number>;
  onNavigate?: () => void;
  revision: number;
}

function LinkHealth({ doc }: { doc: DocDetail }) {
  const { toast } = useToast();
  const [copying, setCopying] = useState<string | null>(null);
  const health = doc.linkHealth;
  async function copy(href: string) {
    setCopying(href);
    try {
      await navigator.clipboard.writeText(href);
      toast('已复制断链地址。', 'success');
    } catch {
      toast('复制断链地址失败。', 'error');
    } finally {
      setCopying(null);
    }
  }
  return (
    <section className={infoCard} aria-label="链接健康">
      <h2 className="label">链接健康</h2>
      {!health ? (
        <p className="text-body-small text-ink2">尚未检查链接健康。</p>
      ) : (
        <>
          <p className="text-body-small text-ink2">共检查 {health.total} 个平台内链接。</p>
          {health.broken.length === 0 ? (
            <p role="status" className="text-body-small text-teal-d">
              {health.total ? '所有链接均可达。' : '没有需要检查的平台内链接。'}
            </p>
          ) : (
            <>
              <p role="status" className="text-body-small text-amber">
                发现 {health.broken.length} 条断链。
              </p>
              <ul className="space-y-2">
                {health.broken.map((href) => (
                  <li key={href}>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="copy"
                      loading={copying === href}
                      loadingLabel="正在复制"
                      aria-label={`复制断链 ${href}`}
                      className="max-w-full justify-start [&>span]:min-w-0"
                      onClick={() => void copy(href)}
                    >
                      <span className="mono break-all text-left normal-case tracking-normal">
                        {href}
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="text-caption text-ink2">
            检查于 <DocDate value={health.checkedAt} time />
          </p>
        </>
      )}
    </section>
  );
}

export function DocInformation({
  doc,
  query,
  positions,
  onNavigate,
  revision,
}: DocInformationProps) {
  const sections = doc.sections?.filter((section) => positions?.has(section.position)) ?? [];
  return (
    <div className="space-y-4">
      {doc.docType !== DOC_TYPE_DIAGRAM && sections.length > 0 && (
        <nav aria-label="章节大纲" className={infoCard}>
          <h2 className="label">章节大纲</h2>
          <ol className="space-y-1">
            {sections.map((section) => (
              <li className={infoLine} key={section.position}>
                <a
                  href={docSectionHash(section.position)}
                  onClick={onNavigate}
                  className="block min-h-11 content-center break-words hover:text-teal-d hover:underline min-[1380px]:min-h-7"
                  style={{
                    paddingInlineStart: Math.min(Math.max(section.headingLevel - 2, 0), 4) * 8,
                  }}
                >
                  {section.heading}
                </a>
              </li>
            ))}
          </ol>
        </nav>
      )}
      {doc.diagram && (
        <section className={infoCard}>
          <h2 className="label">图文档</h2>
          {doc.diagram.diagramType && <Kv k="图类型" v={doc.diagram.diagramType} />}
          {doc.diagram.renderedAt && (
            <Kv k="渲染时间" v={<DocDate value={doc.diagram.renderedAt} time />} />
          )}
        </section>
      )}
      <section className={infoCard} aria-label="文档元数据">
        <h2 className="label">文档元数据</h2>
        <Kv k="路径" v={<span className="mono break-all">{doc.path}</span>} />
        <Kv k="类型" v={doc.docType || '未设置'} />
        <Kv k="来源" v={doc.source || 'native'} />
        <Kv k="章节数" v={String(doc.sectionCount ?? doc.sections?.length ?? 0)} />
        <Kv k="Token 估算" v={String(doc.tokenEstimate ?? 0)} />
        {doc.updatedAt && <Kv k="更新时间" v={<DocDate value={doc.updatedAt} time />} />}
      </section>
      {doc.docType !== DOC_TYPE_DIAGRAM && <LinkHealth doc={doc} />}
      <Backlinks
        doc={doc}
        query={query}
        positions={positions}
        onNavigate={onNavigate}
        revision={revision}
      />
      <Revisions doc={doc} revision={revision} />
    </div>
  );
}
