import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Button, Icon, Textarea } from '../../ui';
import { cn } from '../../utils/cn';

type ComposerMode = 'send' | 'steer' | 'native' | 'queue' | 'resume' | 'none';

export function composerLabel(mode: ComposerMode) {
  return { send: uiText('common.send'), steer: uiText('remote.steerTurn'), native: uiText('remote.nativeSend'), queue: uiText('remote.queueNextTurn'), resume: uiText('remote.resumeAndSend'), none: '' }[mode];
}

interface Props {
  mobile: boolean;
  /** 省略时完整保留粘贴内容，由 SessionPane 提示超限并阻止发送。 */
  maxLength?: number;
  draft: string;
  setDraft: (text: string) => void;
  editable: boolean;
  /** 沿用此轮的原生发送方式，none 表示不能投递。 */
  mode: ComposerMode;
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
  maxLength,
  draft,
  setDraft,
  editable,
  mode,
  uploading,
  canSend,
  send,
  picker,
  paste,
  locked,
  stop,
  reconnect,
}: Props) {
  const tr = useUiText();
  const input = useRef<HTMLTextAreaElement>(null);
  const compact = draft.trim() === '/compact';
  const resume = !compact && mode === 'resume';
  const action = compact ? tr('remote.compactContext') : composerLabel(mode);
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
      aria-label={tr('common.message')}
      aria-keyshortcuts="Control+Enter Meta+Enter"
      rows={1}
      maxLength={maxLength}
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
        mode === 'native'
          ? mobile
            ? tr('remote.nativeSendHint')
            : tr('remote.nativeSendDescription')
          : mode === 'steer'
            ? tr('remote.steerHint')
            : mode === 'queue'
              ? tr('remote.queueHint')
              : mode === 'resume'
                ? tr('remote.resumeHint')
                : tr('remote.messagePlaceholder')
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
      {tr('remote.connectOriginal')}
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
            aria-label={tr('remote.stopTurn')}
            title={tr('remote.stopTurn')}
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
        {mode !== 'none' && (
          <button
            type="button"
            aria-label={action}
            title={mobile ? action : action + ' (Ctrl / ⌘ + Enter)'}
            onClick={send}
            disabled={!canSend}
            className="min-w-11 h-11 shrink-0 flex justify-center items-center rounded-full text-on-teal disabled:opacity-50"
          >
            <span
              className={cn(
                'flex h-9 items-center justify-center rounded-full bg-teal',
                !mobile && resume ? 'gap-1 px-3' : 'w-9',
              )}
            >
              {!mobile && resume && <span className="text-code">{action}</span>}
              <Icon
                name={compact ? 'memory' : 'arrow'}
                size={21}
                stroke={1.8}
                className={compact ? undefined : '-rotate-90'}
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
          {tr('remote.stopTurn')}
        </Button>
      )}
    </div>
  );
}
