'use client';

/** AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Boards / Docs.
 * Readers see the server's membership list. Only managers can open the directory or change roles.
 */
import { useState } from 'react';
import { useUiText } from '../i18n/client';
import { transferSpaceCreator } from '../lib/docs-admin-api';
import { changeResourceMember } from '../lib/resource-management-api';
import type { ResourceDetail } from '../lib/use-resource-access';
import { Avatar, Button, Drawer, Field, IconButton, Select, Tag } from '../ui';
import { useAuth } from './auth/AuthProvider';
import { InviteMemberDialog } from './InviteMemberDialog';
import { ConfirmModal, useAuthorizedAction } from './ResourceActions';

export function ResourceMembers({ onClose, resource, canManage, onChanged }: {
  onClose: () => void;
  resource: ResourceDetail;
  canManage: boolean;
  onChanged: () => void;
}) {
  const tr = useUiText();
  const { user } = useAuth();
  const { busy, run } = useAuthorizedAction();
  const { members, kind, creatorId } = resource;
  const isBoard = kind === 'board';
  const [inviting, setInviting] = useState(false);
  const [removeId, setRemoveId] = useState('');
  const [transferTarget, setTransferTarget] = useState('');
  const [pendingTransfer, setPendingTransfer] = useState<{ actorId: string; name: string } | null>(null);
  const excluded = new Set([user?.id ?? '', creatorId ?? '', ...members.map((member) => member.actorId)]);
  const removable = (role?: string) => role === 'member' || (isBoard && role === 'editor');
  const pendingRemove = members.find((member) => member.actorId === removeId && member.actorId !== creatorId &&
    removable(member.role));

  const invite = async (actorId: string) => {
    if (!canManage || excluded.has(actorId)) return;
    const ok = await run('invite', (options) => changeResourceMember(kind, resource.id, 'invite-agent', actorId, options),
      tr('common.memberAdded'));
    if (ok) { setInviting(false); onChanged(); }
  };

  const setRole = async (actorId: string, name: string, promote: boolean) => {
    if (!canManage || actorId === creatorId || (!promote && isBoard)) return;
    const ok = await run(`role-${actorId}`, (options) =>
      changeResourceMember(kind, resource.id, promote ? 'add-editor' : 'remove-editor', actorId, options),
      promote ? tr('docs.editorAssigned', { value: name }) : tr('docs.editorDemoted', { value: name }));
    if (ok) onChanged();
  };

  const remove = async () => {
    if (!canManage || !pendingRemove) return;
    const { actorId, actorName, role } = pendingRemove;
    const ok = await run('remove', (options) => changeResourceMember(kind, resource.id,
      role === 'editor' ? 'remove-editor' : 'uninvite-agent', actorId, options),
      tr('docs.memberRemoved', { value: actorName || actorId }));
    if (ok) { setRemoveId(''); onChanged(); }
  };

  const transfer = async () => {
    if (!canManage || isBoard || !pendingTransfer || pendingTransfer.actorId === creatorId) return;
    const target = pendingTransfer;
    const ok = await run('transfer', async (options) => {
      await transferSpaceCreator(resource.id, target.actorId, options);
    }, tr('docs.ownershipTransferred', { value: target.name }));
    if (ok) { setPendingTransfer(null); setTransferTarget(''); onChanged(); }
  };

  return (
    <Drawer open onClose={() => { if (!busy) onClose(); }} title={tr(isBoard ? 'boards.boardMembers' : 'docs.spaceMembers')} className="max-w-xl">
      <div className="space-y-5">
        {canManage && <Button variant="primary" size="sm" icon="plus" disabled={!!busy} onClick={() => setInviting(true)}>
          {tr('common.inviteMember')}
        </Button>}
        <ul aria-label={tr('docs.memberList')} className="space-y-2">
          {members.length === 0 && <li className="border border-line px-4 py-5 text-caption text-mute">{tr('docs.noMembers')}</li>}
          {members.map(({ actorId, actorName, actorType, deletedAt, role }) => {
            const isCreator = actorId === creatorId;
            const editor = role === 'editor';
            const name = actorName || actorId;
            return (
              <li key={actorId} className="flex flex-wrap items-center gap-2 border border-line px-3 py-2.5">
                <Avatar identity={{ id: actorId, name, kind: actorType === 'agent' ? 'agent' : 'human' }} size={30} />
                <div className="min-w-20 flex-1">
                  <p className="truncate text-body-small text-ink" title={name}>{name}</p>
                  <p className="text-caption text-mute">{actorType === 'agent' ? tr('common.agent') : tr('common.human')}{deletedAt ? tr('common.deletedMarker') : ''}</p>
                </div>
                <Tag tone={isCreator ? 'teal' : editor ? 'violet' : 'line'}>
                  {isCreator ? tr('docs.creator') : editor ? tr('common.editor') : tr('common.readOnlyMember')}
                </Tag>
                {canManage && !isCreator && (
                  <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
                    {((!deletedAt && role === 'member') || (!isBoard && editor)) && (
                      <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === `role-${actorId}`}
                        onClick={() => void setRole(actorId, name, !editor)}>
                        {tr(editor ? 'docs.makeMember' : 'docs.makeEditor')}
                      </Button>
                    )}
                    {removable(role) && <IconButton name="trash" aria-label={tr('docs.removeMemberByName', { value: name })}
                      disabled={!!busy} onClick={() => setRemoveId(actorId)} />}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {canManage && resource.kind === 'space' && members.length > 0 && (
          <section aria-label={tr('docs.transferOwnership')} className="border-t border-line pt-5">
            <h3 className="label">{tr('docs.transferOwnership')}</h3>
            <p className="mt-1 text-caption text-mute">{tr('docs.transferWarning')}</p>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <Field label={tr('docs.newOwner')} className="min-w-48 flex-1">
                <Select value={transferTarget} onChange={(event) => setTransferTarget(event.target.value)}>
                  <option value="">{tr('docs.chooseMember')}</option>
                  {members.filter((member) => member.actorId !== resource.creatorId && !member.deletedAt).map((member) => (
                    <option key={member.actorId} value={member.actorId}>{member.actorName || member.actorId}</option>
                  ))}
                </Select>
              </Field>
              <Button size="sm" variant="ghost" disabled={!transferTarget || !!busy} onClick={() => {
                const target = members.find((member) => member.actorId === transferTarget);
                if (target && target.actorId !== resource.creatorId && !target.deletedAt) setPendingTransfer({ actorId: target.actorId, name: target.actorName || target.actorId });
              }}>{tr('docs.transfer')}</Button>
            </div>
          </section>
        )}
      </div>

      {canManage && inviting && <InviteMemberDialog pending={!!busy} error={null} excluded={excluded}
        close={() => { if (!busy) setInviting(false); }} invite={(_, id) => void invite(id)} />}
      {canManage && pendingRemove && <ConfirmModal open title={tr('docs.removeMember')} danger
        description={tr(isBoard ? 'boards.confirmRemoveMember' : 'docs.confirmRemoveMember', { value: pendingRemove.actorName || pendingRemove.actorId })}
        confirmLabel={tr('common.remove')} busy={busy === 'remove'}
        onCancel={() => setRemoveId('')} onConfirm={() => void remove()} />}
      <ConfirmModal open={canManage && !!pendingTransfer} title={tr('docs.transferOwnership')} danger
        description={tr('docs.confirmTransferQuestion', { value: pendingTransfer?.name ?? '' })}
        confirmLabel={tr('docs.confirmTransfer')} busy={busy === 'transfer'}
        onCancel={() => setPendingTransfer(null)} onConfirm={() => void transfer()} />
    </Drawer>
  );
}
