import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Button, Icon, Textarea } from '../../ui';
import { cn } from '../../utils/cn';

interface Props {
  mobile: boolean;
  draft: string;
  setDraft: (text: string) => void;
  editable: boolean;
  /** 沿用此轮的原生发送方式，空字符串表示不能投递。 */
  label: string;
  uploading: boolean;
  canSend: boolean;
  send: () => void;
  picker: ReactNode;
  paste: (files: FileList) => void;
  locked: boolean;
  stop?: () => void;
  reconnect?: () => void;
}

// AGENT-CODE-HOOK · plans/remote-harness-sessions-prototype.md §12.12
// 只改变布局与触控，是否允许发送、停止和重新连接仍由 SessionPane 按快照判定。
export function SessionComposer({
  mobile,
  draft,
  setDraft,
  editable,
  label,
  uploading,
  canSend,
  send,
  picker,
  paste,
  locked,
  stop,
  reconnect,
}: Props) {
  const input = useRef<HTMLTextAreaElement>(null);
  const action = draft.trim() === '/compact' ? '压缩上下文' : label;
  useLayoutEffect(() => {
    const el = input.current;
    if (!el || window.CSS?.supports?.('field-sizing', 'content')) return;
    // 尚不支持 field-sizing 的 WebView 需要显式回缩，最大高度仍由样式约束。
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
    };
    fit();
    // 侧栏收放会改变换行宽度。只响应宽度变化，避免自身调高触发循环。
    let width = el.clientWidth;
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (el.clientWidth === width) return;
            width = el.clientWidth;
            fit();
          });
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      el.style.height = '';
    };
  }, [mobile, editable, draft, stop !== undefined, !!picker]);
  const editor = editable && (
    <Textarea
      ref={input}
      aria-label="消息"
      aria-keyshortcuts="Control+Enter Meta+Enter"
      rows={1}
      maxLength={16000}
      value={draft}
      readOnly={uploading}
      onPaste={(e) => {
        if (!e.clipboardData.files?.length) return;
        e.preventDefault();
        paste(e.clipboardData.files);
      }}
      className={cn(
        'block [field-sizing:content] composite-control min-w-0 flex-1 min-h-11 resize-none border-0 bg-transparent focus:bg-transparent py-2.5 leading-6 placeholder:tracking-normal placeholder:truncate',
        mobile
          ? 'max-h-[calc(5lh+1.25rem)] px-1 text-step-18 placeholder:text-step-15'
          : 'max-h-[calc(7lh+1.25rem)] px-2 text-step-15',
      )}
      placeholder={
        label === '原生发送'
          ? mobile
            ? '原生发送…'
            : '由原生客户端决定本轮发送还是排队'
          : label === '本轮插话'
            ? '补充本轮指令…'
            : label === '下一轮排队'
              ? '下一轮排队…'
              : label === '恢复并发送'
                ? '输入消息以继续原会话…'
                : '输入消息…'
      }
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (
          e.key === 'Enter' &&
          (e.ctrlKey || e.metaKey) &&
          !e.nativeEvent.isComposing &&
          e.nativeEvent.keyCode !== 229 &&
          !e.repeat
        ) {
          e.preventDefault();
          send();
        }
      }}
    />
  );
  const connect = reconnect && (
    <Button size="sm" onClick={reconnect}>
      连接原会话
    </Button>
  );
  if (editable)
    return (
      <div
        className={cn(
          'flex items-end gap-0.5 border border-line bg-paper-raised p-0.5 shadow-lift focus-within:border-teal-d focus-within:ring-1 focus-within:ring-teal-d',
          mobile ? 'rounded-3xl' : 'rounded-2xl px-1',
        )}
      >
        {picker}
        {editor}
        {connect}
        {stop && (
          <button
            type="button"
            aria-label="停止本轮"
            title="停止本轮"
            onClick={stop}
            disabled={locked}
            className="size-11 shrink-0 grid place-items-center rounded-full text-ink2 active:bg-ink/10 disabled:opacity-50"
          >
            <span
              aria-hidden="true"
              className="grid size-8 place-items-center rounded-full border border-line bg-input"
            >
              <span className="size-3 rounded-sm bg-current" />
            </span>
          </button>
        )}
        {label && (
          <button
            type="button"
            aria-label={action}
            title={mobile ? action : action + '（Ctrl / ⌘ + Enter）'}
            onClick={send}
            disabled={!canSend}
            className="min-w-11 h-11 shrink-0 flex justify-center items-center rounded-full text-on-teal disabled:opacity-50"
          >
            <span
              className={cn(
                'flex h-9 items-center justify-center rounded-full bg-teal',
                !mobile && action === '恢复并发送' ? 'gap-1 px-3' : 'w-9',
              )}
            >
              {!mobile && action === '恢复并发送' && <span className="text-code">{action}</span>}
              <Icon
                name={action === '压缩上下文' ? 'memory' : 'arrow'}
                size={21}
                stroke={1.8}
                className={action === '压缩上下文' ? undefined : '-rotate-90'}
              />
            </span>
          </button>
        )}
      </div>
    );
  // 只读或等待原生端时仍可能提供连接、停止操作，不渲染空编辑框。
  return (
    <div className="flex items-center justify-end gap-2 empty:hidden">
      {connect}
      {stop && (
        <Button size="sm" icon="pause" disabled={locked} onClick={stop}>
          停止本轮
        </Button>
      )}
    </div>
  );
}
