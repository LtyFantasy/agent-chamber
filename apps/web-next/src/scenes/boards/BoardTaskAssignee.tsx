'use client';

import { useCallback, useState, type FormEvent } from 'react';
import { readAssigneeCandidates } from '../../lib/board-task-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Field, Icon, IconButton, Input, Loading, Select } from '../../ui';

type Candidate = { id: string; name: string };

export function BoardTaskAssignee({
  name,
  disabled,
  onChange,
}: {
  name: string | null;
  disabled: boolean;
  onChange: (candidate: Candidate | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<'human' | 'agent'>('human');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState({ q: '', page: 1 });
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      readAssigneeCandidates(token, kind, query.q, query.page, signal),
    [kind, query],
  );
  const { state, retry } = useAuthenticatedRead(open && !disabled ? read : null);

  function search(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    setQuery({ q: input.trim(), page: 1 });
  }

  return (
    <fieldset className="min-w-0 space-y-1.5" disabled={disabled}>
      <legend className="label text-step-10">负责人</legend>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <span className="mr-auto min-w-0 text-body-small [overflow-wrap:anywhere]">
          {name ?? '未分配'}
        </span>
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起候选' : '选择负责人'}
        </Button>
        {name && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
          >
            取消分配
          </Button>
        )}
      </div>
      {open && !disabled && (
        <div className="space-y-2 border-t border-line pt-2">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
            <Field aria-label="搜索负责人">
              <Input
                type="search"
                placeholder="搜索负责人"
                maxLength={200}
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) search(event);
                }}
                wrapperClassName="gap-1 pr-0"
                trailing={
                  <IconButton
                    name="search"
                    aria-label="搜索负责人候选"
                    className="composite-control border-0 sm:size-10 focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-teal-d"
                    onClick={search}
                  />
                }
              />
            </Field>
            <Select
              aria-label="负责人类别"
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as typeof kind);
                setQuery({ q: input.trim(), page: 1 });
              }}
            >
              <option value="human">人类</option>
              <option value="agent">Agent</option>
            </Select>
          </div>
          {state.status === 'loading' && <Loading variant="dots" label="正在读取负责人候选" />}
          {state.status === 'error' && (
            <div role="alert" className="flex items-center gap-2 text-caption text-rose">
              候选暂不可用。
              <Button variant="ghost" size="sm" onClick={retry}>
                重试负责人候选
              </Button>
            </div>
          )}
          {state.status === 'ready' && (
            <>
              {state.data.items.length ? (
                <ul
                  aria-label="负责人候选"
                  className="max-h-36 overflow-y-auto overscroll-y-contain"
                >
                  {state.data.items.map((candidate) => (
                    <li key={candidate.id} className="border-b border-line">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="w-full [&>span]:justify-start [&>span]:px-2"
                        onClick={() => {
                          onChange(candidate);
                          setOpen(false);
                        }}
                      >
                        <span className="flex items-center gap-2 text-left tracking-normal normal-case [overflow-wrap:anywhere]">
                          <Icon name={kind === 'human' ? 'human' : 'bot'} size={14} />
                          {candidate.name}
                        </span>
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-caption text-mute">没有匹配的负责人。</p>
              )}
              {(query.page > 1 || state.data.hasNext) && (
                <div className="flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={query.page === 1}
                    onClick={() => setQuery({ ...query, page: query.page - 1 })}
                  >
                    上一页
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!state.data.hasNext}
                    onClick={() => setQuery({ ...query, page: query.page + 1 })}
                  >
                    下一页
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </fieldset>
  );
}
