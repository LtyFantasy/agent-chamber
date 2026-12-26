'use client';

/** AGENT-CODE-HOOK | Remote Harness §3.2–3.4、§8.2、§12.14
 * 只从目录管理本人名下的 Agent。打开协作设置不得触发 select/open。移除读者或换绑须同时丢弃关联授权。 */
import { useUiText } from '../../i18n/client';
import { useEffect, useRef, useState } from 'react';
import type { SessionBinding, RemoteSession } from '@agent-chamber/remote-protocol';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Input, Modal, Select, Toggle } from '../../ui';
import { permissionSummary, ReaderPermissions } from './ReaderPermissions';

type Props = { api: RemoteApi; session: RemoteSession; ownerId: string; close: () => void };

export function BindingDialog({ api, session, ownerId, close }: Props) {
  const tr = useUiText();
  const [initial, setInitial] = useState<SessionBinding>();
  const [draft, setDraft] = useState<SessionBinding>();
  const [editing, setEditing] = useState('');
  const [mine, setMine] = useState(new Map<string, string>());
  const [q, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const save = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setInitial(undefined);
    setDraft(undefined);
    setEditing('');
    setPage(1);
    setQuery('');
    setError('');
    Promise.all([api.binding(session.id, signal), api.ownedAgents(ownerId, signal)])
      .then(([current, agents]) => {
        if (signal.aborted) return;
        setInitial(current);
        setDraft(current);
        setMine(agents);
      })
      .catch(() => {
        if (!signal.aborted) setError(tr('remote.collaborationLoadFailed'));
      });
    return () => {
      controller.abort();
      save.current?.abort();
    };
  }, [api, session.id, ownerId, reload]);
  const target = draft?.agentId;
  // A retired subject is redacted. Its version still fences explicit unbinding.
  const retired = !!initial?.version && !initial.agentId;
  // Both selectors use the same owner-filtered, fully paged snapshot. Never
  // query the site-wide directory just to choose a session reader.
  const term = q.trim().toLowerCase();
  const candidates = Array.from(mine).filter(
    ([id, name]) => id !== target && (name.toLowerCase().includes(term) || id.includes(term)),
  );
  const pageSize = 20;
  function toggleReader(id: string) {
    if (!draft) return;
    if (!draft.readerIds.includes(id)) {
      setDraft({ ...draft, readerIds: [...draft.readerIds, id] });
      return;
    }
    // 已选列表和目录都能撤销，取消后重选只能恢复基础状态读取。
    setDraft({
      ...draft,
      readerIds: draft.readerIds.filter((reader) => reader !== id),
      permissions: draft.permissions?.filter((p) => p.readerId !== id),
    });
  }
  const readerName = (id: string) => mine.get(id) ?? tr('remote.unavailableAgent');
  async function confirm() {
    if (!draft || save.current) return;
    const controller = new AbortController();
    save.current = controller;
    setSaving(true);
    try {
      await api.binding(session.id, controller.signal, draft);
      if (!controller.signal.aborted) close();
    } catch {
      if (!controller.signal.aborted) setError(tr('remote.linkSaveUnconfirmed'));
    } finally {
      save.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }
  return (
    <Modal
      open
      title={tr('remote.sessionCollaboration')}
      className="min-w-0"
      onClose={() => {
        if (!saving) close();
      }}
    >
      <div className="min-w-0 space-y-4 text-body text-ink">
        <p className="break-words">{session.title || tr('remote.untitledSession')}</p>
        {error && (
          <div role="alert" className="space-y-2">
            <p>{error}</p>
            <Button onClick={() => setReload((v) => v + 1)}>{tr('common.reloadData')}</Button>
          </div>
        )}
        {!draft && !error && <p role="status">{tr('remote.loadingCollaboration')}</p>}
        {draft && initial && (
          <fieldset disabled={saving || !!error} className="min-w-0 space-y-4">
            <label className="block space-y-2">
              <span>{tr('remote.linkMyAgent')}</span>
              <Select
                className="w-full min-w-0"
                value={draft.agentId ?? ''}
                onChange={(e) => {
                  const agentId = e.target.value || null;
                  setDraft({ version: initial.version, agentId, primary: false, readerIds: [] });
                  setQuery('');
                  setPage(1);
                }}
              >
                <option value="">
                  {retired ? tr('remote.linkExpired') : tr('common.noBinding')}
                </option>
                {initial.agentId && !mine.has(initial.agentId) && (
                  <option disabled value={initial.agentId}>
                    {tr('remote.originalAgentUnavailable')}
                  </option>
                )}
                {Array.from(mine, ([id, name]) => (
                  <option key={id} value={id}>
                    {name} · {id.slice(0, 8)}
                  </option>
                ))}
              </Select>
            </label>
            <p className="text-label text-ink2">
              {tr('remote.unlinkInheritance', {
                value: retired
                  ? tr('remote.previousLinkInactive')
                  : tr('remote.sessionSharingOnly'),
                value2:
                  initial.agentId &&
                  target !== initial.agentId &&
                  tr('remote.revokePreviousSharing'),
              })}
            </p>
            {target && (
              <>
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.primary}
                    onChange={(e) => setDraft({ ...draft, primary: e.target.checked })}
                  />
                  {tr('remote.setPrimarySession')}
                </label>
                {draft.primary && (!initial.primary || target !== initial.agentId) && (
                  <p className="text-label text-ink2">{tr('remote.replacePrimarySession')}</p>
                )}
                <Toggle
                  className="w-full justify-between"
                  label={tr('remote.pauseAllTopicAlerts')}
                  checked={draft.paused ?? false}
                  onChange={(paused) => setDraft({ ...draft, paused })}
                />
                <div className="space-y-2">
                  <h3 className="font-medium">
                    {tr('remote.statusViewers', { value: draft.readerIds.length })}
                  </h3>
                  <p className="text-label text-ink2">{tr('remote.sharingDefaults')}</p>
                  {!!draft.readerIds.length && (
                    <ul
                      aria-label={tr('remote.selectedViewers')}
                      tabIndex={0}
                      className="max-h-52 overflow-y-auto divide-y divide-line"
                    >
                      {draft.readerIds.map((id) => (
                        <li key={id} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
                          <div className="min-w-0 flex-1 basis-40">
                            <div className="flex items-center gap-2">
                              <span className="truncate">{readerName(id)}</span>
                              <span className="shrink-0 text-code text-mute-strong">
                                {id.slice(0, 8)}
                              </span>
                            </div>
                            <p className="text-label text-ink2">
                              {permissionSummary(draft.permissions?.find((p) => p.readerId === id))}
                            </p>
                          </div>
                          <div className="ml-auto flex gap-2">
                            <Button
                              size="sm"
                              aria-label={tr('remote.editCollaborationPermissions', {
                                value: readerName(id),
                                value2: id.slice(0, 8),
                              })}
                              aria-haspopup="dialog"
                              onClick={() => setEditing(id)}
                            >
                              {tr('remote.permissions')}
                            </Button>
                            <Button
                              size="sm"
                              aria-label={tr('remote.removeViewer', { value: id.slice(0, 8) })}
                              onClick={() => toggleReader(id)}
                            >
                              {tr('common.remove')}
                            </Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  <Input
                    aria-label={tr('remote.findViewer')}
                    placeholder={tr('remote.findAgent')}
                    value={q}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setPage(1);
                    }}
                  />
                  <div
                    role="region"
                    aria-label={tr('remote.viewerDirectory')}
                    tabIndex={0}
                    className="max-h-40 overflow-y-auto"
                  >
                    {candidates.slice((page - 1) * pageSize, page * pageSize).map(([id, name]) => {
                      const checked = draft.readerIds.includes(id);
                      return (
                        <label className="flex min-h-11 items-center gap-2" key={id}>
                          <input
                            type="checkbox"
                            disabled={!checked && draft.readerIds.length >= 50}
                            checked={checked}
                            onChange={() => toggleReader(id)}
                          />
                          <span className="truncate">{name}</span>
                          <span className="text-code text-mute-strong">{id.slice(0, 8)}</span>
                        </label>
                      );
                    })}
                    {!candidates.length && <p>{tr('remote.noMatchingAgents')}</p>}
                    {page > 1 && (
                      <Button size="sm" onClick={() => setPage(page - 1)}>
                        {tr('common.previous')}
                      </Button>
                    )}
                    {candidates.length > page * pageSize && (
                      <Button size="sm" onClick={() => setPage(page + 1)}>
                        {tr('common.next')}
                      </Button>
                    )}
                  </div>
                </div>
              </>
            )}
            <div className="sticky -bottom-6 -mx-2 flex flex-wrap justify-end gap-2 border-t border-line bg-paper-raised px-2 py-3">
              <Button onClick={close}>{tr('common.cancel')}</Button>
              <Button
                variant="primary"
                disabled={(!retired && draft === initial) || (!!target && !mine.has(target))}
                onClick={confirm}
              >
                {saving
                  ? tr('common.savingEllipsis')
                  : !target
                    ? tr('remote.unlink')
                    : tr('remote.saveSettings')}
              </Button>
            </div>
          </fieldset>
        )}
        {draft && editing && draft.readerIds.includes(editing) && (
          <ReaderPermissions
            readerId={editing}
            name={readerName(editing)}
            initial={draft.permissions?.find((p) => p.readerId === editing)}
            session={session}
            paused={draft.paused ?? false}
            close={() => setEditing('')}
            apply={(permission) => {
              const permissions = (draft.permissions ?? []).filter((p) => p.readerId !== editing);
              if (permission.activity || permission.messageLimit || permission.notify)
                permissions.push(permission);
              setDraft({ ...draft, permissions });
              setEditing('');
            }}
          />
        )}
      </div>
    </Modal>
  );
}
