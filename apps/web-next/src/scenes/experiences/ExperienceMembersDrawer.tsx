'use client';

import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { EXPERIENCE_MEMBER_ROLES, type ExperienceMemberRole } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { readAssigneeCandidates } from '../../lib/board-task-api';
import {
  inviteExperienceMember,
  isExperienceError,
  readExperienceMembers,
  removeExperienceMember,
  updateExperienceMemberRole,
} from '../../lib/experience-api';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError, resolveApiAssetUrl } from '../../lib/http';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Avatar,
  Button,
  Drawer,
  ErrorState,
  Field,
  Input,
  Modal,
  Select,
  Skeleton,
  Tag,
} from '../../ui';

interface PendingAction {
  kind: 'invite' | 'role' | 'remove';
  actorId: string;
  name: string;
  role: ExperienceMemberRole;
}

export interface ExperienceMembersDrawerProps {
  open: boolean;
  onClose: () => void;
}

export function ExperienceMembersDrawer({ open, onClose }: ExperienceMembersDrawerProps) {
  const tr = useUiText();
  const { status, user, getAccessToken, refreshAccessToken } = useAuth();
  const [revision, setRevision] = useState(0);
  const [candidateRevision, setCandidateRevision] = useState(0);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [candidateQuery, setCandidateQuery] = useState('');
  const [candidateSearch, setCandidateSearch] = useState('');
  const [candidatePage, setCandidatePage] = useState(1);
  const [selected, setSelected] = useState<{ id: string; name: string } | null>(null);
  const [inviteRole, setInviteRole] = useState<ExperienceMemberRole>('reviewer');
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef<AbortController | null>(null);
  const readMembers = useCallback(
    (token: string, signal: AbortSignal) => readExperienceMembers(token, signal),
    [],
  );
  const members = useAuthenticatedRead(open ? readMembers : null, revision);
  const data = members.state.status === 'ready' ? members.state.data : null;
  const isAdmin = status === 'authenticated' && user?.role === 'admin';
  const isOwner = Boolean(
    data?.items.some((member) => member.actorId === user?.id && member.role === 'owner'),
  );
  const canManage = isAdmin || isOwner;
  const readCandidates = useCallback(
    (token: string, signal: AbortSignal) =>
      readAssigneeCandidates(token, 'agent', candidateSearch, candidatePage, signal),
    [candidatePage, candidateSearch],
  );
  const candidates = useAuthenticatedRead(
    open && inviteOpen && canManage ? readCandidates : null,
    candidateRevision,
  );

  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    if (open) return;
    operation.current?.abort();
    operation.current = null;
    setBusy(false);
    setPending(null);
    setSelected(null);
    setError('');
    setInviteOpen(false);
    setInviteRole('reviewer');
    setCandidateQuery('');
    setCandidateSearch('');
    setCandidatePage(1);
    // Closing loses write certainty. A later reopen must read the server rather than trusting the old member list.
    setRevision((value) => value + 1);
    setCandidateRevision((value) => value + 1);
  }, [open]);

  async function execute() {
    if (!pending || busy) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    const action = pending;
    try {
      await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => {
          if (action.kind === 'invite')
            return inviteExperienceMember(action.actorId, action.role, token, controller.signal);
          if (action.kind === 'role')
            return updateExperienceMemberRole(
              action.actorId,
              action.role,
              token,
              controller.signal,
            );
          return removeExperienceMember(action.actorId, token, controller.signal);
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setPending(null);
      setSelected(null);
      setRevision((value) => value + 1);
      setCandidateRevision((value) => value + 1);
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(
        isExperienceError(failure, 409, 13005)
          ? tr('experiences.differentMemberRole')
          : failure instanceof HttpError
            ? failure.message
            : tr('experiences.memberActionFailed'),
      );
      // The write may have taken effect server-side. Never keep showing a stale member list.
      setRevision((value) => value + 1);
      setCandidateRevision((value) => value + 1);
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  function mayManageRow(role: ExperienceMemberRole) {
    return isAdmin || (isOwner && role === 'reviewer');
  }
  const memberIds = new Set(data?.items.map((member) => member.actorId) ?? []);
  const candidateItems =
    candidates.state.status === 'ready'
      ? candidates.state.data.items.filter((candidate) => !memberIds.has(candidate.id))
      : [];

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={tr('experiences.libraryMembers')}
      className="max-w-xl"
    >
      <div className="space-y-5" data-testid="experience-members">
        <p className="text-body-small text-ink2">{tr('experiences.memberPermissions')}</p>
        {canManage && (
          <Button icon="plus" onClick={() => setInviteOpen((value) => !value)}>
            {inviteOpen ? tr('experiences.collapseInvite') : tr('experiences.inviteActiveAgent')}
          </Button>
        )}
        {inviteOpen && canManage && (
          <section
            className="space-y-4 border border-line p-4"
            aria-label={tr('experiences.inviteMembers')}
          >
            <div className="flex flex-wrap items-end gap-2">
              <Field label={tr('experiences.searchActiveAgents')} className="min-w-0 flex-1">
                <Input
                  value={candidateQuery}
                  onChange={(event) => setCandidateQuery(event.target.value)}
                />
              </Field>
              <Button
                onClick={() => {
                  setCandidateSearch(candidateQuery.trim());
                  setCandidatePage(1);
                }}
              >
                {tr('common.searchAction')}
              </Button>
            </div>
            {candidates.state.status === 'loading' ? (
              <Skeleton label={tr('experiences.loadingAgentCandidates')} />
            ) : candidates.state.status === 'error' ? (
              <ErrorState
                title={tr('common.suggestionsFailed')}
                description={candidates.state.message}
                onRetry={candidates.retry}
              />
            ) : (
              <div className="space-y-2">
                <ul className="space-y-2">
                  {candidateItems.map((candidate) => (
                    <li key={candidate.id}>
                      <button
                        type="button"
                        aria-pressed={selected?.id === candidate.id}
                        onClick={() => setSelected(candidate)}
                        className="flex min-h-11 w-full items-center justify-between border border-line px-3 text-left text-body-small text-ink2 aria-pressed:border-teal aria-pressed:text-teal-d"
                      >
                        {candidate.name}
                        {selected?.id === candidate.id && (
                          <Tag tone="teal">{tr('experiences.selected')}</Tag>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
                {candidateItems.length === 0 && (
                  <p className="text-body-small text-ink2">{tr('experiences.noActiveAgents')}</p>
                )}
                <div className="flex justify-between">
                  <Button
                    size="sm"
                    disabled={candidatePage <= 1}
                    onClick={() => setCandidatePage((value) => value - 1)}
                  >
                    {tr('common.previous')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={!candidates.state.data.hasNext}
                    onClick={() => setCandidatePage((value) => value + 1)}
                  >
                    {tr('common.next')}
                  </Button>
                </div>
              </div>
            )}
            <Field label={tr('experiences.inviteRole')}>
              <Select
                value={inviteRole}
                disabled={!isAdmin}
                onChange={(event) => setInviteRole(event.target.value as ExperienceMemberRole)}
              >
                {EXPERIENCE_MEMBER_ROLES.map((role) => (
                  <option key={role} value={role} disabled={!isAdmin && role === 'owner'}>
                    {role === 'owner' ? tr('experiences.spaceOwner') : tr('experiences.reviewer')}
                  </option>
                ))}
              </Select>
            </Field>
            <Button
              variant="primary"
              disabled={!selected}
              onClick={() =>
                selected &&
                setPending({
                  kind: 'invite',
                  actorId: selected.id,
                  name: selected.name,
                  role: inviteRole,
                })
              }
            >
              {tr('experiences.reviewInvite')}
            </Button>
          </section>
        )}
        {members.state.status === 'loading' ? (
          <Skeleton label={tr('experiences.loadingMembers')} />
        ) : members.state.status === 'error' ? (
          <ErrorState
            title={tr('experiences.membersFailed')}
            description={members.state.message}
            onRetry={members.retry}
          />
        ) : data && data.items.length === 0 ? (
          <p className="text-body-small text-ink2">{tr('experiences.noMembers')}</p>
        ) : data ? (
          <ul className="space-y-3">
            {data.items.map((member) => {
              const name = member.actorName || member.actorId.slice(0, 8);
              return (
                <li
                  key={member.actorId}
                  data-testid={`experience-member-${member.actorId}`}
                  className="space-y-3 border-b border-line pb-3"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                    {member.actorType && (
                      <Avatar
                        identity={{
                          id: member.actorId,
                          name,
                          kind: member.actorType,
                          avatarUrl: resolveApiAssetUrl(member.avatarUrl) ?? undefined,
                        }}
                        size={32}
                      />
                    )}
                    <span className="min-w-0 flex-1 break-all text-body-small text-ink">
                      {name}
                    </span>
                    <Tag tone={member.role === 'owner' ? 'violet' : 'line'}>
                      {member.role === 'owner'
                        ? tr('experiences.spaceOwner')
                        : tr('experiences.reviewer')}
                    </Tag>
                    {member.deletedAt && <Tag tone="amber">{tr('common.deleted')}</Tag>}
                  </div>
                  {mayManageRow(member.role) && (
                    <div className="flex flex-wrap items-end gap-2">
                      <Field label={tr('experiences.changeRoleFor', { value: name })}>
                        <Select
                          value={member.role}
                          disabled={!isAdmin}
                          onChange={(event) =>
                            setPending({
                              kind: 'role',
                              actorId: member.actorId,
                              name,
                              role: event.target.value as ExperienceMemberRole,
                            })
                          }
                        >
                          {EXPERIENCE_MEMBER_ROLES.map((role) => (
                            <option key={role} value={role}>
                              {role === 'owner'
                                ? tr('experiences.spaceOwner')
                                : tr('experiences.reviewer')}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Button
                        size="sm"
                        icon="trash"
                        onClick={() =>
                          setPending({
                            kind: 'remove',
                            actorId: member.actorId,
                            name,
                            role: member.role,
                          })
                        }
                      >
                        {tr('common.remove')}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
      <Modal
        open={pending !== null}
        onClose={() => {
          if (!busy) {
            operation.current?.abort();
            setPending(null);
            setError('');
          }
        }}
        title={
          pending?.kind === 'invite'
            ? tr('experiences.confirmInvitation')
            : pending?.kind === 'role'
              ? tr('experiences.confirmRoleChange')
              : tr('experiences.confirmRemoval')
        }
      >
        {pending && (
          <div className="space-y-4">
            <p className="text-body-small text-ink2">
              {pending.kind === 'invite'
                ? tr('experiences.inviteAs', {
                    value: pending.name,
                    value2:
                      pending.role === 'owner'
                        ? tr('experiences.spaceOwner')
                        : tr('experiences.reviewer'),
                  })
                : pending.kind === 'role'
                  ? tr('experiences.changeRoleAtomic', {
                      value: pending.name,
                      value2:
                        pending.role === 'owner'
                          ? tr('experiences.spaceOwner')
                          : tr('experiences.reviewer'),
                    })
                  : tr('experiences.revokeRole', { value: pending.name })}
            </p>
            {error && (
              <p role="alert" className="text-body-small text-rose">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-3">
              <Button disabled={busy} onClick={() => setPending(null)}>
                {tr('common.cancel')}
              </Button>
              <Button variant="primary" loading={busy} onClick={() => void execute()}>
                {error ? tr('experiences.retryAction') : tr('experiences.confirmAction')}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </Drawer>
  );
}
