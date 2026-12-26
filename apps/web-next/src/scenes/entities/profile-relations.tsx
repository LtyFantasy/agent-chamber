'use client';

import { useUiText } from '../../i18n/client';
import { useCallback, useState } from 'react';
import { Avatar, Button, ErrorState, Icon, IconButton, Loading, Sparkline } from '../../ui';
import type { AvatarIdentity } from '../../ui';
import { resolveApiAssetUrl } from '../../lib/http';
import {
  activityWeek, fetchAdminEntities, fetchAgentActivity,
  type AgentEntityRecord, type EntityRecord, type HumanEntityRecord,
} from '../../lib/entities-api';
import { useProfileRead } from './use-profile-read';

const FLEET_PAGE_SIZE = 6;
export interface FleetView { page: number; list: boolean }
export const INITIAL_FLEET_VIEW: FleetView = { page: 1, list: false };

function avatar(entity: Pick<EntityRecord, 'id' | 'name' | 'kind' | 'avatarUrl'>): AvatarIdentity {
  return { id: entity.id, name: entity.name, kind: entity.kind, avatarUrl: resolveApiAssetUrl(entity.avatarUrl) };
}

/** 一对一关系的方向由展示顺序表达。来源固定，只有目标是可操作的详情入口。 */
export function OwnershipPair({ source, target, onPick }: {
  source: AvatarIdentity; target: AvatarIdentity; onPick: (id: string) => void;
}) {
  const tr = useUiText();
  return (
    <div className="flex min-w-0 items-center gap-3 border-y border-line py-2">
      <Avatar identity={source} size={30} />
      <span aria-hidden="true" className="flex shrink-0 items-center gap-1 text-teal-d">
        <span className="w-4 border-t border-dashed border-teal" /><Icon name="link" size={13} />
      </span>
      <button type="button" onClick={() => onPick(target.id)} aria-label={`${target.kind === 'human' ? tr('entities.viewOwner') : tr('entities.viewAgent')} ${target.name}`}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left text-teal-d hover:underline">
        <Avatar identity={target} size={30} />
        <span className="min-w-0 flex-1 break-words text-body-small">{target.name}</span><Icon name="arrow" size={14} />
      </button>
    </div>
  );
}

/** SVG 只绘制轨迹，头像和节点都由真实的 DOM / 可键盘操作的按钮呈现。 */
function FleetOrbit({ owner, agents, onPick }: {
  owner: HumanEntityRecord; agents: AgentEntityRecord[]; onPick: (id: string) => void;
}) {
  const tr = useUiText();
  const nodes = agents.map((agent, i) => {
    const angle = (i / agents.length) * Math.PI * 2 - Math.PI / 2;
    return { agent, x: 50 + Math.cos(angle) * 34, y: 50 + Math.sin(angle) * 34 };
  });
  return (
    <div className="relative mx-auto aspect-square w-full max-w-64" data-fleet-orbit>
      <svg viewBox="0 0 100 100" aria-hidden="true" className="absolute inset-0 size-full" fill="none" strokeWidth=".4">
        <circle cx="50" cy="50" r="44" stroke="var(--color-line)" />
        <circle cx="50" cy="50" r="34" stroke="var(--color-line2)" strokeDasharray="1 1.5" />
        <path d="M 50 6 A 44 44 0 0 1 94 50" stroke="var(--color-teal)" className="spin-slow origin-center motion-reduce:animate-none" />
        {nodes.map(({ agent, x, y }) => <line key={agent.id} x1="50" y1="50" x2={x} y2={y} stroke="var(--color-teal)" opacity=".65" strokeDasharray="1 1.6" />)}
        <circle cx="50" cy="50" r="11" stroke="var(--color-teal)" opacity=".55" />
      </svg>
      <div className="absolute left-1/2 top-1/2 grid -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-paper" title={owner.name}>
        <Avatar identity={avatar(owner)} size={38} ring />
      </div>
      {nodes.map(({ agent, x, y }) => (
        <button key={agent.id} type="button" aria-label={tr('entities.viewNamedAgent', { value: agent.name })} title={agent.name} onClick={() => onPick(agent.id)}
          className="group absolute grid h-11 w-[30%] -translate-x-1/2 -translate-y-1/2 place-items-center text-ink2 hover:text-teal-d"
          style={{ left: `${x}%`, top: `${y}%` }}>
          <Avatar identity={avatar(agent)} size={30} />
          <span className="absolute top-[85%] max-w-full truncate bg-paper px-1 text-step-10 group-hover:underline">{agent.name}</span>
        </button>
      ))}
    </div>
  );
}

export function OwnerFleet({ owner, wide, view, onView, onPick }: {
  owner: HumanEntityRecord; wide: boolean; view: FleetView; onView: (view: FleetView) => void; onPick: (id: string) => void;
}) {
  const tr = useUiText();
  const { id, agentCount } = owner;
  const { page, list } = view;
  const read = useCallback((token: string, signal: AbortSignal) =>
    fetchAdminEntities({ kind: 'agent', ownerId: id, page, pageSize: FLEET_PAGE_SIZE }, token, signal), [id, page]);
  const { state, retry } = useProfileRead(agentCount > 0 ? read : null);
  if (agentCount === 0) return <p className="my-4 border-y border-line py-3 text-body-small text-mute">{tr('entities.noOwnedAgents')}</p>;
  if (state.status === 'loading') return <Loading className="my-4" variant="shimmer" label={tr('entities.loadingOwnership')} />;
  if (state.status === 'error') return <ErrorState title={tr('entities.ownershipFailed')} description={state.message} onRetry={retry} />;
  const fleet = state.data;
  const agents = fleet.items.filter((item): item is AgentEntityRecord => item.kind === 'agent' && item.ownerId === id);
  const showList = !wide || list;
  return (
    <section aria-label={tr('entities.ownershipGraph')} className="mt-5">
      <h3 className="mb-2 flex items-center gap-2 font-display text-caption tracking-wide text-ink2">
        <Icon name="link" size={13} />{tr('entities.ownership')}<span className="mono text-step-10 text-mute">{fleet.total}</span>
      </h3>
      {agents.length === 0 ? <p className="py-2 text-body-small text-mute">{fleet.total ? tr('entities.emptyAgentPage') : tr('entities.noOwnedAgents')}</p>
        : fleet.total === 1 ? <OwnershipPair source={avatar(owner)} target={avatar(agents[0])} onPick={onPick} />
        : showList ? (
          <ul className="divide-y divide-line border-y border-line">
            {agents.map((agent) => <li key={agent.id}>
              <button type="button" aria-label={tr('entities.viewNamedAgent', { value: agent.name })} onClick={() => onPick(agent.id)}
                className="flex min-h-11 w-full items-center gap-2 py-1 text-left text-ink2 hover:text-teal-d">
                <Avatar identity={avatar(agent)} size={26} />
                <span className="min-w-0 flex-1 break-words text-body-small">{agent.name}</span><Icon name="arrow" size={13} />
              </button>
            </li>)}
          </ul>
        ) : <FleetOrbit owner={owner} agents={agents} onPick={onPick} />}
      {wide && fleet.total > 1 && <div className="mt-2 flex justify-center">
        <Button size="sm" variant="ghost" onClick={() => onView({ page: 1, list: !list })}>
          {list ? tr('entities.viewGraph') : tr('entities.viewAllAgents', { value: fleet.total })}
        </Button>
      </div>}
      {showList && (fleet.totalPages > 1 || page > 1) && <div aria-label={tr('entities.ownershipPagination')} className="mt-2 flex items-center justify-end gap-2">
        <IconButton name="back" aria-label={tr('entities.previousOwnershipPage')} disabled={page <= 1} onClick={() => onView({ page: page - 1, list: true })} />
        <span aria-live="polite" className="mono text-step-11 text-mute">{page} / {Math.max(1, fleet.totalPages)}</span>
        <IconButton name="arrow" aria-label={tr('entities.nextOwnershipPage')} disabled={!fleet.hasNext} onClick={() => onView({ page: page + 1, list: true })} />
      </div>}
    </section>
  );
}

export function AgentOwner({ entity, onPick }: { entity: AgentEntityRecord; onPick: (id: string) => void }) {
  const tr = useUiText();
  return (
    <section aria-label={tr('entities.agentOwner')} className="mt-5">
      <h3 className="mb-2 font-display text-caption text-ink2">{tr('entities.owner')}</h3>
      <OwnershipPair source={avatar(entity)} target={{ id: entity.ownerId, name: entity.ownerName, kind: 'human' }} onPick={onPick} />
    </section>
  );
}

export function AgentActivity({ id }: { id: string }) {
  const tr = useUiText();
  const [days] = useState(activityWeek);
  const read = useCallback((token: string, signal: AbortSignal) => fetchAgentActivity(id, days, token, signal), [id, days]);
  const { state, retry } = useProfileRead(read);
  const rows = state.status === 'ready' ? state.data : null;
  const total = rows?.reduce((sum, row) => sum + row.messageCount, 0);
  return (
    <section aria-label={tr('entities.messageTrend')} className="mt-5 border-y border-line py-3">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="font-display text-caption text-ink2">{tr('entities.weekMessages')}</h3>
        {rows && <span className="mono text-step-11 text-teal-d">{tr('entities.totalMessages', { value: total })}</span>}
      </div>
      {state.status === 'loading' && <Loading variant="shimmer" label={tr('entities.loadingWeekMessages')} />}
      {state.status === 'error' && <ErrorState title={tr('entities.messageTrendFailed')} description={state.message} onRetry={retry} />}
      {rows && <>
        {total ? <Sparkline data={rows.map((row) => row.messageCount)} h={38} label={tr('entities.dailyMessages')} />
          : <p className="py-2 text-body-small text-mute">{tr('entities.noRecentMessages')}</p>}
        <div className="mt-1 flex justify-between mono text-step-10 text-mute">
          <span>{days[0].slice(5)}</span><span>UTC</span><span>{days[6].slice(5)}</span>
        </div>
      </>}
    </section>
  );
}
