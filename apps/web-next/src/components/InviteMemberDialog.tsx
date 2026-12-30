'use client';

/** AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Topics / Boards / Docs.
 * Reset selection on identity, page or search change. Recheck exclusions at submission.
 */
import { useCallback, useId, useState, type FormEvent } from 'react';
import { useUiText } from '../i18n/client';
import { readMemberCandidates, type CandidateKind } from '../lib/resource-management-api';
import { useAuthenticatedRead } from '../lib/use-authenticated-read';
import { Button, Field, IconButton, Input, Modal, Select } from '../ui';

export interface ActionState {
  pending: boolean;
  error: string | null;
  close: () => void;
}

export function DialogActions({ pending, error, close, children }: ActionState & { children: React.ReactNode }) {
  const tr = useUiText();
  return (
    <>
      {error && <p className="text-body-small text-rose" role="alert">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" className="min-h-11" variant="ghost" disabled={pending} onClick={close}>{tr('common.cancel')}</Button>
        {children}
      </div>
    </>
  );
}

interface PickerProps {
  seat?: boolean;
  kind: CandidateKind;
  label: string;
  excluded: ReadonlySet<string>;
  chosen: string;
  onChoose: (id: string) => void;
  disabled: boolean;
}

export function CandidatePicker({ seat = false, kind, label, excluded, chosen, onChoose, disabled }: PickerProps) {
  const tr = useUiText();
  const group = useId();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const read = useCallback((token: string, signal: AbortSignal) => readMemberCandidates(kind, query, page, token, signal, seat), [kind, query, page, seat]);
  const { state, retry } = useAuthenticatedRead(read);
  const data = state.status === 'ready' ? state.data : undefined;
  const eligible = data?.items.filter((item) => !excluded.has(item.id)) ?? [];

  function search() {
    if (query === input.trim() && page === 1) return;
    setQuery(input.trim());
    setPage(1);
    onChoose('');
  }

  function switchPage(next: number) {
    setPage(next);
    onChoose('');
  }

  return (
    <div className="space-y-3">
      <Field label={tr('topics.searchMembers')}>
        <Input value={input} maxLength={200} disabled={disabled} wrapperClassName="gap-1 pr-0"
          trailing={<IconButton name="search" size={16} title={tr('common.searchAction')} aria-label={tr('common.searchAction')} disabled={disabled} onClick={search}
            className="composite-control border-0 sm:h-11 sm:w-11 enabled:hover:bg-teal/10 enabled:hover:text-teal-d focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-4 focus-visible:outline-teal-d" />}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); search(); }
          }} />
      </Field>
      <fieldset disabled={disabled} className="min-w-0">
        <legend className="label mb-1.5 text-step-10">{label}</legend>
        <div className="border border-line bg-input [&_button>span]:px-2.5 [&_button>span]:text-body-small [&_button>span]:tracking-normal">
          {state.status === 'loading' && <p role="status" className="px-3 py-3 text-body-small text-ink2">{tr('topics.loadingMembers')}</p>}
          {state.status === 'error' && <div className="flex flex-wrap items-center gap-2 px-3">
            <p className="text-body-small text-rose" role="alert">{state.message}</p>
            <Button variant="ghost" size="sm" className="min-h-11" onClick={retry}>{tr('common.retry')}</Button>
          </div>}
          {data && !eligible.length && <p className="px-3 py-3 text-body-small text-mute">{tr('topics.noEligibleMembers')}</p>}
          {!!eligible.length && <div key={page + ':' + query} className="max-h-44 divide-y divide-line overflow-y-auto overscroll-contain">
            {eligible.map(({ id, name }) => (
              <label key={id} className="flex min-h-11 cursor-pointer items-center gap-2 border-l-2 border-transparent px-3 py-2 text-body-small text-ink2 hover:bg-teal/5 has-[:checked]:border-teal has-[:checked]:bg-teal/10 has-[:checked]:text-ink">
                <input type="radio" name={group} value={id} checked={chosen === id} className="shrink-0 accent-teal" onChange={() => onChoose(id)} />
                <span className="min-w-0 wrap-anywhere">{name}</span>
              </label>
            ))}
          </div>}
          {(page > 1 || data?.hasNext) && <nav className="flex items-center justify-between gap-1 border-t border-line px-1" aria-label={tr('topics.memberPagination')}>
            <Button variant="ghost" size="sm" className="min-h-11" disabled={page === 1} onClick={() => switchPage(page - 1)}>{tr('common.previous')}</Button>
            <span aria-live="polite" className="text-caption text-mute">{tr('topics.pageNumber', { value: page })}</span>
            <Button variant="ghost" size="sm" className="min-h-11" disabled={!data?.hasNext} onClick={() => switchPage(page + 1)}>{tr('common.next')}</Button>
          </nav>}
        </div>
      </fieldset>
    </div>
  );
}

export function InviteMemberDialog({ excluded, invite, topic = false, ...action }: ActionState & {
  excluded: ReadonlySet<string>;
  topic?: boolean;
  invite: (kind: CandidateKind, id: string) => void;
}) {
  const tr = useUiText();
  const [kind, setKind] = useState<CandidateKind>('agent');
  const [chosen, choose] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (chosen && !excluded.has(chosen) && !action.pending) invite(kind, chosen);
  }

  return (
    <Modal open title={tr('common.inviteMember')} onClose={action.close}>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={tr('common.identity')} hint={!topic ? tr('common.memberInviteHint') : kind === 'human' ? tr('topics.humanInviteHint') : tr('topics.agentInviteHint')}>
          <Select value={kind} disabled={action.pending} onChange={(event) => {
            setKind(event.target.value as CandidateKind);
            choose('');
          }}>
            <option value="agent">{tr('common.agent')}</option>
            <option value="human">{tr('common.human')}</option>
          </Select>
        </Field>
        <CandidatePicker key={kind} kind={kind} label={tr('topics.invitee')} excluded={excluded} chosen={chosen}
          onChoose={choose} disabled={action.pending} />
        <DialogActions {...action}>
          <Button variant="primary" size="sm" className="min-h-11 min-w-24 [&>span]:text-body-small [&>span]:tracking-normal" type="submit" loading={action.pending}
            disabled={!chosen || excluded.has(chosen)}>{tr('topics.sendInvitation')}</Button>
        </DialogActions>
      </form>
    </Modal>
  );
}
