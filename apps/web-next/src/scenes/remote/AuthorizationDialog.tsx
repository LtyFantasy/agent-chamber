/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 远程设备授权
 * [代码职责] 登录后的链接和六位码预览、人工决定、终端确认与领取后的可选协作入口。
 * [权威文档] DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.9、§12.18、RH-25、§12.40、§12.42、§12.45
 * [关键不变量] 打开链接只预览。决定绑定预览请求和原始入口，不从短码补造链接。
 * 身份匹配仅可恢复原设备，同名需本人明确选择。只恢复本人复核的离线目标与版本。
 * 协作选择随审批提交，领取后才生效。管理入口只认领取回执及随后刷新的本人设备目录。
 * [关联代码] RemoteScene 按账号卸载，remote-api 校验响应，tests/remote.test.tsx 验证。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useId, useRef, useState } from 'react';
import {
  discoveryHarnesses,
  MAX_COLLABORATION_MESSAGES,
  sameDeviceName,
  type AuthorizationDecision,
  type AuthorizationPreview,
  type RemoteEndpoint,
  type ReplacementTarget,
} from '@agent-chamber/remote-protocol';
import { useAuth } from '../../components/auth/AuthProvider';
import { HttpError } from '../../lib/http';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Icon, Loading, Modal } from '../../ui';
import { time } from './SessionInfo';
import { clientId, clientName, clientNames } from './DiscoveryEditor';

interface Props {
  api: RemoteApi;
  lookup: Parameters<RemoteApi['previewAuthorization']>[0];
  close: () => void;
  pair: () => void;
  refresh: () => number;
  pairedDevice: (id: string, after: number) => RemoteEndpoint | undefined;
  configure: (id: string) => void;
}

/** 同名另建必须是独立选择，不能从没有选中恢复目标推断。 */
type PairingChoice = 'new' | 'another' | ReplacementTarget;

type Phase =
  | { kind: 'loading' }
  | { kind: 'confirm'; preview: AuthorizationPreview }
  | { kind: 'error'; message: string; retry?: boolean }
  | {
      kind: 'done';
      result: AuthorizationDecision;
      enableCollaboration: boolean;
      dsh: boolean;
      claude: boolean;
      requestId: string;
      expiresAt: string;
      replaceId?: string;
    };

const expired: Phase = {
  kind: 'error',
  get message() {
    return uiText('remote.requestExpired');
  },
};

function problem(error: unknown, deciding = false): Phase {
  const status = error instanceof HttpError ? error.status : undefined;
  switch (status) {
    case 400:
      return { kind: 'error', message: uiText('remote.invalidPairingRetry') };
    case 401:
    case 403:
      return { kind: 'error', message: uiText('remote.accountCannotAuthorize') };
    case 409:
      return {
        kind: 'error',
        message: uiText('remote.pairingChanged'),
        retry: true,
      };
    case 404:
    case 410:
      return { kind: 'error', message: uiText('remote.pairingUnavailable') };
    case 429:
      return { kind: 'error', message: uiText('remote.rateLimited'), retry: true };
    default:
      return {
        kind: 'error',
        retry: true,
        message: deciding
          ? uiText('remote.pairingUnconfirmed')
          : uiText('remote.pairingLoadFailed'),
      };
  }
}

export function AuthorizationDialog({
  api,
  lookup,
  close,
  pair,
  refresh,
  pairedDevice,
  configure,
}: Props) {
  const tr = useUiText();
  const { user, recoveryError } = useAuth();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const claim = usePairingClaim(phase, api, refresh);
  const device = claim && !recoveryError && pairedDevice(claim.id, claim.after);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<'approve' | 'deny'>();
  const operation = useRef<AbortController | null>(null);
  const preview = phase.kind === 'confirm' ? phase.preview : undefined;
  const discovery = preview?.discovery;
  const clients =
    discovery && discoveryHarnesses.filter((id) => !discovery.excludedHarnesses.includes(id));
  const claude =
    clients?.includes('claude-code') ??
    !!preview?.workspaces.some((w) => clientId(w.harness) === 'claude-code');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api.previewAuthorization(lookup, signal).then(
      (data) => {
        if (!signal.aborted)
          setPhase(
            Date.parse(data.expiresAt) <= Date.now() ? expired : { kind: 'confirm', preview: data },
          );
      },
      (error) => {
        if (!signal.aborted) setPhase(problem(error));
      },
    );
    return () => {
      controller.abort();
      operation.current?.abort();
    };
  }, [api, lookup, attempt]);

  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(
      () => {
        // 已提交的决定以服务端回执为准。移动浏览器休眠可能延迟 timer，点击时还需复查。
        if (!operation.current) setPhase(expired);
      },
      Date.parse(preview.expiresAt) - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [preview]);

  function refreshPreview() {
    if (operation.current) return;
    setPhase({ kind: 'loading' });
    setAttempt((n) => n + 1);
  }

  async function decide(
    choice: PairingChoice | 'deny',
    enableCollaboration = false,
    confirmScopeChange = false,
  ) {
    if (!preview || operation.current || !user || recoveryError) return;
    if (Date.parse(preview.expiresAt) <= Date.now()) {
      setPhase(expired);
      return;
    }
    // 决定只引用本次预览。已匹配的设备不能另建或换成其他目标，旧限制须另行确认。
    const targets = preview.recovery?.targets ?? [];
    const decision = choice === 'deny' ? 'deny' : 'approve';
    const target = typeof choice === 'object' ? choice : undefined;
    const sameName = targets.some((item) => sameDeviceName(item.name, preview.name));
    if (
      decision === 'approve' &&
      ((targets.some((item) => item.matched) && !target?.matched) ||
        (!target && sameName !== (choice === 'another')) ||
        (target &&
          (!targets.includes(target) ||
            target.online ||
            (target.restricted && !confirmScopeChange))))
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(decision);
    try {
      const result = await api.decideAuthorization(
        {
          requestId: preview.requestId,
          decision,
          ...(decision === 'approve' && { enableCollaboration }),
          ...(choice === 'another' && { createAnother: true as const }),
          ...(target && {
            replace: {
              endpointId: target.endpointId,
              revision: target.revision,
              ...(target.restricted && { confirmScopeChange: true as const }),
            },
          }),
          ...('linkId' in lookup ? { linkId: lookup.linkId } : {}),
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        const dsh =
          clients?.includes('deepseek-harness') ??
          preview.workspaces.some((w) => clientId(w.harness) === 'deepseek-harness');
        setPhase({
          kind: 'done',
          result,
          enableCollaboration,
          dsh,
          claude,
          requestId: preview.requestId,
          expiresAt: preview.expiresAt,
          replaceId: target?.endpointId,
        });
      }
    } catch (error) {
      if (!controller.signal.aborted) setPhase(problem(error, true));
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setPending(undefined);
    }
  }

  const summary = preview && user && (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
      <dt>{tr('remote.currentAccount')}</dt>
      <dd>
        <bdi className="text-ink font-medium">{user.name}</bdi>
        <bdi className="block text-mute-strong">{user.email}</bdi>
      </dd>
      <dt>{tr('remote.devices')}</dt>
      <dd className="text-ink font-medium">
        <bdi>{preview.name}</bdi>
      </dd>
      {clients ? (
        <>
          <dt>{tr('remote.discoveryScope')}</dt>
          <dd className="text-ink font-medium">{tr('remote.allDeviceProjects')}</dd>
          <dt>{tr('remote.clients')}</dt>
          <dd>
            {clients.length
              ? clients.map((id) => clientNames[id]).join(' · ')
              : tr('remote.allOff')}
          </dd>
        </>
      ) : (
        <>
          <dt>{tr('remote.workspace')}</dt>
          <dd>
            <ul className="space-y-2">
              {preview.workspaces.map((workspace) => (
                <li key={JSON.stringify([workspace.installationId, workspace.workspaceId])}>
                  <bdi className="mono text-ink">{workspace.label}</bdi> ·{' '}
                  <bdi>{clientName(workspace.harness)}</bdi>
                  {workspace.create && (
                    <span className="text-teal-d"> {tr('remote.canCreate')}</span>
                  )}
                </li>
              ))}
            </ul>
          </dd>
        </>
      )}
    </dl>
  );

  function dismiss() {
    if (!operation.current) close();
  }

  if (preview && user) {
    return (
      <ApprovalSteps
        preview={preview}
        pending={pending}
        disabled={!!recoveryError || !!pending}
        decide={decide}
        refresh={refreshPreview}
        summary={summary}
        dismiss={dismiss}
      >
        <div className="text-center brackets brackets-teal bg-teal/10 px-3 py-2">
          <p>{tr('remote.matchShortCode')}</p>
          <output
            aria-label={tr('remote.verificationCode')}
            className="block mono tracking-code text-heading text-teal-d"
          >
            {preview.userCode}
          </output>
          <p className="text-label text-mute-strong">
            {tr('remote.expiresAt', { value: time(preview.expiresAt) })}
          </p>
        </div>
        {summary}
        <p>
          {(clients?.includes('antigravity') ??
            preview.workspaces.some((w) => w.harness === 'antigravity')) && (
            <span className="block">{tr('remote.antigravityScope')}</span>
          )}
          {tr('remote.grantScopeNotice', { value: clients && tr('remote.exclusionHint') })}
        </p>
        {claude && <p>{tr('remote.claudeHookNotice')}</p>}
        <p className="border-l-2 border-amber pl-3">{tr('remote.verifyOwnRequest')}</p>
        {recoveryError && <p role="alert">{tr('remote.unverifiedAccount')}</p>}
      </ApprovalSteps>
    );
  }

  const title = device ? tr('remote.pairingComplete') : tr('remote.confirmDeviceAccess');
  return (
    <Modal open title={title} onClose={dismiss}>
      <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
        {phase.kind === 'loading' && <Loading label={tr('remote.loadingPairing')} />}
        {phase.kind === 'error' && (
          <>
            <p role="alert">{phase.message}</p>
            <div className="flex flex-wrap gap-3">
              <Button onClick={pair}>{tr('remote.enterShortCode')}</Button>
              {phase.retry && (
                <Button variant="primary" onClick={refreshPreview}>
                  {tr('remote.reviewRequest')}
                </Button>
              )}
            </div>
          </>
        )}
        {phase.kind === 'done' && (
          <>
            <div role="status" className="text-body text-ink">
              {phase.result.status === 'denied' ? (
                tr('remote.pairingDeclined')
              ) : device ? (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Icon name="check" size={18} className="text-teal-d" />
                  <span className="sr-only">{tr('remote.pairingComplete')}</span>
                  <bdi className="min-w-0 font-medium">{device.name}</bdi>
                  <span className="mono whitespace-nowrap text-teal-d">
                    #{device.id.slice(0, 8)}
                  </span>
                </div>
              ) : !claim && phase.result.confirmOnDevice ? (
                tr('remote.confirmAccountInTerminal', { value: user?.id.slice(0, 8) })
              ) : claim === undefined ? (
                tr('remote.waitForPairing')
              ) : (
                tr('remote.pairingCheckDevices')
              )}
            </div>
            {phase.result.status === 'approved' && phase.dsh && (
              <p>
                {tr('remote.desktopFirst')} <code>dsh web</code> {tr('remote.restartWebService')}
              </p>
            )}
            {phase.result.status === 'approved' && phase.claude && (
              <p>
                {tr('remote.runAfterPairing')} <code>claude</code>
                {tr('remote.joinOpenTerminal')}
              </p>
            )}
            {device && (
              <p>
                {phase.enableCollaboration
                  ? tr('remote.pairingCollaborationHint')
                  : tr('remote.pairingCollaborationOff')}
              </p>
            )}
            <div className="grid gap-3 sm:flex sm:flex-wrap">
              <Button variant="primary" onClick={close}>
                {tr('common.finish')}
              </Button>
              {device && (
                <Button onClick={() => configure(device.id)}>
                  <span className="max-sm:normal-case max-sm:tracking-normal">
                    {tr('remote.configureCollaboration')}
                  </span>
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** 与 Connector 的领取检查同频，上一笔结束后再发起下一笔。 */
const claimPollMs = 3_000;

/** undefined 等待领取，null 无法核实。恢复时设备可能早在批准前就出现在目录中。 */
function usePairingClaim(phase: Phase, api: RemoteApi, refresh: Props['refresh']) {
  const [claim, setClaim] = useState<{ id: string; after: number } | null>();
  useEffect(() => {
    if (phase.kind !== 'done' || phase.result.status !== 'approved') return;
    const { requestId, expiresAt, replaceId } = phase;
    const controller = new AbortController();
    const { signal } = controller;
    let retry: ReturnType<typeof setTimeout>;
    const deadline = Date.parse(expiresAt);
    function stop() {
      controller.abort();
      clearTimeout(retry);
      clearTimeout(expiry);
    }
    function unavailable() {
      stop();
      setClaim(null);
    }
    const expiry = setTimeout(unavailable, deadline - Date.now());
    async function check() {
      if (Date.now() >= deadline) return unavailable();
      try {
        const status = await api.authorizationStatus(requestId, signal);
        if (signal.aborted) return;
        if (Date.now() >= deadline) return unavailable();
        if (status.status === 'approved') {
          retry = setTimeout(check, claimPollMs);
          return;
        }
        if (replaceId && status.endpointId !== replaceId) return unavailable();
        stop();
        setClaim({ id: status.endpointId, after: refresh() });
      } catch {
        if (!signal.aborted) unavailable();
      }
    }
    void check();
    return stop;
  }, [api, phase, refresh]);
  return claim;
}

function TargetInfo({ target }: { target: ReplacementTarget }) {
  const tr = useUiText();
  return (
    <span className="min-w-0 flex-1">
      <span className="flex flex-wrap items-baseline gap-x-2 text-ink">
        <bdi className="min-w-0 font-medium">{target.name}</bdi>
        <span className="mono whitespace-nowrap text-teal-d">#{target.endpointId.slice(0, 8)}</span>
        {target.restricted && (
          <span className="whitespace-nowrap text-label">{tr('remote.scopeLimited')}</span>
        )}
      </span>
      <span className="block text-label text-mute-strong">
        {target.online ? tr('remote.onlineRestoreUnavailable') : tr('common.offline')} ·{' '}
        {target.lastSeenAt
          ? tr('remote.lastConnection', {
              value: new Date(target.lastSeenAt).toLocaleString(uiLocale()),
            })
          : tr('remote.noConnections')}
      </span>
    </span>
  );
}

/** 刷新、过期、切换账号或提交失败都会卸载本次选择和范围确认。 */
function ApprovalSteps({
  children,
  dismiss,
  preview,
  pending,
  disabled,
  decide,
  refresh,
  summary,
}: {
  children: React.ReactNode;
  dismiss: () => void;
  preview: AuthorizationPreview;
  pending?: 'approve' | 'deny';
  disabled: boolean;
  decide: (
    choice: PairingChoice | 'deny',
    enableCollaboration?: boolean,
    confirmScopeChange?: boolean,
  ) => void;
  refresh: () => void;
  summary: React.ReactNode;
}) {
  const tr = useUiText();
  const targets = preview.recovery?.targets ?? [];
  const matched = targets.find((t) => t.matched);
  const namesakes = targets.filter((t) => sameDeviceName(t.name, preview.name));
  const [showOthers, setShowOthers] = useState(false);
  const [choice, setChoice] = useState<ReplacementTarget | 'another'>();
  const [review, setReview] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [enableCollaboration, setEnableCollaboration] = useState(true);
  const hintId = useId();
  const collaboration = (
    <div className="border-l-2 border-teal pl-3">
      <label className="flex min-h-11 cursor-pointer items-center gap-3 font-medium text-ink">
        <input
          type="checkbox"
          className="accent-teal shrink-0"
          checked={enableCollaboration}
          disabled={disabled}
          aria-describedby={hintId}
          onChange={(e) => setEnableCollaboration(e.target.checked)}
        />
        {tr('remote.enableCollaboration')}
      </label>
      <p id={hintId} className="text-label text-mute-strong">
        {tr('remote.pairingCollaborationScope', { value: MAX_COLLABORATION_MESSAGES })}
      </p>
    </div>
  );
  const cancel = () => {
    if (pending) return;
    setReview(false);
    setConfirmed(false);
  };
  const deny = (
    <Button disabled={disabled} loading={pending === 'deny'} onClick={() => decide('deny')}>
      {tr('remote.decline')}
    </Button>
  );
  const onlineWarning = (
    <div className="space-y-1">
      <p>{tr('remote.stopBeforeRestore')}</p>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={refresh}>
        {tr('remote.refreshDevice')}
      </Button>
    </div>
  );

  // 身份明确时直接核对唯一目标。只有手动找回时才另开复核步骤，避免误换同名设备。
  const selected = matched ?? (review && typeof choice === 'object' ? choice : undefined);
  if (selected) {
    return (
      <Modal
        key="review"
        open
        title={tr('remote.restoreOriginalDevice')}
        onClose={matched ? dismiss : cancel}
      >
        <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
          {matched && children}
          <div className="bg-teal/10 p-3">
            <p className="text-label text-mute-strong">
              {matched ? tr('remote.originalDeviceMatched') : tr('remote.checkRestoreDevice')}
            </p>
            <TargetInfo target={selected} />
          </div>
          {selected.online ? onlineWarning : <p>{tr('remote.restoreEffects')}</p>}
          {!matched && (
            <>
              <h3 className="text-ink font-medium">
                {tr('remote.newScopeAndCode')}{' '}
                <span className="mono text-teal-d">{preview.userCode}</span>
              </h3>
              {summary}
            </>
          )}
          {!selected.online && selected.restricted && (
            <label className="min-h-11 flex items-center gap-3 border-l-2 border-amber pl-3 cursor-pointer">
              <input
                type="checkbox"
                className="accent-teal shrink-0"
                checked={confirmed}
                disabled={disabled}
                onChange={(e) => setConfirmed(e.target.checked)}
              />
              {tr('remote.consentToReplaceScope')}
            </label>
          )}
          {!selected.online && collaboration}
          <div className="flex flex-wrap justify-end gap-3">
            {matched ? (
              deny
            ) : (
              <Button onClick={cancel} disabled={!!pending}>
                {tr('remote.back')}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={disabled || selected.online || (selected.restricted && !confirmed)}
              loading={pending === 'approve'}
              onClick={() => decide(selected, enableCollaboration, confirmed)}
            >
              {tr('remote.restoreAndAuthorize')}
            </Button>
          </div>
        </div>
      </Modal>
    );
  }

  const sameName = namesakes.length > 0;
  const choices = showOthers ? targets : namesakes;
  return (
    <Modal key="choose" open title={tr('remote.confirmDeviceAccess')} onClose={dismiss}>
      <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
        {children}
        {!preview.recovery && <p>{tr('remote.restoreUnsupported')}</p>}
        {!!targets.length && (
          <fieldset disabled={disabled} className="min-w-0 space-y-2 border-t border-line pt-2">
            <legend className="pr-2 text-ink font-medium">
              {showOthers
                ? tr('remote.allDevicesTab')
                : sameName
                  ? tr('remote.duplicateDeviceName')
                  : tr('remote.previouslyPaired')}
            </legend>
            {!!choices.length && (
              <>
                <p>{tr('remote.chooseOriginalDevice')}</p>
                <div className="divide-y divide-line border border-line">
                  {choices.map((target) => (
                    <label
                      key={target.endpointId}
                      className={`flex items-center gap-3 px-3 py-2 min-h-11 ${target.online ? 'cursor-not-allowed' : 'cursor-pointer has-checked:bg-teal/10'}`}
                    >
                      <input
                        type="radio"
                        className="accent-teal shrink-0"
                        name="pair-method"
                        disabled={target.online}
                        checked={choice === target}
                        onChange={() => setChoice(target)}
                      />
                      <TargetInfo target={target} />
                    </label>
                  ))}
                </div>
                {choices.some((t) => t.online) && onlineWarning}
              </>
            )}
            {targets.length > namesakes.length && (
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={showOthers}
                onClick={() => {
                  setShowOthers(!showOthers);
                  setChoice(undefined);
                }}
              >
                {showOthers
                  ? sameName
                    ? tr('remote.sameNameOnly')
                    : tr('remote.backToNewDevice')
                  : tr('remote.findDifferentName')}
              </Button>
            )}
            {sameName && (
              <label className="flex items-center gap-3 min-h-11 px-3 cursor-pointer">
                <input
                  type="radio"
                  name="pair-method"
                  className="accent-teal shrink-0"
                  checked={choice === 'another'}
                  onChange={() => setChoice('another')}
                />
                {tr('remote.addSeparateDevice')}
              </label>
            )}
          </fieldset>
        )}
        {((!sameName && !showOthers) || choice === 'another') && collaboration}
        <div className="flex flex-wrap justify-end gap-3">
          {deny}
          {!sameName && !showOthers ? (
            <Button
              variant="primary"
              disabled={disabled}
              loading={pending === 'approve'}
              onClick={() => decide('new', enableCollaboration)}
            >
              {tr('remote.grantAccess')}
            </Button>
          ) : choice === 'another' ? (
            <Button
              variant="primary"
              disabled={disabled}
              loading={pending === 'approve'}
              onClick={() => decide('another', enableCollaboration)}
            >
              {tr('remote.addAndGrant')}
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={disabled || !choice}
              onClick={() => setReview(true)}
            >
              {tr('remote.reviewRestore')}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
