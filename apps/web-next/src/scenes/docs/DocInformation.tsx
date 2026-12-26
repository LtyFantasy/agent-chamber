'use client';

/**
 * AGENT-CODE-HOOK | Web Next 文档信息
 * 权威文档：DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Docs。
 * linkHealth=null 只表示尚未检查；broken 永远展示真实 href。版本详情按需读取，diff=null
 * 与零差异不可合并，且不提供恢复写操作。revision 会刷新当前挂载的反链和版本列表。
 */
import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
  const tr = useUiText();
  return (
    <div role="alert" className="space-y-2 text-caption text-rose">
      <p>{message}</p>
      <Button onClick={retry} size="sm">
        {tr('common.retry')}
      </Button>
    </div>
  );
}

function Backlinks({ doc, query, onNavigate, revision }: DocInformationProps) {
  const tr = useUiText();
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
      <h2 className="label">
        {tr('docs.backlinks', { value: data ? ' · ' + data.docCount : '' })}
      </h2>
      {state.status === 'loading' && <Skeleton label={tr('docs.loadingBacklinks')} lines={2} />}
      {state.status === 'error' && <InfoFailure message={state.message} retry={retry} />}
      {data && sources.length === 0 && (
        <p className="text-caption text-ink2">{tr('docs.noBacklinks')}</p>
      )}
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
                    {tr('docs.referenceCount', { value: source.links.length })}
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
                          {link.headingPath || tr('docs.documentContent')}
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
          {expanded
            ? tr('docs.collapseBacklinks')
            : tr('docs.showRemainingDocs', { value: sources.length - 5 })}
        </Button>
      )}
    </section>
  );
}

const versionSources: Record<string, string> = {
  get upsert() {
    return uiText('docs.write');
  },
  get patch() {
    return uiText('docs.update');
  },
  get import() {
    return uiText('docs.import');
  },
  get append() {
    return uiText('docs.append');
  },
};

function VersionMetadata({ version }: { version: DocVersionSummary }) {
  const tr = useUiText();
  return (
    <dl className="grid gap-2 border-b border-line pb-4 text-caption sm:grid-cols-2">
      <Kv k={tr('common.version')} v={`v${version.version}`} />
      <Kv k={tr('common.source')} v={versionSources[version.source] ?? version.source} />
      <Kv
        k={tr('docs.writtenBy')}
        v={<span className="mono break-all">{version.authorActorId}</span>}
      />
      <Kv k={tr('docs.contentSize')} v={tr('docs.byteCount', { value: version.contentSize })} />
      <div className="sm:col-span-2">
        <Kv k={tr('common.createdAt')} v={<DocDate value={version.createdAt} time />} />
      </div>
      <div className="sm:col-span-2">
        <Kv
          k={tr('docs.contentHash')}
          v={<span className="mono break-all">{version.contentHash}</span>}
        />
      </div>
    </dl>
  );
}

function Revisions({ doc, revision }: { doc: DocDetail; revision: number }) {
  const tr = useUiText();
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
      <h2 className="label">{tr('docs.versionHistory')}</h2>
      {state.status === 'loading' && <Skeleton label={tr('docs.loadingVersions')} lines={2} />}
      {state.status === 'error' && <InfoFailure message={state.message} retry={retry} />}
      {state.status === 'ready' &&
        (!versions.length ? (
          <p className="text-caption text-ink2">{tr('docs.noVersions')}</p>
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
                {expanded ? tr('docs.collapseVersions') : tr('docs.showRetainedVersions')}
              </Button>
            )}
          </>
        ))}
      <Modal
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={selected ? tr('docs.versionNumber', { value: selected }) : tr('docs.versionDetails')}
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
  const tr = useUiText();
  const read = useCallback(
    (token: string, signal: AbortSignal) => readDocVersion(doc, version, token, signal),
    [doc, version],
  );
  const { state, retry } = useAuthenticatedRead(read);
  if (state.status === 'loading')
    return <Skeleton label={tr('docs.loadingVersionDetails')} lines={5} />;
  if (state.status === 'error') return <InfoFailure message={state.message} retry={retry} />;
  const detail = state.data;
  const diff = (
    <div className="space-y-3">
      {detail.diff ? (
        <>
          <p className="text-body-small text-ink2">
            {tr('docs.lineChanges', {
              value: detail.diff.fromVersion,
              value2: detail.version,
              value3: detail.diff.added,
              value4: detail.diff.removed,
            })}
          </p>
          {detail.diff.added === 0 && detail.diff.removed === 0 && (
            <p role="status" className="text-body-small text-teal-d">
              {tr('docs.noLineChanges')}
            </p>
          )}
          <div
            role="region"
            aria-label={tr('docs.unifiedDiff')}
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
        <p className="text-body-small text-ink2">{tr('docs.earliestVersion')}</p>
      )}
    </div>
  );
  const snapshot = (
    <div
      role="region"
      aria-label={tr('docs.fullVersionSnapshot')}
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
        label={tr('docs.versionView', { value: version })}
        value={tab}
        onChange={onTab}
        items={[
          { id: 'diff', label: tr('docs.diffPrevious'), content: diff },
          { id: 'snapshot', label: tr('docs.fullSnapshot'), content: snapshot },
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
  const tr = useUiText();
  const { toast } = useToast();
  const [copying, setCopying] = useState<string | null>(null);
  const health = doc.linkHealth;
  async function copy(href: string) {
    setCopying(href);
    try {
      await navigator.clipboard.writeText(href);
      toast(tr('docs.brokenLinkCopied'), 'success');
    } catch {
      toast(tr('docs.copyBrokenLinkFailed'), 'error');
    } finally {
      setCopying(null);
    }
  }
  return (
    <section className={infoCard} aria-label={tr('docs.linkHealth')}>
      <h2 className="label">{tr('docs.linkHealth')}</h2>
      {!health ? (
        <p className="text-body-small text-ink2">{tr('docs.linksNotChecked')}</p>
      ) : (
        <>
          <p className="text-body-small text-ink2">
            {tr('docs.linksChecked', { value: health.total })}
          </p>
          {health.broken.length === 0 ? (
            <p role="status" className="text-body-small text-teal-d">
              {health.total ? tr('docs.allLinksReachable') : tr('docs.noInternalLinks')}
            </p>
          ) : (
            <>
              <p role="status" className="text-body-small text-amber">
                {tr('docs.brokenLinkCount', { value: health.broken.length })}
              </p>
              <ul className="space-y-2">
                {health.broken.map((href) => (
                  <li key={href}>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="copy"
                      loading={copying === href}
                      loadingLabel={tr('common.copyPending')}
                      aria-label={tr('docs.copyBrokenLink', { value: href })}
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
            {tr('docs.checkedAt')} <DocDate value={health.checkedAt} time />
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
  const tr = useUiText();
  const sections = doc.sections?.filter((section) => positions?.has(section.position)) ?? [];
  return (
    <div className="space-y-4">
      {doc.docType !== DOC_TYPE_DIAGRAM && sections.length > 0 && (
        <nav aria-label={tr('docs.sectionOutline')} className={infoCard}>
          <h2 className="label">{tr('docs.sectionOutline')}</h2>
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
          <h2 className="label">{tr('docs.diagram')}</h2>
          {doc.diagram.diagramType && <Kv k={tr('docs.diagramType')} v={doc.diagram.diagramType} />}
          {doc.diagram.renderedAt && (
            <Kv k={tr('docs.renderTime')} v={<DocDate value={doc.diagram.renderedAt} time />} />
          )}
        </section>
      )}
      <section className={infoCard} aria-label={tr('docs.metadata')}>
        <h2 className="label">{tr('docs.metadata')}</h2>
        <Kv k={tr('common.path')} v={<span className="mono break-all">{doc.path}</span>} />
        <Kv k={tr('docs.type')} v={doc.docType || tr('common.unset')} />
        <Kv k={tr('common.source')} v={doc.source || 'native'} />
        <Kv k={tr('docs.sectionCount')} v={String(doc.sectionCount ?? doc.sections?.length ?? 0)} />
        <Kv k={tr('docs.estimatedTokens')} v={String(doc.tokenEstimate ?? 0)} />
        {doc.updatedAt && (
          <Kv k={tr('common.modifiedAt')} v={<DocDate value={doc.updatedAt} time />} />
        )}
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
