/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 操作者搜索选择器：输入关键词 → 远程候选 → 选中一个 actor（用户或 Agent）。
 * [代码职责] 只做输入、防抖、候选列表与键盘选择；候选来源由 `search` 注入（lib/logs-actors.ts）。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — 可访问性与 Overlay 合同。
 * [关键不变量]
 *   ① 输入即搜索：300ms 防抖 + 输入变化取消上一次在途请求（AbortController），过期结果不得写回；
 *   ② 打开面板立刻拉一页默认候选，不要求先打字——多数场景就是"看看有谁"；
 *   ③ 键盘必须能完成全程：↑↓ 移动、Enter 选中、Esc 关闭；列表用 listbox/option 语义，
 *      输入框用 combobox + aria-activedescendant 指向当前项；
 *   ④ 选中态与输入框分离：选中后输入框显示已选名字并可一键清除，继续打字则重新进入搜索。
 * [关联代码] src/lib/logs-actors.ts — 候选来源；src/lib/logs-routes.ts — actorId 落 URL；
 *            src/scenes/logs/LogsScene.tsx — 唯一消费方；tests/logs.test.tsx — 键盘与防抖断言。
 * =============================================================================
 */
'use client';

import { uiText } from '../i18n/format';
import { useUiText } from '../i18n/client';
import { useEffect, useId, useRef, useState } from 'react';
import { Input } from '../ui';
import { cn } from '../utils/cn';
import type { ActorOption } from '../lib/logs-actors';

export interface ActorPickerProps {
  /** 已选操作者；null = 未筛选。 */
  value: ActorOption | null;
  onChange: (next: ActorOption | null) => void;
  /** 候选来源（注入以便测试与角色分派）。 */
  search: (keyword: string, signal: AbortSignal) => Promise<ActorOption[]>;
  label?: string;
  placeholder?: string;
}

export const ACTOR_PICKER_DEBOUNCE_MS = 300;

export default function ActorPicker({
  value,
  onChange,
  search,
  label = uiText('components.actor'),
  placeholder = uiText('components.searchPeople'),
}: ActorPickerProps) {
  const tr = useUiText();
  const listId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controller = useRef<AbortController | null>(null);

  const [open, setOpen] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [options, setOptions] = useState<ActorOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  /** 一次搜索：取消上一次在途请求，过期结果不写回。 */
  async function runSearch(next: string) {
    controller.current?.abort();
    const local = new AbortController();
    controller.current = local;
    setLoading(true);
    setFailure('');
    try {
      const result = await search(next, local.signal);
      if (local.signal.aborted) return;
      setOptions(result);
      setActiveIndex(0);
    } catch (error) {
      if (local.signal.aborted) return;
      setOptions([]);
      setFailure(error instanceof Error ? error.message : tr('components.loadCandidatesFailed'));
    } finally {
      if (!local.signal.aborted) setLoading(false);
    }
  }

  // 打开时立刻拉一页默认候选；关闭时中断在途请求。
  useEffect(() => {
    if (!open) {
      controller.current?.abort();
      return;
    }
    void runSearch(keyword);
    return () => controller.current?.abort();
    // keyword 由下面的防抖 effect 单独驱动，这里只在打开瞬间取一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 输入防抖：选中态存在时打字视为"重新搜索"，不再显示已选名字。
  useEffect(() => {
    if (!open) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void runSearch(keyword), ACTOR_PICKER_DEBOUNCE_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyword, open]);

  // 点击外部关闭面板。
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  function pick(option: ActorOption) {
    onChange(option);
    setKeyword('');
    setOpen(false);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      if (options.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((index) => (index + delta + options.length) % options.length);
      return;
    }
    if (event.key === 'Enter') {
      if (!open) return;
      event.preventDefault();
      const option = options[activeIndex];
      if (option) pick(option);
    }
  }

  return (
    <div ref={wrapperRef} className="relative min-w-56">
      <label className="mb-1.5 block label text-step-10" htmlFor={`${listId}-input`}>{label}</label>
      <div className="flex items-center gap-2">
        <Input
          id={`${listId}-input`}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && options[activeIndex] ? `${listId}-${options[activeIndex].id}` : undefined}
          value={open ? keyword : (value?.label ?? '')}
          placeholder={value ? value.label : placeholder}
          onChange={(event) => {
            if (value) onChange(null);
            setKeyword(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
        />
        {value && (
          <button
            type="button"
            aria-label={tr('components.clearFilter', { value: label })}
            onClick={() => { onChange(null); setKeyword(''); setOpen(false); }}
            className="shrink-0 border border-line px-2 py-1.5 mono text-caption text-mute-strong hover:border-ink2 hover:text-ink cursor-pointer"
          >
            {tr('components.clear')}
          </button>
        )}
      </div>

      {open && (
        <div className="absolute left-0 right-0 z-20 mt-1 border border-line2 bg-strong shadow-lg">
          {loading && options.length === 0 && <div className="px-3 py-2 text-step-11 text-mute">{tr('components.searching')}</div>}
          {failure && <div role="alert" className="px-3 py-2 text-step-11 text-rose">{failure}</div>}
          {!loading && !failure && options.length === 0 && <div className="px-3 py-2 text-step-11 text-mute">{tr('components.noActors')}</div>}
          {options.length > 0 && (
            <ul id={listId} role="listbox" aria-label={tr('components.suggestions', { value: label })} className="max-h-64 overflow-y-auto">
              {options.map((option, index) => (
                <li
                  key={`${option.kind}-${option.id}`}
                  id={`${listId}-${option.id}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(event) => { event.preventDefault(); pick(option); }}
                  className={cn(
                    'flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-step-11',
                    index === activeIndex ? 'bg-teal/10 text-ink' : 'text-ink2',
                  )}
                >
                  <span className="min-w-0 truncate">{option.label}</span>
                  <span className="shrink-0 mono text-caption text-mute">{option.hint}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
