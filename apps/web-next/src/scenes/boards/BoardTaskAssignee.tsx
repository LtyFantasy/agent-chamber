'use client';

import { useUiText } from '../../i18n/client';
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
  const tr = useUiText();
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
      <legend className="label text-step-10">{tr('boards.assignee')}</legend>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <span className="mr-auto min-w-0 text-body-small [overflow-wrap:anywhere]">
          {name ?? tr('boards.unassigned')}
        </span>
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? tr('boards.hideCandidates') : tr('boards.chooseAssignee')}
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
            {tr('boards.unassign')}
          </Button>
        )}
      </div>
      {open && !disabled && (
        <div className="space-y-2 border-t border-line pt-2">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
            <Field aria-label={tr('boards.searchAssignee')}>
              <Input
                type="search"
                placeholder={tr('boards.searchAssignee')}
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
                    aria-label={tr('boards.searchCandidates')}
                    className="composite-control border-0 sm:size-10 focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-teal-d"
                    onClick={search}
                  />
                }
              />
            </Field>
            <Select
              aria-label={tr('boards.assigneeType')}
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as typeof kind);
                setQuery({ q: input.trim(), page: 1 });
              }}
            >
              <option value="human">{tr('common.human')}</option>
              <option value="agent">{tr('common.agent')}</option>
            </Select>
          </div>
          {state.status === 'loading' && <Loading variant="dots" label={tr('boards.loadingCandidates')} />}
          {state.status === 'error' && (
            <div role="alert" className="flex items-center gap-2 text-caption text-rose">
              {tr('boards.candidatesUnavailable')}
              <Button variant="ghost" size="sm" onClick={retry}>
                {tr('boards.retryCandidates')}
              </Button>
            </div>
          )}
          {state.status === 'ready' && (
            <>
              {state.data.items.length ? (
                <ul
                  aria-label={tr('boards.assigneeCandidates')}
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
                <p className="text-caption text-mute">{tr('boards.noMatchingAssignees')}</p>
              )}
              {(query.page > 1 || state.data.hasNext) && (
                <div className="flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={query.page === 1}
                    onClick={() => setQuery({ ...query, page: query.page - 1 })}
                  >
                    {tr('common.previous')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!state.data.hasNext}
                    onClick={() => setQuery({ ...query, page: query.page + 1 })}
                  >
                    {tr('common.next')}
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
