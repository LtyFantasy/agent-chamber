import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  canResumeNative,
  needsAccessConfirmation,
  supportsControl,
  type RemoteAction,
  type RemoteEndpoint,
  type RemoteMessage,
  type RemoteSession,
  type RemoteTurnOutcome,
} from '@agent-chamber/remote-protocol';
import { MarkdownContent, type MarkdownContentProps } from '../../components/MarkdownContent';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Icon, IconButton, Loading, Modal, StatusDot, Tag } from '../../ui';
import { SessionComposer } from './SessionComposer';
import {
  GoalSummary,
  NativeSessionInfo,
  RenameSessionDialog,
  SubagentSummary,
} from './NativeSessionInfo';
import { clientName } from './DiscoveryEditor';
import { cn } from '../../utils/cn';
import { useSnapshot, type useDirectory } from './use-remote';
import {
  executeOnce,
  newCommandId,
  awaiting,
  blocksInput,
  canRequestOpen,
  supportsOpen,
  type Commands,
} from './use-commands';
import { project, Receipt, sessionPhase, SessionStatus, time } from './SessionInfo';
import {
  accessLabels,
  controlReason,
  MobileContext,
  SessionControls,
  type ControlPanel,
} from './SessionControls';
import { AttachmentPicker, DraftAttachments, useDraftAttachments } from './DraftAttachments';
import { MessageAttachments, type MediaTarget } from './MessageAttachments';
import { timelineRows, ToolCalls } from './ToolCalls';

interface Props {
  mobile: boolean;
  directoryToggle: ReactNode;
  api: RemoteApi;
  device: RemoteEndpoint;
  session: RemoteSession;
  renameTarget?: RemoteSession;
  rename: (target?: RemoteSession) => void;
  commands: Commands;
  revision: number;
  directoryRevision: number;
  onlineRevision: number;
  heading: RefObject<HTMLHeadingElement | null>;
  live: boolean;
  usable: boolean;
  back: () => void;
  clear: () => void;
  refresh: () => void;
  remove: ReturnType<typeof useDirectory>['remove'];
}

const roles = { assistant: '助手', tool: '工具', user: '你', system: '系统' };
// 原生正文不能决定附件归属或本机路径。仅保留可识别的外链，文件以设备上报的卡片为准。
// allow 使下方纯文本 img 渲染器接管所有图片，避免默认过滤器为同源 Topic 附件发出请求。
const remoteMarkdown: MarkdownContentProps['components'] = {
  a: ({ href, children, title }) =>
    href && /^(?:https?:\/\/|mailto:)/i.test(href) ? (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span>{alt || '图片引用'}</span>,
};
/** 原生思考块只由设备标记。保留原文，不解析其中的 HTML、链接或指令。 */
function AssistantBody({ message }: { message: RemoteMessage }) {
  const { text, reasoningRanges } = message;
  const markdown = (content: string, start: number) => (
    <MarkdownContent
      key={start}
      content={content}
      components={remoteMarkdown}
      externalImages="allow"
    />
  );
  if (!reasoningRanges?.length) return markdown(text, 0);
  const blocks: ReactNode[] = [];
  let offset = 0;
  for (const [start, end] of reasoningRanges) {
    // A long native row can arrive in parts. Only render the prefix received so far.
    if (start >= text.length) break;
    if (start < offset || end <= start) return markdown(text, 0);
    if (start > offset) blocks.push(markdown(text.slice(offset, start), offset));
    const content = text.slice(start, end);
    blocks.push(
      <details
        key={'reasoning-' + start}
        open
        className="my-2 border-l-2 border-line pl-3 text-body-small text-ink2"
      >
        <summary className="cursor-pointer py-1 text-label text-teal-d">思考</summary>
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{content}</div>
      </details>,
    );
    offset = end;
  }
  if (offset < text.length) blocks.push(markdown(text.slice(offset), offset));
  return <>{blocks}</>;
}

const Message = memo(
  function Message({
    message: m,
    ended,
    target,
  }: {
    message: RemoteMessage;
    ended: boolean;
    target: MediaTarget;
  }) {
    const user = m.role === 'user';
    const body =
      m.role === 'assistant' ? (
        <AssistantBody message={m} />
      ) : (
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</div>
      );
    return (
      <article
        className={cn(
          'min-w-0 text-body text-ink',
          user &&
            'ml-auto w-fit max-w-[92%] sm:max-w-[min(85%,52rem)] bg-teal/10 rounded-xl rounded-tr-sm px-3 sm:px-4 py-2',
          m.role === 'assistant' &&
            '[&>div>p:first-child]:mt-0 [&>div>p:last-child]:mb-0 [&>div>:is(p,ul,ol,blockquote)]:max-w-[52rem]',
        )}
      >
        <header className="flex items-center flex-wrap gap-2 text-code text-mute-strong mb-1">
          {!user && (
            <Icon
              name={m.role === 'assistant' ? 'bot' : 'info'}
              size={15}
              className="text-teal-d"
            />
          )}
          <strong className="text-teal-d">{roles[m.role]}</strong>
          <time dateTime={m.at}>{time(m.at)}</time>
          {m.status !== 'completed' &&
            !(ended && (m.status === 'streaming' || m.status === 'interrupted')) && (
              <Tag tone={m.status === 'streaming' ? 'teal' : 'amber'}>
                {m.status === 'streaming' ? '生成中' : m.status === 'failed' ? '失败' : '已中断'}
              </Tag>
            )}
          {m.truncated && <Tag tone="amber">已截断</Tag>}
        </header>
        {m.text &&
          (m.text.length > 5000 && !m.reasoningRanges?.length ? (
            <details className="border border-line bg-input px-3 text-body-small">
              <summary className="cursor-pointer truncate min-h-11 py-3 sm:min-h-0 sm:py-2">
                {m.text.slice(0, 96) || '查看详情'}
              </summary>
              <div
                className="max-h-80 overflow-auto pt-3"
                role="region"
                aria-label="展开的输出"
                tabIndex={0}
              >
                {body}
              </div>
            </details>
          ) : (
            body
          ))}
        <MessageAttachments message={m} target={target} />
      </article>
    );
  },
  (a, b) => {
    const x = a.message,
      y = b.message;
    return (
      a.ended === b.ended &&
      a.target.api === b.target.api &&
      a.target.reason === b.target.reason &&
      a.target.session.runtimeId === b.target.session.runtimeId &&
      JSON.stringify(x.attachments) === JSON.stringify(y.attachments) &&
      JSON.stringify(x.reasoningRanges) === JSON.stringify(y.reasoningRanges) &&
      x.text === y.text &&
      x.status === y.status &&
      x.at === y.at &&
      x.truncated === y.truncated &&
      x.role === y.role
    );
  },
);

function Outcome({ outcome, detached }: { outcome: RemoteTurnOutcome; detached?: boolean }) {
  return (
    <p className="flex items-center gap-2 text-label text-mute-strong [overflow-wrap:anywhere]">
      <Tag tone={outcome.status === 'failed' ? 'rose' : 'amber'}>
        {outcome.status === 'failed' ? '轮次失败' : '轮次已中断'}
      </Tag>
      {detached && <span className="min-w-0">轮次 ID · {outcome.turnId}</span>}
    </p>
  );
}

/** 只在用户仍停在底部时跟随输出。向前分页保留视口，不把历史变化当作新消息。 */
function Timeline({
  history,
  tools,
  target,
  readDevice,
}: {
  history: ReturnType<typeof useSnapshot>;
  tools?: ReactNode;
  readDevice?: (token: string, signal: AbortSignal) => Promise<boolean>;
  target: MediaTarget;
}) {
  const { snapshot, older, paging, pageError } = history;
  const view = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const [unseen, setUnseen] = useState(false);
  const [away, setAway] = useState(false);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [scrolling, setScrolling] = useState(false);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(idle.current), []);
  const rows = timelineRows(snapshot?.messages ?? [], expanded);
  const trackPosition = useCallback((el: HTMLDivElement) => {
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
    setAway(!follow.current);
    if (follow.current) setUnseen(false);
  }, []);
  // 只为刚打开的内容露出开头。展开历史时不跟随尾部，更不能滚动外层页面。
  const layout = useCallback(
    (button?: HTMLButtonElement, opening?: boolean) => {
      const el = view.current;
      if (!el || anchor.current) return;
      if (button) {
        const viewport = el.getBoundingClientRect();
        const row = button.getBoundingClientRect();
        if (opening) {
          // 留出约三行，以及列表顶部固定的收起入口。
          const preview = Math.min(row.height * 3, el.clientHeight / 2);
          const delta = Math.min(
            row.top - viewport.top - row.height,
            row.bottom + preview - viewport.bottom,
          );
          if (delta > 0) el.scrollTop += delta;
        } else if (row.top < viewport.top) {
          // 从长列表中间收起后，保持点击的标题可见。
          el.scrollTop += row.top - viewport.top;
        }
      }
      trackPosition(el);
    },
    [trackPosition],
  );
  const tail = snapshot?.messages.at(-1);
  // 原生轮次可能只有用户输入，甚至尚无消息。每轮只在最后一条消息后标一次。
  const lastMessage = new Map(snapshot?.messages.map((m) => [m.turnId, m.messageId]));
  const outcomes = snapshot?.turnOutcomes ?? [];
  const byTurn = new Map(outcomes.map((o) => [o.turnId, o]));
  const lastOutcome = outcomes.at(-1);
  // 最新页还带有最近的终态，较早且没有对应消息的记录折叠在一起。
  const detached = outcomes.filter((o) => o.status !== 'completed' && !lastMessage.has(o.turnId));
  const latestDetached = detached.at(-1) === lastOutcome ? detached.pop() : undefined;
  // 收到回执、手机键盘弹出或切换主题时，可视高度也会改变。仅对原先在底部的读者跟随。
  useLayoutEffect(() => {
    const el = view.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const resize = new ResizeObserver(() => {
      if (follow.current && !anchor.current) el.scrollTop = el.scrollHeight;
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  const latest = () => {
    const el = view.current;
    if (el) el.scrollTop = el.scrollHeight;
    follow.current = true;
    setAway(false);
    setUnseen(false);
  };
  useLayoutEffect(() => {
    const el = view.current;
    if (!el || !anchor.current || paging) return;
    el.scrollTop = anchor.current.top + el.scrollHeight - anchor.current.height;
    anchor.current = null;
  }, [paging]);
  useLayoutEffect(() => {
    if (follow.current) latest();
    else if (tail || lastOutcome) setUnseen(true);
  }, [tail?.messageId, tail?.text, tail?.status, lastOutcome?.turnId, lastOutcome?.status]);
  return (
    <div
      className="group/timeline relative flex min-h-0 flex-1 flex-col"
      data-scrolling={scrolling || undefined}
    >
      <div
        ref={view}
        role="region"
        tabIndex={0}
        aria-label="会话消息"
        data-session-timeline
        className={cn(
          'min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 sm:px-5 lg:px-7 py-4 space-y-4 sm:space-y-5 [overflow-anchor:none] [scrollbar-gutter:stable]',
          // 避免浏览器把目录手势变成历史后退。代码块和表格保留自己的横向滚动容器。
          'max-md:[touch-action:pan-y_pinch-zoom]',
          tools && 'pb-14 scroll-pb-14',
        )}
        onScroll={(event) => {
          trackPosition(event.currentTarget);
          if (!tools) return;
          clearTimeout(idle.current);
          setScrolling(!follow.current);
          if (!follow.current) idle.current = setTimeout(() => setScrolling(false), 420);
        }}
      >
        {(snapshot?.nextCursor ||
          (snapshot?.session.capabilities.historyPage && readDevice) ||
          paging) && (
          <div className="text-center">
            <Button
              size="sm"
              icon="history"
              loading={paging}
              onClick={() => {
                const el = view.current;
                if (el) anchor.current = { height: el.scrollHeight, top: el.scrollTop };
                void older(readDevice);
              }}
            >
              更早的消息
            </Button>
            {pageError && <p role="alert">{pageError}</p>}
          </div>
        )}
        {snapshot?.session.incomplete && (
          <p className="text-center">部分历史尚未同步，以下仅显示可用记录。</p>
        )}
        {rows.map(({ key, last: message, calls }) => {
          const outcome = message.turnId ? byTurn.get(message.turnId) : undefined;
          return (
            <Fragment key={key}>
              {calls ? (
                <ToolCalls
                  calls={calls}
                  outcome={outcome}
                  target={target}
                  layout={layout}
                  open={expanded.has(key)}
                  toggle={() =>
                    setExpanded((current) => {
                      const next = new Set(current);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                />
              ) : (
                <Message message={message} ended={!!outcome} target={target} />
              )}
              {outcome &&
                outcome.status !== 'completed' &&
                lastMessage.get(outcome.turnId) === message.messageId && (
                  <Outcome outcome={outcome} />
                )}
            </Fragment>
          );
        })}
        {snapshot && !snapshot.messages.length && (
          <p className="text-center text-mute-strong">暂无已同步消息</p>
        )}
        {(latestDetached || detached.length > 0) && (
          <div className="space-y-2 border-t border-line pt-3">
            <p className="text-label text-mute-strong">未在当前消息中显示的轮次</p>
            {latestDetached && <Outcome outcome={latestDetached} detached />}
            {detached.length > 0 && (
              <details>
                <summary className="cursor-pointer max-sm:py-2">查看更早的中断和失败记录</summary>
                {detached.map((outcome) => (
                  <Outcome key={outcome.turnId} outcome={outcome} detached />
                ))}
              </details>
            )}
          </div>
        )}
        {!snapshot && !history.error && <Loading label="正在读取会话" />}
      </div>
      {/* 回到底部不占据布局。淡出时立即让出触控和焦点。 */}
      <button
        type="button"
        aria-label={unseen ? '查看最新内容' : '回到底部'}
        title={unseen ? '查看最新内容' : '回到底部'}
        aria-hidden={!away}
        disabled={!away}
        className="absolute bottom-1.5 left-1/2 z-10 grid size-11 -translate-x-1/2 place-items-center rounded-full cursor-pointer motion-safe:transition-opacity motion-safe:duration-150 disabled:pointer-events-none disabled:opacity-0"
        onClick={(event) => {
          if (event.detail === 0) view.current?.focus({ preventScroll: true });
          latest();
        }}
      >
        <span
          aria-hidden="true"
          className="relative grid size-9 place-items-center rounded-full border border-line bg-paper/90 text-ink2 shadow-lift backdrop-blur-panel active:bg-paper"
        >
          <Icon name="arrow" size={20} stroke={1.9} className="rotate-90" />
          {unseen && (
            <span className="absolute right-0 top-0 size-2.5 rounded-full border-2 border-paper bg-teal" />
          )}
        </span>
      </button>
      {tools}
    </div>
  );
}

const modes = { steer: '本轮插话', native: '原生发送', queue: '下一轮排队', none: '' };
export function sendLabel(s: RemoteSession) {
  if (!s.capabilities.send || s.approvals.length > 0) return '';
  if (s.phase === 'idle' && s.turnId === null) return '发送';
  return s.phase === 'active' && s.turnId ? modes[s.capabilities.busySend] : '';
}

const sandboxLabels = {
  readOnly: '只读',
  workspaceWrite: '工作区可写',
  dangerFullAccess: '完全访问',
  externalSandbox: '外部沙箱',
  unknown: '沙箱未知',
};
const approvalLabels = {
  never: '从不审批',
  'on-request': '按需审批',
  'on-failure': '失败时审批',
  untrusted: '不受信任时审批',
  granular: '分类审批',
  unknown: '审批策略未知',
};
const claudeLabels = {
  default: '手动审批（default）',
  plan: accessLabels.plan,
  auto: '自动审批（auto）',
  acceptEdits: accessLabels.acceptEdits,
  bypassPermissions: '跳过审批（bypassPermissions）',
  dontAsk: '不询问（dontAsk）',
};

/** 目录与快照独立刷新。仅在两者指向同一发送目标和策略时允许提交。 */
function sendScope(s: RemoteSession) {
  return JSON.stringify([
    s.endpointId,
    s.id,
    s.installationId,
    s.workspaceId,
    s.runtimeId,
    s.phase,
    s.turnId,
    sendLabel(s),
    s.capabilities.access?.sandbox,
    s.capabilities.access?.approval,
    s.capabilities.access?.nativeMode,
    s.capabilities.access?.claudeMode,
    s.capabilities.claude,
    s.capabilities.offline,
    s.capabilities.resume,
    s.capabilities.media,
    s.capabilities.controls?.compaction?.status,
  ]);
}

/** 目录和快照可能跨越设备替换。任一读到归档标记就卸载写入面，只保留云端分页。 */
export function SessionPane(props: Props) {
  const { api, session, revision, remove, device, heading, back, refresh } = props;
  const client = project(device, session)?.harness;
  const history = useSnapshot(
    api,
    session.id,
    revision,
    remove,
    client === 'deepseek-harness' || client === 'kimi-desktop' || client === 'kimi-web',
  );
  const archived = history.snapshot?.session.archivedWorkspace ?? session.archivedWorkspace;
  if (!archived) return <CurrentSession {...props} history={history} />;
  return (
    <div className="min-h-0 min-w-0 flex flex-col bg-paper/60">
      <header className="flex items-center gap-2 border-b border-line bg-paper px-2 py-2 sm:px-4">
        <IconButton
          name="back"
          aria-label="返回会话列表"
          onClick={back}
          className="shrink-0 min-w-11 min-h-11 border-transparent md:hidden"
        />
        {props.directoryToggle}
        <div className="min-w-0 flex-1">
          <h2 ref={heading} tabIndex={-1} className="truncate text-step-15 font-medium text-ink">
            {session.title || '未命名会话'}
          </h2>
          <p className="flex gap-2 text-code text-mute-strong">
            <span className="shrink-0 text-ink">替换前 · 只读</span>
            <bdi className="truncate">
              {device.name} · {clientName(archived.harness)} · {archived.label}
            </bdi>
          </p>
        </div>
      </header>
      <Timeline
        history={history}
        target={{ api, session, reason: '替换前的会话仅保留已同步的内容。' }}
      />
      {history.error && (
        <div role="alert" className="p-3">
          {history.error}{' '}
          <Button size="sm" onClick={refresh}>
            重试
          </Button>
        </div>
      )}
    </div>
  );
}

function CurrentSession({
  api,
  mobile,
  device,
  session,
  renameTarget,
  rename,
  history,
  directoryRevision,
  onlineRevision,
  commands,
  heading,
  live,
  usable,
  refresh,
  back,
  directoryToggle,
  clear,
}: Props & { history: ReturnType<typeof useSnapshot> }) {
  const [panel, setPanel] = useState<ControlPanel>();
  const s = history.snapshot?.session ?? session;
  const w = project(device, s);
  const harness = w ? clientName(w.harness) : s.installationId;
  const pending = commands.operations[s.id];
  const locked = awaiting(pending);
  const opening = pending?.request.action.kind === 'open' && pending.result.state !== 'applied';
  const lostTarget =
    pending?.result.state === 'rejected' &&
    (pending.result.reason === 'open_required' || pending.result.reason === 'stale_target');
  const verifyAfter = Math.max(onlineRevision, pending?.verifyAfter ?? 0);
  // 回执和设备心跳都不是最新会话快照。重连前发起的读即便更晚返回也不能解锁。
  const current =
    usable &&
    !history.error &&
    !!history.snapshot &&
    directoryRevision >= verifyAfter &&
    history.snapshotRevision >= verifyAfter &&
    device.online &&
    !!w &&
    device.id === s.endpointId &&
    session.installationId === s.installationId &&
    session.workspaceId === s.workspaceId &&
    session.runtimeId === s.runtimeId;
  const label = sendLabel(s);
  const draft = commands.drafts[s.id] ?? '';
  const scope = sendScope(s);
  const aligned = current && scope === sendScope(session);
  const controls = s.capabilities.controls;
  const claude = s.capabilities.claude;
  const offline = s.capabilities.offline;
  // 尚未附着的目录条目也可能显示空闲或执行中。审批、追问和压缩期间同样不能发送，
  // 但仍须保留已连接会话的专用操作。
  const catalogueOnly =
    !s.capabilities.send &&
    !s.turnId &&
    !s.approvals.length &&
    controls?.compaction?.status !== 'running';
  const needsOpen =
    opening ||
    lostTarget ||
    (offline
      ? offline === 'catalog'
      : claude
        ? claude === 'catalog'
        : s.phase === 'unloaded' || catalogueOnly);
  // History and waiting can page while the device is reachable. Neither can send or approve.
  const readable = aligned && !needsOpen;
  const connected = readable && !offline && (!claude || claude === 'live');
  const available = connected && !locked;
  const resume =
    readable && !locked && canResumeNative(s) && !s.approvals.length && !session.approvals.length;
  const { observeCompact } = commands;
  useEffect(() => observeCompact(s), [s, observeCompact]);
  const compactions = Object.entries(commands.operations).filter(
    ([, op]) =>
      op.request.action.kind === 'compact' &&
      'sessionId' in op.request &&
      op.request.sessionId === s.id &&
      op.endpointId === s.endpointId,
  );
  const compactPending = compactions.some(([, op]) => blocksInput(op, s));
  const ready = available && !compactPending && controls?.compaction?.status !== 'running';
  const attachments = useDraftAttachments(api, s, commands, ready && label ? scope : undefined);
  const uploading = !!attachments.progress;
  const media = s.capabilities.media;
  const hasFiles = attachments.files.length > 0;
  const slash = draft.trim() === '/compact';
  const controlAvailable =
    available &&
    !uploading &&
    !compactPending &&
    JSON.stringify(controls) === JSON.stringify(session.capabilities.controls);
  const reason = controlReason(s, controlAvailable);
  const unchecked = compactions.some(
    ([, op]) =>
      (op.result.state === 'unknown' ||
        op.result.state === 'accepted' ||
        op.result.state === 'pending') &&
      'sessionId' in op.request &&
      op.request.expectedRuntimeId === s.runtimeId,
  );
  const compactReason =
    reason ||
    (unchecked
      ? '上次压缩仍在核对中，请先确认结果。'
      : !controls?.compact
        ? '当前设备不支持原生压缩。'
        : '');
  const reconnect =
    aligned &&
    needsOpen &&
    supportsOpen(session) &&
    canRequestOpen(s, pending) &&
    !uploading &&
    !compactPending &&
    controls?.compaction?.status !== 'running';
  const slashReason = hasFiles ? '压缩命令不能带附件，请先移除附件。' : compactReason;
  const compact = (fromDraft = false) => {
    if (compactReason || !supportsControl(s.capabilities, { kind: 'compact' })) return;
    commands.submit(device.id, { kind: 'compact' }, s);
    if (fromDraft) commands.setDraft(s.id, '');
  };
  const resumeDraft = resume && offline === 'history' && !uploading && !hasFiles && !compactPending;
  const canSend = slash
    ? !slashReason
    : resumeDraft
      ? !!draft.trim()
      : ready && !uploading && !!label && (!!draft.trim() || hasFiles) && attachments.compatible;
  const access = s.capabilities.access;
  const unknownAccess = needsAccessConfirmation(access);
  // 原生模式不能推导为 Codex 沙箱或审批组合。目录与快照必须确认同一档位。
  const nativeMode = access?.nativeMode;
  const claudeMode = access?.claudeMode;
  const accessLabel = claude
    ? 'Claude Code · ' + (claudeMode ? claudeLabels[claudeMode] : '权限未知')
    : nativeMode
      ? 'Kimi · ' + accessLabels[nativeMode]
      : sandboxLabels[access?.sandbox ?? 'unknown'];
  const accessDetail = claude
    ? accessLabel
    : nativeMode
      ? accessLabel + (nativeMode === 'yolo' ? ' · 操作可能跳过审批' : '')
      : accessLabel + ' · ' + approvalLabels[access?.approval ?? 'unknown'];
  const permissions = (
    <p
      className={cn(
        'text-code [overflow-wrap:anywhere]',
        unknownAccess ||
          access?.sandbox === 'dangerFullAccess' ||
          nativeMode === 'yolo' ||
          claudeMode === 'bypassPermissions'
          ? 'border-l-2 border-amber pl-2 font-medium text-ink'
          : 'text-ink2',
      )}
    >
      {connected ? '原生权限' : '上次同步权限'} · {accessDetail}
    </p>
  );
  const [confirmation, setConfirmation] = useState<string>();
  // 流式输出无需重新确认。目标、权限、发送方式或草稿一旦变化，旧确认立即失效。
  const intent =
    connected && canSend && !slash && unknownAccess
      ? JSON.stringify([
          scope,
          device.name,
          w?.label,
          s.title,
          draft,
          attachments.files.map((f) => f.key),
        ])
      : undefined;
  if (confirmation && confirmation !== intent) setConfirmation(undefined);
  // AGENT-CODE-HOOK · plans/remote-harness-sessions-prototype.md §12.29
  // 首次调用只恢复原会话。意图仅存于当前页面内存，既不入队，也不在重连时补投。
  const deferred = useRef<{
    commandId: string;
    original: RemoteSession;
    onlineRevision: number;
    draft: string;
    expires: number;
  } | null>(null);
  const cancelDraftSend = () => {
    deferred.current = null;
  };
  useEffect(() => {
    window.addEventListener('offline', cancelDraftSend);
    document.addEventListener('visibilitychange', cancelDraftSend);
    return () => {
      window.removeEventListener('offline', cancelDraftSend);
      document.removeEventListener('visibilitychange', cancelDraftSend);
      cancelDraftSend();
    };
  }, []);
  const send = (confirmed = false) => {
    if (!canSend) return;
    if (slash) return compact(true);
    if (resumeDraft) {
      if (confirmed || deferred.current || document.hidden) return;
      const commandId = commands.submit(device.id, { kind: 'open', resume: true }, s);
      if (commandId)
        deferred.current = {
          commandId,
          original: s,
          onlineRevision,
          draft,
          expires: Date.now() + 30000,
        };
      return;
    }
    if (unknownAccess && !confirmed) {
      setConfirmation(intent);
      return;
    }
    if (confirmed && (!confirmation || confirmation !== intent)) return;
    setConfirmation(undefined);
    void attachments.send((items) =>
      commands.submit(
        device.id,
        {
          kind: 'send',
          mode: s.phase === 'active' && s.capabilities.busySend === 'steer' ? 'steer' : 'auto',
          text: draft.trim(),
          ...(items.length && { attachments: items }),
          ...(confirmed && { confirmUnknownAccess: true as const }),
          expectedTurnId: s.turnId,
        },
        s,
      ),
    );
  };
  // 每次渲染都核对两个独立读回的版本。先消耗意图，避免重复渲染、迟到回执或用户切换会话后发送。
  useEffect(() => {
    const intent = deferred.current;
    if (!intent) return;
    const { commandId, original } = intent;
    if (
      !usable ||
      !device.online ||
      history.error ||
      document.hidden ||
      onlineRevision !== intent.onlineRevision ||
      Date.now() >= intent.expires ||
      draft !== intent.draft ||
      hasFiles ||
      uploading ||
      !w ||
      original.id !== s.id ||
      original.endpointId !== device.id ||
      original.installationId !== s.installationId ||
      original.workspaceId !== s.workspaceId ||
      pending?.request.commandId !== commandId ||
      pending.result.commandId !== commandId ||
      pending.request.action.kind !== 'open' ||
      !pending.request.action.resume
    )
      return cancelDraftSend();
    if (pending.result.state === 'pending') return;
    if (
      pending.result.state !== 'applied' ||
      !pending.verifyAfter ||
      pending.result.sessionId !== s.id ||
      !pending.result.resumedRuntimeId ||
      pending.result.resumedRuntimeId === original.runtimeId
    )
      return cancelDraftSend();
    if (directoryRevision < verifyAfter || history.snapshotRevision < verifyAfter) return;
    cancelDraftSend();
    // 新权限未知则仍走原有的单条确认。不能把恢复前的普通发送变成插话或排队。
    if (
      ready &&
      canSend &&
      s.phase === 'idle' &&
      !s.turnId &&
      pending.result.resumedRuntimeId === s.runtimeId
    )
      send();
  });
  const readOnly = () => {
    if (!usable || history.error) return '等待重新同步。';
    if (!device.online) return '设备离线，仅可查看已同步的内容。';
    if (!w) return '工作区未授权，仅可查看历史。';
    if (opening) return ''; // 原因与查询入口由回执统一展示。
    if (!aligned) return '正在同步会话状态…';
    if (offline === 'catalog') return '打开后可读取电脑上的历史。';
    if (offline === 'history')
      return resume
        ? '发送时会在电脑上恢复原会话，必要时启动应用。'
        : '这条历史仅供查看，请在电脑上继续。';
    if (claude === 'catalog') return '仅有会话摘要，打开后可查看原生历史。';
    if (claude === 'waiting')
      return '仅可查看历史。等待电脑上的 Claude Code 接入，请在原终端输入消息。';
    if (claude === 'history')
      return resume
        ? '当前为只读历史。继续后将由电脑上的 Claude Code 在后台恢复原会话。'
        : '当前为只读历史。请在电脑上的 Claude Code 中继续。';
    if (s.phase === 'unloaded' && !s.capabilities.resume) return '当前设备不支持恢复此会话。';
    if (needsOpen) return '会话尚未就绪，仅可查看已同步的内容。';
    if (s.phase === 'input') return '请在电脑上回答原生追问。';
    if (s.phase === 'approval' && !s.capabilities.approve) return '请在电脑上处理原生审批。';
    if (s.phase === 'approval' || s.approvals.length) return '等待处理审批。';
    if (controls?.compaction?.status === 'running') return '正在压缩上下文。';
    if (s.phase === 'active' && !label) return '当前轮次不支持插话。';
    return label ? '' : '当前会话暂不支持发送。';
  };
  const notice = history.snapshot && readOnly();
  const connection =
    !usable || history.error
      ? '同步中断'
      : !device.online
        ? '离线'
        : live
          ? '设备在线'
          : '设备在线 · 轮询中';
  const dot = !usable || history.error || !device.online ? 'offline' : live ? 'online' : 'idle';
  // 目录不含目标正文。核对同一实例与原名，目标操作再由协议核对详情版本。
  // Connector 会给已核实的 Claude 历史同时标注 offline:history。只接受该历史的
  // 显式改名能力，不能据此放开其他离线目录、目标操作或消息发送。
  const claudeHistoryRename =
    claude === 'history' &&
    (!offline || offline === 'history') &&
    s.phase === 'unloaded' &&
    !s.turnId &&
    s.capabilities.native?.rename === true;
  const nativeCurrent =
    aligned &&
    !opening &&
    !lostTarget &&
    ((!offline && (!claude || claude === 'live')) || claudeHistoryRename) &&
    session.title === s.title &&
    session.capabilities.native?.rename === s.capabilities.native?.rename;
  const nativeReason = () => {
    if (!nativeCurrent) return '请等待设备连接并同步会话状态。';
    if (s.phase === 'approval' || session.approvals.length || s.approvals.length)
      return '请先处理审批。';
    if (s.phase === 'input') return '请先在电脑上回答追问。';
    if (s.phase !== 'active' && s.phase !== 'idle' && !claudeHistoryRename)
      return '当前原生会话不可操作。';
    if (compactPending || unchecked || controls?.compaction?.status === 'running')
      return '请先核对上下文压缩结果。';
    if (locked || uploading) return '请先等待上次操作完成或核对回执。';
    return '';
  };
  const native = {
    session: s,
    reason: nativeReason(),
    submit: (action: RemoteAction) => {
      if (
        document.hidden ||
        nativeReason() ||
        (claudeHistoryRename && action.kind !== 'rename') ||
        !commands.submit(device.id, action, s)
      )
        return;
      setPanel(undefined);
      rename(undefined);
    },
  };
  const sessionControls = (
    <SessionControls
      panel={panel}
      setPanel={setPanel}
      mobile={
        mobile
          ? {
              clear,
              device: harness + ' · ' + device.name,
              access: (connected ? '' : '上次 · ') + accessLabel,
              connection:
                harness +
                ' · ' +
                connection +
                (device.lastSeenAt ? ' · 最后在线 ' + time(device.lastSeenAt) : ''),
            }
          : undefined
      }
      session={s}
      location={device.name + ' #' + device.id.slice(0, 8) + ' · ' + (w?.label ?? s.workspaceId)}
      current={connected}
      reason={reason}
      permissions={permissions}
      nativeInfo={
        <NativeSessionInfo
          {...native}
          current={nativeCurrent}
          rename={() => {
            setPanel(undefined);
            rename(s);
          }}
        />
      }
      compactReason={compactReason}
      compact={() => compact()}
      submit={(change) => {
        const action = { kind: 'settings', change } as const;
        if (!reason && supportsControl(s.capabilities, action))
          commands.submit(device.id, action, s);
      }}
    />
  );
  return (
    <div
      className="min-w-0 min-h-0 flex flex-col bg-paper/60"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        attachments.add(e.dataTransfer.files);
      }}
    >
      {renameTarget && (
        <RenameSessionDialog {...native} target={renameTarget} close={() => rename(undefined)} />
      )}
      {mobile ? (
        <header className="flex shrink-0 items-center border-b border-line bg-paper px-1 py-2 min-[380px]:gap-1 min-[380px]:px-2">
          <IconButton
            name="back"
            aria-label="返回会话列表"
            onClick={back}
            className="shrink-0 min-w-11 min-h-11 border-transparent"
          />
          {directoryToggle}
          <h2 ref={heading} tabIndex={-1} className="flex-1 min-w-0">
            <button
              type="button"
              className="block w-full text-left min-h-11"
              aria-label={'查看会话信息 · ' + (s.title || '未命名会话')}
              onClick={() => setPanel('info')}
            >
              <span className="flex items-center gap-1 text-step-15 font-medium text-ink">
                <span className="truncate">{s.title || '未命名会话'}</span>
                <Icon name="info" size={13} className="shrink-0 text-mute-strong" />
                {nativeCurrent && <GoalSummary session={s} />}
              </span>
              <span className="flex items-center gap-1.5 whitespace-nowrap text-code text-mute-strong">
                <StatusDot status={dot} size={6} pulse={false} label={connection} />
                <span className="shrink-0">
                  {connected || ((offline || claude) && readable)
                    ? sessionPhase(s)
                    : dot === 'offline'
                      ? connection
                      : '待连接'}
                </span>
                {nativeCurrent && <SubagentSummary session={s} />}
                {connected && <span className="min-w-0 flex-1 truncate">· {accessDetail}</span>}
              </span>
            </button>
          </h2>
          <MobileContext session={s} open={() => setPanel('context')} />
        </header>
      ) : (
        <header className="flex shrink-0 gap-2 sm:gap-3 items-center border-b border-line bg-paper px-2 py-2 sm:px-4 lg:px-6">
          <IconButton
            name="back"
            aria-label="返回会话列表"
            onClick={back}
            className="shrink-0 md:hidden border-transparent"
          />
          {directoryToggle}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2
                ref={heading}
                tabIndex={-1}
                className="truncate text-step-15 font-medium text-ink"
                title={s.title}
              >
                {s.title || '未命名会话'}
              </h2>
              {(connected || ((offline || claude) && readable)) && <SessionStatus session={s} />}
            </div>
            <div className="flex items-center gap-1.5 text-code text-mute-strong">
              <StatusDot status={dot} />
              {nativeCurrent && <GoalSummary session={s} />}
              {nativeCurrent && <SubagentSummary session={s} />}
              <span className="truncate" title={device.name + ' · ' + device.id}>
                {device.name} · {harness}
              </span>
              <span
                className="shrink-0"
                title={device.lastSeenAt ? '设备最后在线 · ' + time(device.lastSeenAt) : undefined}
              >
                {connection}
              </span>
              <span
                className="truncate mono border-l border-line pl-2"
                title={w?.label ?? s.workspaceId}
              >
                {w?.label ?? s.workspaceId}
              </span>
            </div>
          </div>
          <IconButton
            name="info"
            className="shrink-0 border-transparent text-mute-strong"
            aria-label="查看会话信息"
            title="会话信息与原生操作"
            onClick={() => setPanel('info')}
          />
          <IconButton
            name="trash"
            className="shrink-0 border-transparent text-mute-strong"
            aria-label="清除云端会话"
            title="清除云端会话"
            onClick={clear}
          />
        </header>
      )}
      <Timeline
        key={s.runtimeId}
        tools={mobile ? sessionControls : undefined}
        history={history}
        readDevice={
          readable && !locked && s.capabilities.historyPage === session.capabilities.historyPage
            ? async (historyPage, signal) => {
                const result = await executeOnce(
                  api,
                  device.id,
                  {
                    commandId: newCommandId(),
                    sessionId: s.id,
                    expectedRuntimeId: s.runtimeId,
                    action: { kind: 'open', historyPage },
                  },
                  signal,
                );
                return result.state === 'applied';
              }
            : undefined
        }
        target={{
          api,
          session: s,
          reason: !device.online
            ? '设备离线，无法读取实时文件。'
            : !connected
              ? '会话未连接，暂时无法读取文件。'
              : !media?.fetch
                ? '当前设备不支持按需读取。'
                : '',
        }}
      />
      <div
        className={cn(
          'shrink-0 max-h-[62%] sm:max-h-[55%] overflow-y-auto overscroll-contain space-y-1.5',
          mobile ? 'px-2.5 pt-1 pb-2.5' : 'px-4 lg:px-6 pb-3 pt-1 bg-paper/60 space-y-1',
        )}
        role="region"
        tabIndex={0}
        aria-label="会话操作和输入"
      >
        {history.error && (
          <div role="alert">
            {history.error}{' '}
            <Button size="sm" onClick={refresh}>
              重试
            </Button>
          </div>
        )}
        {s.approvals.map((item) => {
          const previous = pending?.request.action;
          const submitted =
            previous?.kind === 'approve' &&
            previous.requestId === item.requestId &&
            previous.expectedTurnId === item.turnId &&
            pending.result.state !== 'rejected';
          const actionable =
            s.capabilities.approve &&
            s.phase === 'approval' &&
            item.turnId === s.turnId &&
            (!claude ||
              (session.capabilities.approve &&
                session.approvals.some((a) => JSON.stringify(a) === JSON.stringify(item))));
          return (
            <section
              key={item.requestId}
              className="border-l-2 border-amber bg-amber/10 px-3 py-2 space-y-2 [overflow-wrap:anywhere]"
            >
              <p>
                {device.name} #{device.id.slice(0, 8)} · {w?.label ?? s.workspaceId} ·{' '}
                {s.title || '未命名会话'} · 仅限本次
              </p>
              <strong className="text-ink">{item.title}</strong>
              <pre className="whitespace-pre-wrap mono text-code">{item.detail}</pre>
              {actionable ? (
                <div className="flex flex-wrap gap-2">
                  {item.decisions.map((decision) => (
                    <Button
                      key={decision}
                      size="sm"
                      variant={decision === 'accept' ? 'primary' : 'line'}
                      disabled={!available || submitted}
                      onClick={() =>
                        commands.submit(
                          device.id,
                          {
                            kind: 'approve',
                            requestId: item.requestId,
                            decision,
                            expectedTurnId: item.turnId,
                          },
                          s,
                        )
                      }
                    >
                      {decision === 'accept'
                        ? '批准一次'
                        : decision === 'cancel'
                          ? '拒绝并停止本轮'
                          : '拒绝'}
                    </Button>
                  ))}
                </div>
              ) : (
                <p>请在电脑上处理。</p>
              )}
            </section>
          );
        })}
        <Receipt
          mobile={mobile}
          id={s.id}
          commands={commands}
          snapshot={current ? history.snapshot : undefined}
        />
        {compactions.map(([id]) => (
          <Receipt
            key={id}
            id={id}
            commands={commands}
            snapshot={current ? history.snapshot : undefined}
          />
        ))}
        {(notice || resume) && (
          <div className="flex items-center gap-2">
            {notice && <p className="flex-1 text-mute-strong text-code">{notice}</p>}
            {resume && (!resumeDraft || !draft.trim()) && (
              <Button
                size="sm"
                variant={offline ? 'line' : 'primary'}
                onClick={() => {
                  cancelDraftSend();
                  commands.submit(device.id, { kind: 'open', resume: true }, s);
                }}
              >
                继续原会话
              </Button>
            )}
          </div>
        )}
        {mobile && connected && (nativeMode === 'yolo' || claudeMode === 'bypassPermissions') && (
          <p className="border-l-2 border-amber pl-2 text-code text-ink">{accessDetail}</p>
        )}
        {connected && !claude && !slash && (label === modes.native || label === modes.queue) && (
          <p className="text-label text-mute-strong">
            {label === modes.queue
              ? '发送后进入原生队列，等待下一轮。'
              : '原生插话由客户端决定发送时机，可能排队到下一轮。'}
          </p>
        )}
        {!mobile && sessionControls}
        <DraftAttachments draft={attachments} locked={locked || uploading} />
        {slash && slashReason && <p role="status">{slashReason}</p>}
        {claude === 'live' && connected && (
          <p className="text-code text-mute-strong [text-wrap:balance]">
            外部消息 · Claude Code 决定插话时机，也可能拒绝请求 · 停止请在电脑按 Esc
          </p>
        )}

        <SessionComposer
          mobile={mobile}
          draft={draft}
          setDraft={(value) => {
            cancelDraftSend();
            commands.setDraft(s.id, value);
          }}
          editable={!!((label && current) || resumeDraft || draft || hasFiles)}
          label={resumeDraft ? '恢复并发送' : connected ? label : ''}
          uploading={uploading}
          canSend={canSend}
          send={() => send()}
          picker={
            connected && label && (media?.images || media?.files) ? (
              <AttachmentPicker
                mobile={mobile}
                files={media.files}
                images={media.images}
                add={attachments.add}
                disabled={!ready || uploading}
              />
            ) : null
          }
          paste={attachments.add}
          locked={locked}
          stop={
            connected && s.capabilities.stop && s.turnId
              ? () => commands.submit(device.id, { kind: 'stop', expectedTurnId: s.turnId! }, s)
              : undefined
          }
          reconnect={reconnect ? () => commands.submit(device.id, { kind: 'open' }, s) : undefined}
        />
      </div>
      {confirmation && confirmation === intent && (
        <Modal open title="无法确认原生权限" onClose={() => setConfirmation(undefined)}>
          <div className="space-y-3 text-body-small [overflow-wrap:anywhere]">
            <p>
              {device.name} #{device.id.slice(0, 8)} · {w?.label} · {s.title || '未命名会话'} ·{' '}
              {label}
            </p>
            {permissions}
            <p>
              消息会沿用电脑上的原生权限，可能允许完全访问或无需审批即可执行操作。
              此次确认仅适用于这条消息。
            </p>
            <p className="max-h-40 overflow-y-auto whitespace-pre-wrap bg-input p-3" tabIndex={0}>
              {draft.trim()}
              {attachments.files.map(({ file, key }) => (
                <span key={key} className="block">
                  {file.name}
                </span>
              ))}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => setConfirmation(undefined)}>取消</Button>
              <Button variant="primary" onClick={() => send(true)}>
                {label === '本轮插话' ? '确认插话' : '确认发送'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
