'use client';

/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md「Web Next Ops」
 * 与导航共用管理员状态。弹窗绑定用户实际审阅的版本，不随后台检查静默切换目标。
 */
import type { SiteUpdate } from '@agent-chamber/shared';
import { useEffect, useState } from 'react';
import { useSiteUpdate } from '../../components/SiteUpdateProvider';
import { useUiText } from '../../i18n/client';
import { Button, Modal } from '../../ui';
import { formatTime } from './ops-format';

const GUIDE = 'https://github.com/LtyFantasy/agent-chamber#quick-start-docker-compose';
const linkStyle =
  'inline-flex min-h-11 items-center text-caption text-teal-d underline underline-offset-4';

export default function SiteUpdateControls() {
  const tr = useUiText();
  const updates = useSiteUpdate();
  const [review, setReview] = useState<SiteUpdate['release']>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const { data, issue } = updates ?? {};
  const host = data?.host;
  useEffect(() => {
    // 仅本页发起且宿主确认成功时加载新前端。新会话读到历史成功记录不会刷新。
    if (!submitted) return;
    if (issue === 'unconfirmed' || host?.state === 'failed') {
      setSubmitted(null);
      return;
    }
    if (
      issue ||
      host?.version !== submitted ||
      host.state !== 'succeeded' ||
      data?.currentVersion !== submitted
    )
      return;
    setSubmitted(null);
    window.location.reload();
  }, [submitted, issue, host, data?.currentVersion]);
  if (!updates) return null;

  const { pending, watching, reminder, run, remindLater } = updates;
  const release = data?.release;
  const newer = data?.comparison === 'newer';
  const succeeded =
    data?.comparison === 'current' &&
    host?.state === 'succeeded' &&
    host.version === data.currentVersion;
  const currentReview = review && release?.version === review.version;
  const canUpgrade = currentReview && newer && host && !watching && !issue;
  const failed = host?.state === 'failed';
  const denied = issue === 'expired' || issue === 'denied';
  const retry = issue === 'readFailed' || issue === 'unconfirmed' || denied;
  const busy = pending !== null || (!data && !issue);
  const confirm = async () => {
    if (!canUpgrade || !review || busy) return;
    const accepted = await run({ version: review.version });
    setSubmitted(accepted ? review.version : null);
    setReview(null);
  };
  const guide = (
    <a className={linkStyle} href={GUIDE} target="_blank" rel="noopener noreferrer">
      {tr('siteUpdate.guide')}
    </a>
  );

  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line pt-3 text-body-small">
      <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]" role="status">
        {issue ? (
          <p className="text-ink">{tr(`siteUpdate.${issue}`)}</p>
        ) : watching && host && host.state !== 'idle' ? (
          <p className="text-teal-d">{tr(`siteUpdate.${host.state}`, { version: host.version })}</p>
        ) : succeeded ? (
          <p className="text-teal-d">{tr('siteUpdate.succeeded', { version: host.version })}</p>
        ) : data ? (
          <p className={newer ? 'text-teal-d' : 'text-ink2'}>
            {tr(`siteUpdate.${data.comparison}`, { version: release?.version })}
          </p>
        ) : (
          <p className="text-mute-strong">{tr('siteUpdate.checkingRelease')}</p>
        )}
        {!watching && !issue && failed && (
          <p className="text-caption text-ink2">
            {tr('siteUpdate.failed', { version: host.version })}
          </p>
        )}
        {data && !watching && !issue && (
          <p className="text-caption text-mute-strong">
            {tr('siteUpdate.checked', { time: formatTime(data.checkedAt) })}
          </p>
        )}
      </div>
      {!watching && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {(failed || issue === 'unconfirmed') && guide}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            loading={pending === 'check'}
            loadingLabel={tr('siteUpdate.checkingRelease')}
            onClick={() => void run(retry ? 'read' : 'check')}
          >
            {retry ? tr('common.retry') : tr('siteUpdate.check')}
          </Button>
          {release && !issue && (
            <Button
              size="sm"
              variant={newer ? 'primary' : 'line'}
              onClick={() => setReview(release)}
              disabled={busy}
            >
              {tr(newer && host ? 'siteUpdate.review' : 'siteUpdate.details')}
            </Button>
          )}
        </div>
      )}
      <Modal
        open={!!review && !denied}
        title={tr('siteUpdate.title', { version: review?.version })}
        className="min-w-0"
        onClose={() => {
          if (!busy) setReview(null);
        }}
      >
        {review && (
          <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
            {review.notes && (
              <div
                className="max-h-[38dvh] overflow-y-auto whitespace-pre-wrap"
                dir="auto"
                tabIndex={0}
              >
                {review.notes}
              </div>
            )}
            <a className={linkStyle} href={review.url} target="_blank" rel="noopener noreferrer">
              {tr('siteUpdate.release')}
            </a>
            {!currentReview || issue ? (
              <p role="alert">{tr('siteUpdate.conflict')}</p>
            ) : canUpgrade ? (
              <p className="border-l-2 border-teal pl-3">
                {tr('siteUpdate.warning', {
                  current: data?.currentVersion,
                  version: review.version,
                })}
              </p>
            ) : newer && !host && !watching ? (
              <div>
                <p>{tr('siteUpdate.manual')}</p>
                {guide}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
              {reminder === review.version && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    remindLater();
                    setReview(null);
                  }}
                >
                  {tr('siteUpdate.later')}
                </Button>
              )}
              <Button size="sm" disabled={busy} onClick={() => setReview(null)}>
                {tr('common.cancel')}
              </Button>
              {canUpgrade && (
                <Button
                  variant="primary"
                  size="sm"
                  loading={typeof pending === 'object' && !!pending}
                  disabled={busy}
                  onClick={() => void confirm()}
                >
                  {tr('siteUpdate.confirm', { version: review.version })}
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
