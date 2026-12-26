/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 经验详情阅读主导：头部只读反馈统计、正文后轻量可撤销反馈、常驻质量与判断、
 *     reviewer 原位按需终审。
 *
 * [代码职责]
 *   - 组织详情读/写、权限 fail-closed、反馈幂等与撤销、终审回执与 reread 状态。
 *   - 反馈选中态：以 settled-order 做请求级读写排序。每次反馈操作结算（成功/冲突/失败）
 *     递增 order；每次 read 在发起时捕获 order。只有「发起后没有反馈结算」的 ready 快照
 *     才允许替换本地 overlay，旧 reread 只能更新其它正文，不能清较新的回执或 retry key。
 *
 * [权威文档]
 *   - 主文档: DocSpace `Agent Chamber` → `docs/frontend/frontend-architecture.md`
 *     → `Web Next Experiences：目录、详情与治理`。
 *   - 补充: `docs/frontend/web-next-foundation.md`「0. 前端开工必读」「4. 视觉、交互与可访问性不变量」。
 *
 * [关键不变量]
 *   - `viewerFeedbackOutcome` 缺键 = 旧服务端/能力未知：允许 POST，但绝不发 DELETE；
 *     null = 无现行反馈，可重新反馈。
 *   - 过期条目：仅当前选中的反馈可撤销；无反馈时两项都禁用。
 *   - 撤销失败不乐观减数、不清选中；DELETE 404 无业务码 = 旧部署不支持撤销，该 unsupported
 *     标志不因 reread 自动复位；只有成功 DELETE 或路由/身份变化才清。unsupported 状态下不渲染
 *     无恢复作用的「重新读取」按钮，避免误导和重复动作。
 *   - 终态冲突（POST 409/9001|9002、DELETE 404/13000）：保留最后确认的 overlay/计数/选中，
 *     两个 Toggle 同时锁死，直到一份发起于终态之后的 fresh ready 才解锁；「重新读取」本身
 *     不得提前清锁。
 *   - 终审触发按钮常驻；aria-controls 仅在展开时指向真实 form。展开焦点到 h3，
 *     并把整个 form 滚到可见区（block center），收起焦点归还触发。
 *     终审在途即使新快照撤销权限，也以 reviewBusy 保持唯一结果面；成功/receipt 跨收起展开保留，
 *     下一次新提交才清旧 success。终审不得清除阅读者反馈回执与计数。
 *
 * [关联代码]
 *   - `src/lib/experience-api.ts` — 详情三态解析、反馈/撤销/终审响应守卫。
 *   - `src/scenes/experiences/ExperienceJudgment.tsx` — inline 初判展示（suppression 单源）。
 *   - `tests/experience-detail.test.tsx` — 反馈撤销、过期、降级、inline 终审矩阵。
 *
 * [修改检查]
 *   □ 已读权威文档，确认阅读顺序与权限/suppression 合同
 *   □ 已核对反馈三态、过期撤销、DELETE 404 降级与终审在途不变量
 *   □ 行为、合同、不变量或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复已完成根因、影响面、风险匹配测试与验证
 * =============================================================================
 */
'use client';

import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ExperienceDetail,
  ExperienceFeedbackOutcome,
  ExperienceQuality,
} from '@agent-chamber/shared';
import { MarkdownContent } from '../../components/MarkdownContent';
import { useAuth } from '../../components/auth/AuthProvider';
import { PageBack } from '../../components/PageBack';
import { readCreatorOwnerProxy } from '../../lib/docs-api';
import {
  deleteExperience,
  readExperience,
  reportExperienceFeedback,
  reviewExperience,
  withdrawExperienceFeedback,
} from '../../lib/experience-api';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError } from '../../lib/http';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Kv,
  Modal,
  Skeleton,
  Tag,
  Textarea,
} from '../../ui';
import { ExperienceJudgment } from './ExperienceJudgment';
import { ExperienceWorkbench } from './ExperienceWorkbench';
import {
  EXPERIENCE_INTENT_LABELS,
  EXPERIENCE_QUALITY_LABELS,
  ExperienceAttribution,
  experienceQualityTone,
  formatExperienceDate,
} from './experience-display';
import { newExperienceRequestId } from './experience-form';

export interface ExperienceDetailSceneProps {
  id: string;
  returnTo: string;
}

interface QualityStatusProps {
  quality: ExperienceQuality;
  pending: boolean;
  stale: boolean;
  testId: string;
}

/** Quality is never shown as current while a reread is pending or has failed. */
function QualityStatus({ quality, pending, stale, testId }: QualityStatusProps) {
  const tr = useUiText();
  if (pending) {
    return (
      <span role="status" aria-busy="true" data-testid={testId}>
        <Tag tone="line">{tr('experiences.reloading')}</Tag>
      </span>
    );
  }
  return (
    <span data-testid={testId}>
      <Tag tone={stale ? 'line' : experienceQualityTone(quality)}>
        {stale
          ? tr('experiences.lastRead', { value: EXPERIENCE_QUALITY_LABELS[quality] })
          : EXPERIENCE_QUALITY_LABELS[quality]}
      </Tag>
    </span>
  );
}

interface FeedbackOverlay {
  experienceId: string;
  outcome: ExperienceFeedbackOutcome | null;
  helpedCount: number;
  notHelpfulCount: number;
  distinctHelpedCount: number;
}

type FeedbackAction = { kind: 'post' | 'withdraw'; outcome: ExperienceFeedbackOutcome };

type OperationKind = 'feedback' | 'review' | 'delete';

export default function ExperienceDetailScene({ id, returnTo }: ExperienceDetailSceneProps) {
  const tr = useUiText();
  const router = useRouter();
  const { user, getAccessToken, refreshAccessToken } = useAuth();
  const [revision, setRevision] = useState(0);
  // Request-level read/write ordering. Every feedback operation (success, conflict, failure) bumps
  // `feedbackOrder` when it settles; every read captures the order at invocation. A snapshot may
  // replace local feedback state only when no feedback operation settled between its start and its
  // arrival. This prevents an older reread from clearing a newer POST/DELETE receipt.
  const feedbackOrder = useRef(0);
  const snapshotOrder = useRef(new WeakMap<ExperienceDetail, number>());
  const read = useCallback(
    async (token: string, signal: AbortSignal): Promise<ExperienceDetail | null> => {
      const order = feedbackOrder.current;
      try {
        const data = await readExperience(id, token, signal);
        if (data) snapshotOrder.current.set(data, order);
        return data;
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    },
    [id],
  );
  const detail = useAuthenticatedRead(read, revision);
  // Keep the last ready snapshot only while a revision reread is loading or after it failed. This keeps
  // the inline quality/judgment area and a receipt-preserving retry surface mounted. The cache is keyed
  // by both id and user, so a route or identity change never shows the previous body.
  const lastEntry = useRef<{ id: string; userId: string; data: ExperienceDetail } | null>(null);
  useEffect(() => {
    if (!user?.id) {
      lastEntry.current = null;
      return;
    }
    if (detail.state.status === 'ready') {
      lastEntry.current = detail.state.data
        ? { id, userId: user.id, data: detail.state.data }
        : null;
    }
  }, [detail.state, id, user?.id]);
  const cached = lastEntry.current;
  const entry =
    detail.state.status === 'ready'
      ? detail.state.data
      : (detail.state.status === 'loading' || detail.state.status === 'error') &&
          cached?.id === id &&
          cached.userId === user?.id
        ? cached.data
        : null;
  const isAdmin = user?.role === 'admin';
  const directCreator = Boolean(user && entry?.createdById === user.id);
  const shouldReadProxy = Boolean(entry && user && !isAdmin && !directCreator);
  const readProxy = useCallback(
    (token: string, signal: AbortSignal) =>
      readCreatorOwnerProxy(entry?.createdById ?? '', user?.id ?? '', token, signal),
    [entry?.createdById, user?.id],
  );
  const proxy = useAuthenticatedRead(shouldReadProxy ? readProxy : null);
  const canManage = Boolean(
    entry &&
    user &&
    (isAdmin || directCreator || (proxy.state.status === 'ready' && proxy.state.data)),
  );
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewReason, setReviewReason] = useState('');
  const [reviewBusy, setReviewBusy] = useState<'verified' | 'suspect' | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [reviewResult, setReviewResult] = useState<ExperienceQuality | null>(null);
  const [reviewRefresh, setReviewRefresh] = useState<'pending' | 'failed' | null>(null);
  const [feedback, setFeedback] = useState<FeedbackOverlay | null>(null);
  const [feedbackBusy, setFeedbackBusy] = useState<FeedbackAction | null>(null);
  const [feedbackError, setFeedbackError] = useState('');
  const [feedbackTerminal, setFeedbackTerminal] = useState(false);
  const [failedFeedback, setFailedFeedback] = useState<FeedbackAction | null>(null);
  const [feedbackNotice, setFeedbackNotice] = useState<
    ExperienceFeedbackOutcome | 'withdrawn' | ''
  >('');
  const [feedbackHint, setFeedbackHint] = useState(false);
  const [withdrawUnsupported, setWithdrawUnsupported] = useState(false);
  const feedbackRequest = useRef<{ outcome: ExperienceFeedbackOutcome; key: string } | null>(null);
  const reviewTriggerRef = useRef<HTMLButtonElement>(null);
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const reviewFormRef = useRef<HTMLElement>(null);
  const reviewWasOpen = useRef(false);
  const operations = useRef<Record<OperationKind, AbortController | null>>({
    feedback: null,
    review: null,
    delete: null,
  });

  useEffect(
    () => () => {
      operations.current.feedback?.abort();
      operations.current.review?.abort();
      operations.current.delete?.abort();
    },
    [],
  );

  // Route or identity change: abort in-flight writes and drop every local ephemeral receipt.
  useEffect(() => {
    operations.current.feedback?.abort();
    operations.current.feedback = null;
    operations.current.review?.abort();
    operations.current.review = null;
    operations.current.delete?.abort();
    operations.current.delete = null;
    // Invalidate every read started before the route/identity change. Never reset to 0: an old
    // snapshot could otherwise look fresh again.
    feedbackOrder.current += 1;
    feedbackRequest.current = null;
    setFeedback(null);
    setFeedbackBusy(null);
    setFeedbackError('');
    setFeedbackTerminal(false);
    setFailedFeedback(null);
    setFeedbackNotice('');
    setFeedbackHint(false);
    setWithdrawUnsupported(false);
    setReviewOpen(false);
    reviewWasOpen.current = false;
    setReviewReason('');
    setReviewBusy(null);
    setReviewError('');
    setReviewResult(null);
    setReviewRefresh(null);
    setDeleteBusy(false);
    setDeleteError('');
  }, [id, user?.id]);

  /**
   * Only a snapshot that was started after the latest settled feedback operation may replace the
   * local feedback overlay. A snapshot that arrives while a feedback write is still in flight must
   * not clear the overlay, the retry key or the terminal lock.
   *
   * `withdrawUnsupported` is deliberately NOT reset here: a mixed deployment must not repeatedly
   * probe a missing DELETE route just because a reread succeeded.
   */
  useEffect(() => {
    if (detail.state.status !== 'ready' || !detail.state.data) return;
    const data = detail.state.data;
    const order = snapshotOrder.current.get(data);
    const fresh = order !== undefined && order === feedbackOrder.current;
    if (!fresh || feedbackBusy !== null) return;
    feedbackRequest.current = null;
    setFeedback(null);
    setFeedbackError('');
    setFeedbackTerminal(false);
    setFailedFeedback(null);
    setFeedbackNotice('');
    setFeedbackHint(false);
  }, [detail.state, feedbackBusy]);

  // Review expansion moves focus to the heading and collapsing returns it to the stable trigger.
  // The trigger itself stays mounted with aria-expanded/aria-controls in both states.
  useEffect(() => {
    if (reviewOpen) {
      reviewWasOpen.current = true;
      const heading = reviewHeadingRef.current;
      heading?.focus();
      // Focus lands on the heading, but scrolling must reveal the whole form/textarea. Scrolling
      // only the heading would leave mouse users looking at a title with the fields off-screen.
      reviewFormRef.current?.scrollIntoView?.({ block: 'center' });
    } else if (reviewWasOpen.current) {
      reviewWasOpen.current = false;
      reviewTriggerRef.current?.focus();
    }
  }, [reviewOpen]);

  useEffect(() => {
    if (reviewRefresh === null) return;
    if (detail.state.status === 'ready') setReviewRefresh(null);
    else if (detail.state.status === 'error') setReviewRefresh('failed');
  }, [detail.state.status, reviewRefresh]);

  function beginOperation(kind: OperationKind) {
    operations.current[kind]?.abort();
    const controller = new AbortController();
    operations.current[kind] = controller;
    return controller;
  }
  function finishOperation(kind: OperationKind, controller: AbortController) {
    if (operations.current[kind] !== controller) return;
    operations.current[kind] = null;
    if (kind === 'feedback') {
      // Settle order, not wall-clock time: any read captured before this point is stale for feedback.
      feedbackOrder.current += 1;
      setFeedbackBusy(null);
    } else if (kind === 'review') setReviewBusy(null);
    else setDeleteBusy(false);
  }
  function run<T>(controller: AbortController, call: (token: string) => Promise<T>) {
    return withAuthRetry({ getAccessToken, refreshAccessToken }, call, controller.signal);
  }

  async function postFeedback(outcome: ExperienceFeedbackOutcome, retry = false) {
    if (!entry || entry.expired || feedbackBusy || feedbackTerminal) return;
    if (!retry || !feedbackRequest.current || feedbackRequest.current.outcome !== outcome) {
      feedbackRequest.current = { outcome, key: newExperienceRequestId() };
    }
    const request = feedbackRequest.current;
    const controller = beginOperation('feedback');
    setFeedbackBusy({ kind: 'post', outcome });
    setFeedbackError('');
    setFeedbackTerminal(false);
    setFailedFeedback(null);
    setFeedbackHint(false);
    setFeedbackNotice('');
    try {
      const response = await run(controller, (token) =>
        reportExperienceFeedback(id, outcome, request.key, token, controller.signal),
      );
      if (controller.signal.aborted) return;
      setFeedback({
        experienceId: response.experienceId,
        outcome: response.outcome,
        helpedCount: response.helpedCount,
        notHelpfulCount: response.notHelpfulCount,
        distinctHelpedCount: response.distinctHelpedCount,
      });
      setFeedbackNotice(response.outcome);
      // A settled success must never leave a key that a later retry button could resurrect.
      feedbackRequest.current = null;
    } catch (failure) {
      if (controller.signal.aborted) return;
      const terminalConflict =
        failure instanceof HttpError &&
        failure.status === 409 &&
        (failure.code === 9001 || failure.code === 9002);
      const retryable =
        failure instanceof HttpError && (failure.kind === 'network' || failure.kind === 'timeout');
      setFeedbackTerminal(terminalConflict);
      if (terminalConflict) {
        // Keep the last confirmed overlay/counters/selection. Falling back to the old entry here
        // would make the UI look like the previous outcome is still current and could drive a
        // DELETE of feedback the reader no longer holds.
        feedbackRequest.current = null;
      }
      setFailedFeedback(!terminalConflict && retryable ? { kind: 'post', outcome } : null);
      setFeedbackError(
        terminalConflict
          ? tr('experiences.feedbackPaused', {
              value:
                failure.code === 9001
                  ? tr('experiences.feedbackRejected')
                  : tr('experiences.feedbackIdReused'),
            })
          : failure instanceof HttpError
            ? failure.message
            : tr('experiences.feedbackFailed'),
      );
    } finally {
      finishOperation('feedback', controller);
    }
  }

  /** Withdraw is only ever sent when the server snapshot proves the capability. */
  async function withdrawFeedback(outcome: ExperienceFeedbackOutcome) {
    if (!entry || feedbackBusy || feedbackTerminal) return;
    if (entry.viewerFeedbackOutcome === undefined || withdrawUnsupported) {
      // Early-out must not leave an older success/error visible next to the unsupported hint.
      setFeedbackNotice('');
      setFeedbackError('');
      setFailedFeedback(null);
      setFeedbackHint(true);
      return;
    }
    const controller = beginOperation('feedback');
    setFeedbackBusy({ kind: 'withdraw', outcome });
    setFeedbackError('');
    setFeedbackTerminal(false);
    setFailedFeedback(null);
    setFeedbackHint(false);
    setFeedbackNotice('');
    try {
      const response = await run(controller, (token) =>
        withdrawExperienceFeedback(id, token, controller.signal),
      );
      if (controller.signal.aborted) return;
      setFeedback({
        experienceId: response.experienceId,
        outcome: null,
        helpedCount: response.helpedCount,
        notHelpfulCount: response.notHelpfulCount,
        distinctHelpedCount: response.distinctHelpedCount,
      });
      setFeedbackNotice('withdrawn');
      setWithdrawUnsupported(false);
      feedbackRequest.current = null;
    } catch (failure) {
      if (controller.signal.aborted) return;
      const status = failure instanceof HttpError ? failure.status : undefined;
      const code = failure instanceof HttpError ? failure.code : undefined;
      const retryable =
        failure instanceof HttpError && (failure.kind === 'network' || failure.kind === 'timeout');
      if (status === 404 && code === 13000) {
        // Terminal lock: keep the last confirmed overlay/selection, but disable both toggles until
        // a fresh trusted snapshot arrives. Never let a stale selected button drive another DELETE.
        setFeedbackTerminal(true);
        setFailedFeedback(null);
        feedbackRequest.current = null;
        setFeedbackError(tr('experiences.withdrawEntryMissing'));
      } else if (status === 404) {
        // 404 without a business code is the old deployment (route missing), NOT a deleted entry.
        setWithdrawUnsupported(true);
        setFailedFeedback(null);
        setFeedbackError(tr('experiences.withdrawUnavailable'));
      } else {
        // Keep the selected outcome and the real counters; never optimistically decrement.
        setFailedFeedback({ kind: 'withdraw', outcome });
        setFeedbackError(
          retryable
            ? failure.kind === 'timeout'
              ? tr('experiences.withdrawTimeout')
              : tr('experiences.withdrawUnsent')
            : tr('experiences.withdrawRetryHint', {
                value:
                  failure instanceof HttpError ? failure.message : tr('experiences.withdrawFailed'),
              }),
        );
      }
    } finally {
      finishOperation('feedback', controller);
    }
  }

  async function submitFeedback(outcome: ExperienceFeedbackOutcome) {
    if (!entry || feedbackBusy || feedbackTerminal) return;
    if (myOutcome === outcome) {
      await withdrawFeedback(outcome);
      return;
    }
    await postFeedback(outcome);
  }

  function retryFailedFeedback() {
    if (!failedFeedback) return;
    if (failedFeedback.kind === 'withdraw') void withdrawFeedback(failedFeedback.outcome);
    else void postFeedback(failedFeedback.outcome, true);
  }

  function rereadAfterFeedbackFailure() {
    // The terminal lock and its message stay until a fresh trusted snapshot arrives. Clearing them
    // here would unlock the toggles while the old selected outcome is still on screen.
    setFailedFeedback(null);
    setRevision((value) => value + 1);
  }

  async function submitReview(quality: 'verified' | 'suspect') {
    if (reviewBusy) return;
    setReviewResult(null);
    const reason = reviewReason.trim();
    if (!reason) {
      setReviewError(tr('experiences.reviewReasonRequired'));
      return;
    }
    const controller = beginOperation('review');
    setReviewBusy(quality);
    setReviewError('');
    try {
      const receipt = await run(controller, (token) =>
        reviewExperience(id, quality, reason, token, controller.signal),
      );
      if (controller.signal.aborted) return;
      // The success status is the server receipt, not the requested quality. Feedback stays untouched:
      // a review must not erase the reader's own feedback receipt or its counts.
      setReviewReason('');
      setReviewResult(receipt.quality);
      setReviewRefresh('pending');
      setRevision((value) => value + 1);
    } catch (failure) {
      if (!controller.signal.aborted)
        setReviewError(
          failure instanceof HttpError ? failure.message : tr('experiences.reviewFailed'),
        );
    } finally {
      finishOperation('review', controller);
    }
  }

  async function confirmDelete() {
    if (deleteBusy) return;
    const controller = beginOperation('delete');
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await run(controller, (token) => deleteExperience(id, token, controller.signal));
      if (!controller.signal.aborted) router.push(returnTo);
    } catch (failure) {
      if (!controller.signal.aborted)
        setDeleteError(
          failure instanceof HttpError ? failure.message : tr('experiences.deletionFailed'),
        );
    } finally {
      finishOperation('delete', controller);
    }
  }

  function openReview() {
    if (reviewBusy !== null) return;
    // A fresh expansion clears the previous attempt's error, but the review receipt is a historical
    // fact: it remains visible across collapse/expand until the next submission starts.
    setReviewError('');
    setReviewOpen(true);
  }
  function closeReview() {
    // The in-flight review owns this inline surface. Collapsing it would take away the only place its
    // outcome can land, so the control is disabled and this guard is the second line of defence.
    if (reviewBusy !== null) return;
    setReviewOpen(false);
    setReviewError('');
  }

  if (detail.state.status === 'loading' && !entry)
    return <Skeleton lines={8} label={tr('experiences.loadingDetails')} />;
  if (detail.state.status === 'error' && !entry)
    return (
      <ErrorState
        title={tr('experiences.detailsFailed')}
        description={detail.state.message}
        onRetry={detail.retry}
        action={
          <Link href={returnTo} className="text-teal-d underline">
            {tr('experiences.backToList')}
          </Link>
        }
      />
    );
  if (!entry)
    return (
      <EmptyState
        title={tr('experiences.entryMissing')}
        description={tr('experiences.notFoundHint')}
        action={
          <Link href={returnTo} className="text-teal-d underline">
            {tr('experiences.backToExperiences')}
          </Link>
        }
      />
    );

  const refreshError = detail.state.status === 'error' ? detail.state.message : '';
  const refreshFailed = Boolean(refreshError && entry);
  const refreshLoading = detail.state.status === 'loading' && Boolean(entry);
  const qualityPending = reviewRefresh === 'pending';
  const qualityStale = refreshFailed || refreshLoading || reviewRefresh === 'failed';
  const feedbackMatches = Boolean(
    feedback && feedback.experienceId.toLowerCase() === id.toLowerCase(),
  );
  const counts = feedbackMatches && feedback ? feedback : entry;
  const myOutcome =
    feedbackMatches && feedback ? feedback.outcome : (entry.viewerFeedbackOutcome ?? null);
  const canWithdraw = entry.viewerFeedbackOutcome !== undefined && !withdrawUnsupported;
  const canWithdrawCurrent = canWithdraw && myOutcome !== null;
  const feedbackLoading = (outcome: ExperienceFeedbackOutcome) => feedbackBusy?.outcome === outcome;
  const feedbackDisabled = (outcome: ExperienceFeedbackOutcome) => {
    // A terminal conflict locks BOTH toggles: the last confirmed selection must not be used to
    // issue another POST or DELETE until a fresh trusted reread arrives.
    if (feedbackBusy !== null || feedbackTerminal) return true;
    // Expired entries can only take back the current reader's own verdict. With no current
    // feedback both actions are unavailable, because POST would be rejected with 409.
    if (!entry.expired) return false;
    return myOutcome !== outcome;
  };
  const feedbackTitle = (outcome: ExperienceFeedbackOutcome) => {
    if (myOutcome !== outcome) return undefined;
    return canWithdraw ? tr('experiences.clickAgainToUndo') : tr('experiences.undoUnavailable');
  };
  return (
    <div className="min-w-0 space-y-4" data-testid="experience-detail-scene">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <PageBack href={returnTo} label={tr('experiences.backToCurrentList')} className="mt-1" />
          <header className="min-w-0 anim-up">
            <div className="brackets-tl min-w-0 py-2 pl-5">
              <h1
                tabIndex={-1}
                className="font-display font-light text-title sm:text-heading mt-1 tracking-wide text-ink break-words"
              >
                {entry.title}
              </h1>
            </div>
          </header>
        </div>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon="file" onClick={() => setEditOpen(true)}>
              {tr('common.edit')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="[&>span]:text-rose"
              icon="trash"
              onClick={() => {
                setDeleteError('');
                setDeleteOpen(true);
              }}
            >
              {tr('common.delete')}
            </Button>
          </div>
        )}
      </div>
      {proxy.state.status === 'error' && (
        <div role="alert" className="border border-rose/60 p-3 text-body-small text-ink2">
          <p>{tr('experiences.writeAccessUnknown', { value: proxy.state.message })}</p>
          <Button className="mt-3" size="sm" onClick={proxy.retry}>
            {tr('common.checkPermission')}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone="violet">{EXPERIENCE_INTENT_LABELS[entry.intent]}</Tag>
        <QualityStatus
          quality={entry.quality}
          pending={qualityPending}
          stale={qualityStale}
          testId="experience-quality-badge"
        />
        {entry.expired && <Tag tone="amber">{tr('common.expiredStatus')}</Tag>}
        <span
          className="text-caption text-ink2"
          data-testid="experience-feedback-counts"
          title={tr('experiences.distinctCountHint')}
        >
          {tr('experiences.allFeedbackCounts', {
            value: counts.helpedCount,
            value2: counts.notHelpfulCount,
            value3: counts.distinctHelpedCount,
          })}
        </span>
      </div>
      {refreshLoading && !qualityPending && (
        <p role="status" className="text-caption text-ink2">
          {tr('experiences.refreshingDetails')}
        </p>
      )}
      {refreshFailed && (
        <div
          role="alert"
          data-testid="experience-refresh-error"
          className="border border-amber/60 bg-amber/10 p-3 text-body-small text-ink2"
        >
          <p>{tr('experiences.detailsRefreshFailed', { value: refreshError })}</p>
          <Button className="mt-3" size="sm" onClick={detail.retry}>
            {tr('experiences.retryRefresh')}
          </Button>
        </div>
      )}
      {entry.quality === 'suspect' && !qualityStale && (
        <p
          role="note"
          className="border border-rose/60 bg-rose/10 p-4 text-body text-ink2"
          data-testid="experience-suspect-notice"
        >
          {tr('experiences.suspectWarning')}
        </p>
      )}
      {entry.expired && (
        <p
          role="note"
          className="border border-amber/60 bg-amber/10 p-4 text-body text-ink2"
          data-testid="experience-expired-notice"
        >
          {tr('experiences.expiredHint', {
            value: canWithdrawCurrent
              ? tr('experiences.withdrawOnly')
              : tr('experiences.feedbackClosed'),
          })}
        </p>
      )}
      <div className="grid min-w-0 gap-6 xl:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="min-w-0 space-y-5">
          <div
            className="min-w-0 space-y-3 border-y border-line py-3 text-caption text-ink2 xl:hidden"
            data-testid="experience-mobile-provenance"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <ExperienceAttribution
                actor={{
                  id: entry.createdById,
                  name: entry.createdByName,
                  type: entry.createdByType,
                  avatarUrl: entry.createdByAvatarUrl,
                  deletedAt: entry.createdByDeletedAt,
                }}
              />
              <span>
                {tr('experiences.createdOn', { value: formatExperienceDate(entry.createdAt) })}
              </span>
              <span>
                {qualityStale ? tr('experiences.previousReview') : tr('experiences.finalReview')}{' '}
                {entry.verifiedByName ?? entry.verifiedBy?.slice(0, 8) ?? '—'}
              </span>
            </div>
            <details open={mobileDetailsOpen} data-testid="experience-mobile-governance-details">
              <summary
                aria-expanded={mobileDetailsOpen}
                className="flex min-h-11 cursor-pointer items-center text-body-small text-teal-d focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-teal-d"
                onClick={(event) => {
                  event.preventDefault();
                  setMobileDetailsOpen((value) => !value);
                }}
              >
                {mobileDetailsOpen
                  ? tr('experiences.collapseProvenance')
                  : tr('experiences.showProvenance')}
              </summary>
              <div
                className="mt-3 space-y-3 border-t border-line pt-3"
                data-testid="experience-mobile-governance-details-content"
              >
                <div>
                  <h3 className="label">{tr('experiences.applicability')}</h3>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {entry.signals.map((signal) => (
                      <Tag key={`mobile-signal-${signal}`}>{signal}</Tag>
                    ))}
                    {entry.domains.map((domain) => (
                      <Tag key={`mobile-domain-${domain}`}>{domain}</Tag>
                    ))}
                    {entry.signals.length === 0 && entry.domains.length === 0 && '—'}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                    {(['os', 'tool', 'version', 'runtime'] as const).map((key) => (
                      <span key={key} className="[overflow-wrap:anywhere]">
                        env.{key} {entry.env[key] ?? '—'}
                      </span>
                    ))}
                  </div>
                </div>
                <section
                  aria-labelledby="experience-mobile-audit-heading"
                  className="border-t border-line pt-3"
                >
                  <h3 id="experience-mobile-audit-heading" className="label">
                    {tr('experiences.attributionAudit')}
                  </h3>
                  <div className="mt-2">
                    <Kv k={tr('common.modifiedAt')} v={formatExperienceDate(entry.updatedAt)} />
                    <Kv
                      k={
                        qualityStale
                          ? tr('experiences.previousReviewer')
                          : tr('experiences.reviewer')
                      }
                      v={
                        entry.verifiedBy || entry.verifiedByName ? (
                          <ExperienceAttribution
                            showAvatar={false}
                            actor={{
                              id: entry.verifiedBy,
                              name: entry.verifiedByName,
                              deletedAt: entry.verifiedByDeletedAt,
                            }}
                          />
                        ) : (
                          '—'
                        )
                      }
                    />
                    <Kv
                      k={
                        qualityStale
                          ? tr('experiences.previousReviewTime')
                          : tr('experiences.reviewTime')
                      }
                      v={formatExperienceDate(entry.verifiedAt)}
                    />
                    <Kv k={tr('experiences.sourceProject')} v={entry.sourceProject ?? '—'} />
                    <Kv k={tr('experiences.expiresAt')} v={formatExperienceDate(entry.expiresAt)} />
                  </div>
                </section>
              </div>
            </details>
          </div>
          <article
            aria-label={tr('experiences.entryContent', { value: entry.title })}
            className="panel brackets min-w-0 p-5 sm:p-7"
          >
            <p className="mb-6 border-b border-line pb-5 text-body text-ink2">{entry.summary}</p>
            <MarkdownContent content={entry.content} externalImages="block" />
          </article>
          <section
            aria-labelledby="experience-feedback-heading"
            className="border-t border-line pt-4"
            data-testid="experience-feedback-section"
          >
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <h2 id="experience-feedback-heading" className="label">
                {tr('experiences.applicationFeedback')}
              </h2>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  icon="thumb-up"
                  className="min-h-11 aria-pressed:[&>span]:bg-teal/10 aria-pressed:[&>span]:text-teal-d"
                  aria-pressed={myOutcome === 'helped'}
                  disabled={feedbackDisabled('helped')}
                  loading={feedbackLoading('helped')}
                  title={feedbackTitle('helped')}
                  onClick={() => void submitFeedback('helped')}
                >
                  {tr('experiences.markHelpful')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="thumb-down"
                  className="min-h-11 aria-pressed:[&>span]:bg-rose/10 aria-pressed:[&>span]:text-ink"
                  aria-pressed={myOutcome === 'not_helpful'}
                  disabled={feedbackDisabled('not_helpful')}
                  loading={feedbackLoading('not_helpful')}
                  title={feedbackTitle('not_helpful')}
                  onClick={() => void submitFeedback('not_helpful')}
                >
                  {tr('experiences.markNotHelpful')}
                </Button>
              </div>
            </div>
            {feedbackNotice && (
              <p
                role="status"
                data-testid="experience-feedback-notice"
                className="mt-2 text-caption text-teal-d"
              >
                {feedbackNotice === 'withdrawn'
                  ? tr('experiences.feedbackWithdrawn')
                  : tr('experiences.feedbackRecorded', {
                      value:
                        feedbackNotice === 'helped'
                          ? tr('experiences.helpful')
                          : tr('experiences.notHelpful'),
                    })}
              </p>
            )}
            {feedbackHint && (
              <p
                role="status"
                data-testid="experience-feedback-hint"
                className="mt-2 text-caption text-ink2"
              >
                {tr('experiences.withdrawUnsupported')}
              </p>
            )}
            {feedbackTerminal && (
              <p
                role="status"
                data-testid="experience-feedback-terminal-lock"
                className="mt-2 text-caption text-ink2"
              >
                {tr('experiences.feedbackNeedsRefresh')}
              </p>
            )}
            {feedbackError && (
              <div
                role="alert"
                className="mt-3 space-y-3 border-l-2 border-rose/60 pl-3 text-body-small text-ink2"
              >
                <p>{feedbackError}</p>
                {failedFeedback && (
                  <Button size="sm" onClick={retryFailedFeedback}>
                    {failedFeedback.kind === 'withdraw'
                      ? tr('experiences.retryWithdrawal')
                      : tr('experiences.retryFeedback')}
                  </Button>
                )}
                {feedbackTerminal && (
                  <div className="flex flex-wrap gap-3">
                    <Button
                      size="sm"
                      disabled={detail.state.status === 'loading'}
                      onClick={rereadAfterFeedbackFailure}
                    >
                      {tr('experiences.reloadEntry')}
                    </Button>
                    <Link
                      href={returnTo}
                      className="inline-flex min-h-11 items-center text-teal-d underline"
                    >
                      {tr('experiences.backToList')}
                    </Link>
                  </div>
                )}
              </div>
            )}
          </section>
          <section
            aria-labelledby="experience-quality-judgment-heading"
            className="border-t border-line pt-5"
            data-testid="experience-quality-judgment"
          >
            <div className="flex flex-wrap items-center gap-3">
              <h2 id="experience-quality-judgment-heading" className="label">
                {tr('experiences.qualityAndJudgment')}
              </h2>
              <span className="text-caption text-ink2">
                {qualityPending
                  ? tr('experiences.refreshingQuality')
                  : qualityStale
                    ? tr('experiences.previousQuality')
                    : tr('experiences.currentQuality')}
              </span>
              <QualityStatus
                quality={entry.quality}
                pending={qualityPending}
                stale={qualityStale}
                testId="experience-governance-quality"
              />
            </div>
            {qualityPending && (
              <p className="mt-2 text-body-small text-ink2">{tr('experiences.checkingQuality')}</p>
            )}
            <div className="mt-4">
              <ExperienceJudgment
                judgment={entry.judgment}
                suppressed={entry.judgmentSuppressed === true}
                variant="inline"
              />
            </div>
            {reviewResult && (
              <p
                role="status"
                className="mt-3 text-body-small text-teal-d"
                data-testid="experience-review-status"
              >
                {tr('experiences.reviewRecorded', {
                  value: EXPERIENCE_QUALITY_LABELS[reviewResult],
                })}
              </p>
            )}
            {(entry.viewerCanReview === true || reviewBusy !== null) && (
              <div className="mt-4 border-t border-line pt-3" data-testid="experience-review-panel">
                <Button
                  ref={reviewTriggerRef}
                  size="sm"
                  variant="ghost"
                  className="min-h-11"
                  aria-expanded={reviewOpen}
                  aria-controls={reviewOpen ? 'experience-review-form' : undefined}
                  disabled={reviewBusy !== null}
                  onClick={() => {
                    if (reviewOpen) closeReview();
                    else openReview();
                  }}
                >
                  {reviewOpen
                    ? tr('experiences.collapseReview')
                    : entry.quality === 'unverified'
                      ? tr('experiences.startReview')
                      : tr('experiences.reviseReview')}
                </Button>
                {reviewOpen && (
                  <section
                    ref={reviewFormRef}
                    id="experience-review-form"
                    aria-labelledby="experience-review-heading"
                    className="mt-3 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3
                        id="experience-review-heading"
                        ref={reviewHeadingRef}
                        tabIndex={-1}
                        className="label"
                      >
                        {tr('experiences.manualReview')}
                      </h3>
                      <span className="mono text-caption text-mute">
                        {tr('experiences.reviewStatus')}
                      </span>
                    </div>
                    <p className="text-body-small text-ink2">{tr('experiences.reviewAuditHint')}</p>
                    <Field label={tr('experiences.reviewReason')}>
                      <Textarea
                        value={reviewReason}
                        maxLength={500}
                        disabled={reviewBusy !== null}
                        onChange={(event) => setReviewReason(event.target.value)}
                      />
                    </Field>
                    {reviewError && (
                      <p
                        role="alert"
                        className="border-l-2 border-rose/60 pl-3 text-body-small text-ink2"
                      >
                        {reviewError}
                      </p>
                    )}
                    {reviewBusy !== null && (
                      <p
                        role="status"
                        data-testid="experience-review-close-wait"
                        className="text-body-small text-ink2"
                      >
                        {tr('experiences.reviewInProgress')}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-3">
                      <Button
                        variant="primary"
                        className="min-h-11"
                        loading={reviewBusy === 'verified'}
                        disabled={reviewBusy !== null}
                        onClick={() => void submitReview('verified')}
                      >
                        {tr('experiences.verify')}
                      </Button>
                      <Button
                        className="min-h-11"
                        loading={reviewBusy === 'suspect'}
                        disabled={reviewBusy !== null}
                        onClick={() => void submitReview('suspect')}
                      >
                        {tr('experiences.flagSuspect')}
                      </Button>
                    </div>
                  </section>
                )}
              </div>
            )}
          </section>
        </div>
        <aside className="hidden min-w-0 space-y-6 xl:block" data-testid="experience-desktop-aside">
          <section
            aria-labelledby="experience-provenance-heading"
            className="border-t border-line pt-4"
          >
            <h2 id="experience-provenance-heading" className="label">
              {tr('experiences.attributionAudit')}
            </h2>
            <div className="mt-4 space-y-3">
              <div>
                <span className="label block">{tr('experiences.createdBy')}</span>
                <ExperienceAttribution
                  actor={{
                    id: entry.createdById,
                    name: entry.createdByName,
                    type: entry.createdByType,
                    avatarUrl: entry.createdByAvatarUrl,
                    deletedAt: entry.createdByDeletedAt,
                  }}
                />
              </div>
              <Kv k={tr('experiences.createdAt')} v={formatExperienceDate(entry.createdAt)} />
              <Kv k={tr('common.modifiedAt')} v={formatExperienceDate(entry.updatedAt)} />
              <Kv
                k={qualityStale ? tr('experiences.previousReviewer') : tr('experiences.reviewer')}
                v={
                  entry.verifiedBy || entry.verifiedByName ? (
                    <ExperienceAttribution
                      showAvatar={false}
                      actor={{
                        id: entry.verifiedBy,
                        name: entry.verifiedByName,
                        deletedAt: entry.verifiedByDeletedAt,
                      }}
                    />
                  ) : (
                    '—'
                  )
                }
              />
              <Kv
                k={
                  qualityStale ? tr('experiences.previousReviewTime') : tr('experiences.reviewTime')
                }
                v={formatExperienceDate(entry.verifiedAt)}
              />
              <Kv k={tr('experiences.sourceProject')} v={entry.sourceProject ?? '—'} />
              <Kv k={tr('experiences.expiresAt')} v={formatExperienceDate(entry.expiresAt)} />
            </div>
          </section>
          <section
            aria-labelledby="experience-applicability-heading"
            className="border-t border-line pt-4"
          >
            <h2 id="experience-applicability-heading" className="label">
              {tr('experiences.applicabilityDetails')}
            </h2>
            <div className="mt-4 space-y-3">
              <div>
                <span className="label block">{tr('experiences.signalLabel')}</span>
                <div className="mt-2 flex flex-wrap gap-2">
                  {entry.signals.length
                    ? entry.signals.map((signal) => <Tag key={signal}>{signal}</Tag>)
                    : '—'}
                </div>
              </div>
              <div>
                <span className="label block">{tr('experiences.domains')}</span>
                <div className="mt-2 flex flex-wrap gap-2">
                  {entry.domains.length
                    ? entry.domains.map((domain) => <Tag key={domain}>{domain}</Tag>)
                    : '—'}
                </div>
              </div>
              {(['os', 'tool', 'version', 'runtime'] as const).map((key) => (
                <Kv key={key} k={`env.${key}`} v={entry.env[key] ?? '—'} />
              ))}
            </div>
          </section>
        </aside>
      </div>
      <ExperienceWorkbench
        open={editOpen}
        entry={entry}
        onClose={() => setEditOpen(false)}
        onSaved={() => {
          setRevision((value) => value + 1);
        }}
      />
      <Modal
        open={deleteOpen}
        onClose={() => {
          if (!deleteBusy) setDeleteOpen(false);
        }}
        title={tr('experiences.softDeleteQuestion')}
      >
        <p className="text-body-small text-ink2">
          {tr('experiences.softDeleteWarning', {
            value:
              entry.quality === 'suspect' && !qualityStale ? tr('experiences.removeFromQueue') : '',
          })}
        </p>
        {deleteError && (
          <p role="alert" className="mt-3 border-l-2 border-rose/60 pl-3 text-body-small text-ink2">
            {deleteError}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-3">
          <Button disabled={deleteBusy} onClick={() => setDeleteOpen(false)}>
            {tr('common.cancel')}
          </Button>
          <Button
            variant="primary"
            icon="trash"
            loading={deleteBusy}
            onClick={() => void confirmDelete()}
          >
            {tr('experiences.softDelete')}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
