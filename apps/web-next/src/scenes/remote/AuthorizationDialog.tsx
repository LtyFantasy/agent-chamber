/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 远程设备授权
 * [代码职责] 登录后的链接和六位码预览、人工决定、过期与终端确认提示。
 * [权威文档] DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.9、§12.18、RH-25
 * [关键不变量] 打开链接只预览。决定绑定预览请求和原始入口，不从短码补造链接。
 * 身份匹配仅可恢复原设备，同名需本人明确选择。只恢复本人复核的离线目标与版本。
 * [关联代码] RemoteScene 按账号卸载，remote-api 校验响应，tests/remote.test.tsx 验证。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { useEffect, useRef, useState } from 'react';
import {
  discoveryHarnesses,
  sameDeviceName,
  type AuthorizationDecision,
  type AuthorizationPreview,
  type ReplacementTarget,
} from '@agent-chamber/remote-protocol';
import { useAuth } from '../../components/auth/AuthProvider';
import { HttpError } from '../../lib/http';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Loading, Modal } from '../../ui';
import { time } from './SessionInfo';
import { clientId, clientName, clientNames } from './DiscoveryEditor';

interface Props {
  api: RemoteApi;
  lookup: Parameters<RemoteApi['previewAuthorization']>[0];
  close: () => void;
  pair: () => void;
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
      dsh: boolean;
      claude: boolean;
      replacing: boolean;
    };

const expired: Phase = { kind: 'error', message: '请求已过期，请在电脑上重新发起配对。' };

function problem(error: unknown, deciding = false): Phase {
  const status = error instanceof HttpError ? error.status : undefined;
  switch (status) {
    case 400:
      return { kind: 'error', message: '配对信息无效，请重新扫码或输入六位码。' };
    case 401:
    case 403:
      return { kind: 'error', message: '当前账号无法授权，请重新登录并打开配对链接。' };
    case 409:
      return {
        kind: 'error',
        message: '设备状态有变，或配对请求已过期或已处理。请核对终端后重新查看请求。',
        retry: true,
      };
    case 404:
    case 410:
      return { kind: 'error', message: '请求不存在、已过期或已处理。请核对终端上的配对状态。' };
    case 429:
      return { kind: 'error', message: '操作过于频繁，请稍后再试。', retry: true };
    default:
      return {
        kind: 'error',
        retry: true,
        message: deciding
          ? '暂时无法确认提交结果，请先查看电脑上的配对状态。'
          : '无法读取配对请求，请检查网络后重试。',
      };
  }
}

export function AuthorizationDialog({ api, lookup, close, pair }: Props) {
  const { user, recoveryError } = useAuth();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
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

  async function decide(choice: PairingChoice | 'deny', confirmScopeChange = false) {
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
        setPhase({ kind: 'done', result, dsh, claude, replacing: !!target });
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
      <dt>当前账号</dt>
      <dd>
        <bdi className="text-ink font-medium">{user.name}</bdi>
        <bdi className="block text-mute-strong">{user.email}</bdi>
      </dd>
      <dt>设备</dt>
      <dd className="text-ink font-medium">
        <bdi>{preview.name}</bdi>
      </dd>
      {clients ? (
        <>
          <dt>发现范围</dt>
          <dd className="text-ink font-medium">此设备上所有现有和新增项目</dd>
          <dt>客户端</dt>
          <dd>{clients.length ? clients.map((id) => clientNames[id]).join('、') : '全部关闭'}</dd>
        </>
      ) : (
        <>
          <dt>工作区</dt>
          <dd>
            <ul className="space-y-2">
              {preview.workspaces.map((workspace) => (
                <li key={JSON.stringify([workspace.installationId, workspace.workspaceId])}>
                  <bdi className="mono text-ink">{workspace.label}</bdi> ·{' '}
                  <bdi>{clientName(workspace.harness)}</bdi>
                  {workspace.create && <span className="text-teal-d"> · 可新建会话</span>}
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
          <p>请与电脑上的六位码核对</p>
          <output
            aria-label="配对核对码"
            className="block mono tracking-code text-heading text-teal-d"
          >
            {preview.userCode}
          </output>
          <p className="text-label text-mute-strong">{time(preview.expiresAt)} 到期</p>
        </div>
        {summary}
        <p>
          当前账号可远程操作以上会话。Chamber 会同步摘要，打开会话时同步消息和工具输出。
          {clients && '可在「设备」中排除客户端和项目。'}
        </p>
        {claude && (
          <p>
            连接器会为当前用户一次性配置 Claude Code
            hooks，用于同步会话、传递外部消息和处理可核实的原生审批。
          </p>
        )}
        <p className="border-l-2 border-amber pl-3">
          仅同意本人发起且信息一致的请求。切换账号后，请重新扫码或输入六位码。
        </p>
        {recoveryError && <p role="alert">账号尚未验证，请关闭此窗口并重新验证会话。</p>}
      </ApprovalSteps>
    );
  }

  return (
    <Modal open title="确认设备授权" onClose={dismiss}>
      <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
        {phase.kind === 'loading' && <Loading label="正在读取配对请求" />}
        {phase.kind === 'error' && (
          <>
            <p role="alert">{phase.message}</p>
            <div className="flex flex-wrap gap-3">
              <Button onClick={pair}>输入六位码</Button>
              {phase.retry && (
                <Button variant="primary" onClick={refreshPreview}>
                  重新查看请求
                </Button>
              )}
            </div>
          </>
        )}
        {phase.kind === 'done' && (
          <>
            <p role="status" className="text-body text-ink">
              {phase.result.status === 'denied'
                ? '已拒绝这次配对请求。'
                : phase.result.confirmOnDevice
                  ? `已同意授权。请在电脑终端核对账号并确认。账号标识为 #${user?.id.slice(0, 8)}，一致时输入 Y 并按回车。`
                  : '已同意授权。请保持电脑终端打开，等待设备完成配对。'}
            </p>
            {phase.replacing && (
              <p>
                恢复完成后，Agent 协作将暂停，旧会话绑定会清除。需要协作时，请在设备设置中重新开启
                Agent 协作，再绑定会话。
              </p>
            )}
            {phase.result.status === 'approved' && phase.dsh && (
              <p>
                Windows 和 macOS 优先连接桌面版。配对后请保存工作，退出并重新打开 DeepSeek Harness
                Desktop 一次，让插件生效。使用 <code>dsh web</code> 的 Linux 和 macOS
                用户请重开已运行的 Web 服务。
              </p>
            )}
            {phase.result.status === 'approved' && phase.claude && (
              <p>
                配对完成后照常运行 <code>claude</code>。已打开的终端可在下次输入后接入。
              </p>
            )}
            <Button variant="primary" onClick={close}>
              完成
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}

function TargetInfo({ target }: { target: ReplacementTarget }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="flex flex-wrap items-baseline gap-x-2 text-ink">
        <bdi className="min-w-0 font-medium">{target.name}</bdi>
        <span className="mono whitespace-nowrap text-teal-d">#{target.endpointId.slice(0, 8)}</span>
        {target.restricted && <span className="whitespace-nowrap text-label">已限制范围</span>}
      </span>
      <span className="block text-label text-mute-strong">
        {target.online ? '在线，暂不能恢复' : '离线'} ·{' '}
        {target.lastSeenAt
          ? '最近连接 ' + new Date(target.lastSeenAt).toLocaleString('zh-CN')
          : '暂无连接记录'}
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
  decide: (choice: PairingChoice | 'deny', confirmScopeChange?: boolean) => void;
  refresh: () => void;
  summary: React.ReactNode;
}) {
  const targets = preview.recovery?.targets ?? [];
  const matched = targets.find((t) => t.matched);
  const namesakes = targets.filter((t) => sameDeviceName(t.name, preview.name));
  const [showOthers, setShowOthers] = useState(false);
  const [choice, setChoice] = useState<ReplacementTarget | 'another'>();
  const [review, setReview] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const cancel = () => {
    if (pending) return;
    setReview(false);
    setConfirmed(false);
  };
  const deny = (
    <Button disabled={disabled} loading={pending === 'deny'} onClick={() => decide('deny')}>
      拒绝
    </Button>
  );
  const onlineWarning = (
    <div className="space-y-1">
      <p>要恢复在线设备，请先在原电脑上停止连接器，再刷新状态。</p>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={refresh}>
        刷新设备状态
      </Button>
    </div>
  );

  // 身份明确时直接核对唯一目标。只有手动找回时才另开复核步骤，避免误换同名设备。
  const selected = matched ?? (review && typeof choice === 'object' ? choice : undefined);
  if (selected) {
    return (
      <Modal key="review" open title="恢复原设备" onClose={matched ? dismiss : cancel}>
        <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
          {matched && children}
          <div className="bg-teal/10 p-3">
            <p className="text-label text-mute-strong">
              {matched ? '已匹配这台电脑的原设备' : '请核对要恢复的设备'}
            </p>
            <TargetInfo target={selected} />
          </div>
          {selected.online ? (
            onlineWarning
          ) : (
            <p>
              恢复后保留原设备名称和标识，旧授权失效，原云端历史仅供查看。Agent
              协作将暂停，旧会话绑定会清除。需要时请重新开启 Agent 协作并绑定会话。
            </p>
          )}
          {!matched && (
            <>
              <h3 className="text-ink font-medium">
                新授权范围 · 核对码 <span className="mono text-teal-d">{preview.userCode}</span>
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
              我同意用以上范围取代旧设备的限制，可能会开放更多项目或客户端。
            </label>
          )}
          <div className="flex flex-wrap justify-end gap-3">
            {matched ? (
              deny
            ) : (
              <Button onClick={cancel} disabled={!!pending}>
                返回
              </Button>
            )}
            <Button
              variant="primary"
              disabled={disabled || selected.online || (selected.restricted && !confirmed)}
              loading={pending === 'approve'}
              onClick={() => decide(selected, confirmed)}
            >
              确认恢复并授权
            </Button>
          </div>
        </div>
      </Modal>
    );
  }

  const sameName = namesakes.length > 0;
  const choices = showOthers ? targets : namesakes;
  return (
    <Modal key="choose" open title="确认设备授权" onClose={dismiss}>
      <div className="space-y-4 text-body-small text-ink2 [overflow-wrap:anywhere]">
        {children}
        {!preview.recovery && (
          <p>此请求不支持恢复原设备。若是在原电脑上重装，请先更新连接器再配对。</p>
        )}
        {!!targets.length && (
          <fieldset disabled={disabled} className="min-w-0 space-y-2 border-t border-line pt-2">
            <legend className="pr-2 text-ink font-medium">
              {showOthers ? '所有设备' : sameName ? '发现同名设备' : '曾经配对过这台电脑？'}
            </legend>
            {!!choices.length && (
              <>
                <p>如在原电脑上重装，请核对标识和最近连接时间，选择要恢复的设备。</p>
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
                {showOthers ? (sameName ? '只看同名设备' : '返回新设备授权') : '找回其他名称的设备'}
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
                这是另一台设备，保留原设备并新增
              </label>
            )}
          </fieldset>
        )}
        <div className="flex flex-wrap justify-end gap-3">
          {deny}
          {!sameName && !showOthers ? (
            <Button
              variant="primary"
              disabled={disabled}
              loading={pending === 'approve'}
              onClick={() => decide('new')}
            >
              同意授权
            </Button>
          ) : choice === 'another' ? (
            <Button
              variant="primary"
              disabled={disabled}
              loading={pending === 'approve'}
              onClick={() => decide('another')}
            >
              新增设备并授权
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={disabled || !choice}
              onClick={() => setReview(true)}
            >
              核对恢复
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
