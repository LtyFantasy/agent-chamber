import { localFormatter, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { RemoteMessage, RemoteTurnOutcome } from '@agent-chamber/remote-protocol';
import { Icon } from '../../ui';
import { cn } from '../../utils/cn';
import {
  AttachmentResult,
  MessageAttachments,
  useAttachment,
  type MediaTarget,
} from './MessageAttachments';
import { time } from './SessionInfo';

// AGENT-CODE-HOOK · plans/remote-harness-sessions-prototype.md §12.11
// 只投影已合并的消息。最后一条原消息仍决定轮次结果的位置。
type Row = { key: string; last: RemoteMessage; calls?: RemoteMessage[] };

export function timelineRows(messages: RemoteMessage[], expanded: ReadonlySet<string>) {
  const rows: Row[] = [];
  for (const m of messages) {
    const previous = rows.at(-1);
    if (m.role !== 'tool') {
      rows.push({ key: m.messageId, last: m });
    } else if (previous?.calls && m.turnId && m.turnId === previous.last.turnId) {
      previous.calls.push(m);
      previous.last = m;
      // 向前翻页和实时追加都可能改变组边界。展开时用用户点击的那一条锚定组件。
      if (expanded.has(m.messageId)) previous.key = m.messageId;
    } else {
      rows.push({ key: m.messageId, last: m, calls: [m] });
    }
  }
  return rows;
}

type Layout = (button?: HTMLButtonElement, opening?: boolean) => void;
const clock = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }),
);

// Only decode a native tool record after the connector's fixed header.
// Legacy summaries and incomplete JSON remain readable as literal text.
function parseRecord(message: RemoteMessage) {
  const newline = message.text.indexOf('\n');
  const header = newline < 0 ? message.text : message.text.slice(0, newline);
  const native = /^(Command|File change|MCP tool|Tool) · (\w+)$/.exec(header);
  if (native && newline >= 0 && !message.truncated) {
    try {
      const data: unknown = JSON.parse(message.text.slice(newline + 1));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        return { native, fields: data as Record<string, unknown> };
      }
    } catch {
      // Older connectors may attach free-form text instead of a JSON record.
    }
  }
  return { native, fields: undefined };
}

// 同一条消息在流式刷新期间会多次参与分组，长输出只解码一次。
const records = new WeakMap<RemoteMessage, ReturnType<typeof parseRecord>>();
function toolRecord(message: RemoteMessage) {
  const cached = records.get(message);
  if (cached) return cached;
  const record = parseRecord(message);
  records.set(message, record);
  return record;
}

// Claude 与 DSH 有独立的调用和返回事件。只合并同一连续轮次内有明确 ID 的一对，
// 跨页暂未找到调用的结果仍然可单独查看。
function pairCalls(messages: RemoteMessage[]) {
  const rows: { message: RemoteMessage; result?: RemoteMessage }[] = [];
  const pending = new Map<string, (typeof rows)[number]>();
  for (const message of messages) {
    const fields = toolRecord(message).fields;
    const id = fields?.callId;
    if (typeof id === 'string' && id) {
      const row = pending.get(id);
      if (fields?.phase === 'result' && row) {
        row.result = message;
        pending.delete(id);
        continue;
      }
      const entry = { message };
      if (fields?.phase === 'call') pending.set(id, entry);
      rows.push(entry);
    } else rows.push({ message });
  }
  return rows;
}

const fieldTitles = localFormatter(
  () =>
    new Map([
      ['name', uiText('remote.toolName')],
      ['server', uiText('remote.mcpServer')],
      ['command', uiText('common.command')],
      ['cwd', uiText('common.workDirectory')],
      ['input', uiText('remote.inputArguments')],
      ['input_text', uiText('remote.rawInput')],
      ['changes', uiText('remote.fileChanges')],
      ['output', uiText('remote.output')],
      ['error', uiText('remote.errorLabel')],
      ['exitCode', uiText('remote.exitCode')],
      ['exit_code', uiText('remote.exitCode')],
      ['durationMs', uiText('remote.durationMs')],
      ['duration_ms', uiText('remote.durationMs')],
      ['callId', uiText('remote.callId')],
      ['path', uiText('common.path')],
    ]),
);

function ToolRecord({ message }: { message: RemoteMessage }) {
  const tr = useUiText();
  const { native, fields } = toolRecord(message);
  const block =
    'max-h-64 overflow-y-auto mono text-code whitespace-pre-wrap [overflow-wrap:anywhere]';
  if (!fields)
    return (
      <>
        {native &&
          !message.truncated &&
          !message.attachments?.length &&
          message.status !== 'streaming' && (
            <p className="text-mute-strong">{tr('remote.summarySyncedOnly')}</p>
          )}
        <pre role="region" aria-label={tr('remote.rawToolCall')} tabIndex={0} className={block}>
          {message.text}
        </pre>
      </>
    );
  const entries = Object.entries(fields).filter(
    ([key]) => key !== 'outputDeferred' && key !== 'phase',
  );
  const order = Array.from(fieldTitles().keys());
  const rank = (key: string) => (fieldTitles().has(key) ? order.indexOf(key) : order.length);
  return (
    <div className="space-y-2" role="region" aria-label={tr('remote.rawToolCall')}>
      {entries
        .sort(([a], [b]) => rank(a) - rank(b))
        .map(([key, value]) => (
          <div key={key}>
            <div className="text-label text-mute-strong">{fieldTitles().get(key) ?? key}</div>
            <pre tabIndex={0} className={block}>
              {typeof value === 'string' && value !== '' ? value : JSON.stringify(value, null, 2)}
            </pre>
          </div>
        ))}
      {fields.output === '' && <p className="text-mute-strong">{tr('remote.emptyNativeOutput')}</p>}
      {fields.output === undefined &&
        fields.error === undefined &&
        !fields.outputDeferred &&
        fields.phase !== 'call' &&
        native?.[2] === 'completed' &&
        !message.attachments?.length && (
          <p className="text-mute-strong">{tr('remote.missingNativeOutput')}</p>
        )}
      {fields.outputDeferred === true && !message.attachments?.some((a) => a.kind === 'output') && (
        <p className="text-mute-strong">{tr('remote.missingOutputReference')}</p>
      )}
      <details>
        <summary className="cursor-pointer text-label text-mute-strong">
          {tr('remote.rawRecord')}
        </summary>
        <pre tabIndex={0} className={block}>
          {message.text}
        </pre>
      </details>
    </div>
  );
}

/** 模型正文只作纯文本。只有 Connector 的固定摘要可翻译，不能从任意输出猜测执行结果。 */
function describe(message: RemoteMessage, outcome: RemoteTurnOutcome | undefined, active: boolean) {
  const { native, fields } = toolRecord(message);
  const category =
    fields?.phase === 'result'
      ? uiText('remote.toolResult')
      : native?.[1] === 'Command'
        ? uiText('remote.runCommand')
        : native?.[1] === 'File change'
          ? uiText('remote.editFile')
          : uiText('remote.toolCall');
  const name = fields?.command ?? fields?.name;
  const label =
    typeof name === 'string' && name
      ? category + ' · ' + name.split('\n', 1)[0].slice(0, 100)
      : category;
  const status = native?.[2];
  if (message.status === 'failed' || status === 'failed' || status === 'declined')
    return {
      label,
      state: 'failed',
      text: status === 'declined' ? uiText('common.rejected') : uiText('common.failed'),
    };
  if (message.status === 'interrupted' || status === 'interrupted')
    return { label, state: 'interrupted', text: uiText('remote.interrupted') };
  if (message.status === 'streaming' || status === 'inProgress') {
    if (!outcome && (message.status === 'streaming' || active))
      return { label, state: 'running', text: uiText('common.inProgress') };
    return { label, state: 'unknown', text: uiText('common.unknownResult') };
  }
  if (status && status !== 'completed')
    return { label, state: 'unknown', text: uiText('common.unknownResult') };
  return { label, state: 'done', text: uiText('common.done') };
}

function Toggle({
  open,
  sticky,
  controls,
  toggle,
  layout,
  children,
}: {
  open: boolean;
  sticky?: boolean;
  controls: string;
  toggle: () => void;
  layout: Layout;
  children: ReactNode;
}) {
  const clicked = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (clicked.current) layout(clicked.current, open);
    clicked.current = null;
  }, [open, layout]);
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={(event) => {
        clicked.current = event.currentTarget;
        toggle();
      }}
      className={cn(
        'flex w-full min-h-11 sm:min-h-9 items-center gap-2 px-1 text-left cursor-pointer text-mute-strong hover:text-ink hover:bg-paper-raised focus-visible:-outline-offset-2 focus-visible:outline-teal-d',
        // 抵消 Timeline 的 py-4，避免滚动的行从固定标题上方露出。
        sticky && 'sticky -top-4 z-10 bg-paper',
      )}
    >
      {children}
      <span
        aria-hidden="true"
        className={cn(
          'mx-1 size-2 shrink-0 border-r border-b border-current motion-safe:transition-transform',
          open ? 'rotate-45 -translate-y-px' : '-rotate-45',
        )}
      />
    </button>
  );
}

function Call({
  message,
  result,
  index,
  info,
  target,
  layout,
}: {
  message: RemoteMessage;
  result?: RemoteMessage;
  index: number;
  info: ReturnType<typeof describe>;
  target: MediaTarget;
  layout: Layout;
}) {
  const tr = useUiText();
  const id = useId();
  const [open, setOpen] = useState(false);
  const output = message.attachments?.find((file) => file.kind === 'output');
  const inlineOutput = toolRecord(message).fields?.output !== undefined;
  const state = useAttachment(target, message.messageId, output);
  return (
    <li>
      <Toggle
        open={open}
        controls={id}
        layout={layout}
        toggle={() => {
          // 仅响应这次单项点击，快照更新、重新连接和整组展开均不请求设备。
          if (open) state.reset();
          else if (output && !inlineOutput) void state.read('output');
          setOpen(!open);
        }}
      >
        <span className="mono text-code tabular-nums">{index}</span>
        <span className="min-w-0 flex-1 truncate text-ink2">{info.label}</span>
        <time dateTime={message.at} className="mono text-code">
          {clock().format(new Date(message.at))}
        </time>
        <span
          className={cn(
            'text-code',
            info.state === 'running' && 'text-teal-d',
            info.state === 'failed' && 'text-ink2 border-l-2 pl-1 border-rose',
            info.state === 'interrupted' && 'text-ink2 border-l-2 pl-1 border-amber',
          )}
        >
          {info.text}
        </span>
      </Toggle>
      <div id={id} hidden={!open}>
        {open && (
          <div className="min-w-0 bg-input p-2 mb-2 space-y-2 text-code text-ink2 [overflow-wrap:anywhere]">
            <p className="text-mute-strong">{time(message.at)}</p>
            {message.text && <ToolRecord message={message} />}
            {result && <ToolRecord message={result} />}
            {result && <MessageAttachments message={result} target={target} />}
            {(message.truncated || result?.truncated) && (
              <p className="border-l-2 border-amber pl-1">{tr('remote.truncated')}</p>
            )}
            {output && !inlineOutput && <AttachmentResult state={state} inline />}
            <MessageAttachments
              message={{
                ...message,
                attachments: message.attachments?.filter((file) => file !== output),
              }}
              target={target}
            />
          </div>
        )}
      </div>
    </li>
  );
}

export function ToolCalls({
  calls,
  outcome,
  target,
  open,
  toggle,
  layout,
}: {
  calls: RemoteMessage[];
  outcome?: RemoteTurnOutcome;
  target: MediaTarget;
  open: boolean;
  toggle: () => void;
  layout: Layout;
}) {
  const tr = useUiText();
  const id = useId();
  const list = useRef<HTMLOListElement>(null);
  // 分段内容可能晚于点击才到。重新判断与底部的距离，避免下一次更新把读者拉走。
  useLayoutEffect(() => {
    if (!open || !list.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => layout());
    observer.observe(list.current);
    return () => observer.disconnect();
  }, [open, layout]);
  const active = !!calls[0].turnId && calls[0].turnId === target.session.turnId;
  const rows = pairCalls(calls);
  const info = rows.map(({ message, result }) => {
    const call = describe(message, outcome, active);
    return result ? { ...describe(result, outcome, active), label: call.label } : call;
  });
  const running = info.some((i) => i.state === 'running');
  const failed = info.filter((i) => i.state === 'failed').length;
  const interrupted = info.filter((i) => i.state === 'interrupted').length;
  const issues = failed + interrupted > 0;
  return (
    <div className="min-w-0 text-body-small">
      <Toggle open={open} sticky={open} controls={id} toggle={toggle} layout={layout}>
        <Icon name="terminal" size={16} className={running ? 'text-teal-d' : undefined} />
        <span className="flex flex-1 items-center flex-wrap gap-x-2 gap-y-1 py-1 tabular-nums">
          <span className={running ? 'text-teal-d' : undefined}>
            {issues
              ? tr('remote.occurrenceCount', {
                  value: running ? tr('remote.inProgress') : tr('remote.toolCall'),
                  value2: rows.length,
                })
              : running
                ? tr('remote.usingTools', { value: rows.length })
                : tr('remote.toolCallCount', { value: rows.length })}
          </span>
          {failed > 0 && (
            <span className="text-ink2 border-l-2 pl-1 border-rose">
              {tr('remote.failureCount', { value: failed })}
            </span>
          )}
          {interrupted > 0 && (
            <span className="text-ink2 border-l-2 pl-1 border-amber">
              {tr('remote.interruptionCount', { value: interrupted })}
            </span>
          )}
        </span>
      </Toggle>
      <ol
        ref={list}
        id={id}
        hidden={!open}
        className="ml-3 border-l border-line pl-2 sm:pl-3 [&_*]:scroll-mt-12"
      >
        {open &&
          rows.map(({ message, result }, i) => (
            <Call
              key={message.messageId}
              message={message}
              result={result}
              index={i + 1}
              info={info[i]}
              target={target}
              layout={layout}
            />
          ))}
      </ol>
    </div>
  );
}
