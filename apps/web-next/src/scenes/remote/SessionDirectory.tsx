/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.19、§12.31
 * 目录中的查找、分组、记忆和翻页仅改变呈现。打开、新建和协作由不同的显式操作触发。
 */
import { localFormatter } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import type { RemoteEndpoint, RemoteSession } from '@agent-chamber/remote-protocol';
import { Button, Drawer, EmptyState, Icon, IconButton, Input, StatusDot } from '../../ui';
import { useDirectorySwipe } from './use-directory-swipe';
import { cn } from '../../utils/cn';
import { sessionPhase, time } from './SessionInfo';
import { SubagentSummary } from './NativeSessionInfo';
import { clientNames } from './DiscoveryEditor';
import {
  directoryTree,
  filterDirectory,
  indexDirectory,
  type DirectoryRow,
} from './session-directory';
import type { Commands } from './use-commands';

const PREVIEW = 3;
const PAGE_SIZE = 20;
const actions =
  'min-w-11 min-h-11 shrink-0 border-transparent text-mute-strong hover:border-transparent hover:text-teal-d';
const toggle =
  'min-w-0 min-h-11 flex flex-1 items-center gap-2 text-left cursor-pointer focus-visible:-outline-offset-2';

export type DirectoryHandle = { reveal: (sessionId: string, reason: 'created' | 'return') => void };
type Props = {
  ref: Ref<DirectoryHandle>;
  /** 移动详情仅在抽屉打开时将同一份目录内容放入 Portal。 */
  closeDrawer?: () => void;
  ownerId: string;
  devices: RemoteEndpoint[];
  sessions: RemoteSession[];
  selected: string;
  lastViewed: string;
  commands: Commands;
  createDisabled: boolean;
  manage: (id?: string) => void;
  create: (group: string) => void;
  select: (device: RemoteEndpoint, session: RemoteSession) => void;
  bind: (id: string) => void;
  rename: (session: RemoteSession) => void;
};

// 只记折叠键，不持久化标题、路径、搜索词或会话。浏览器禁用存储时仍可在本页折叠。
function readCollapsed(key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
      return new Set(value);
  } catch {
    /* 受限存储或过期格式。 */
  }
  return new Set();
}

function Chevron({ open }: { open: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'inline-block size-1.5 shrink-0 border-r border-b border-current transition-transform motion-reduce:transition-none',
        open ? 'rotate-45 -translate-y-px' : '-rotate-45',
      )}
    />
  );
}

// 只用本地产品图标，来源和权属见 public/harness/NOTICE.txt。目录文本不参与拼接 URL。
const clientIcons = new Map([
  [clientNames.codex, '/harness/codex.webp'],
  [clientNames['kimi-desktop'], '/harness/kimi-code.png'],
  [clientNames['kimi-web'], '/harness/kimi-code.png'],
  [clientNames['deepseek-harness'], '/harness/deepseek-harness.svg'],
  [clientNames['claude-code'], '/harness/claude-code.svg'],
  [clientNames.antigravity, '/harness/antigravity.svg'],
]);

function ClientMark({ name }: { name: string }) {
  const icon = clientIcons.get(name);
  const [failed, setFailed] = useState<string>();
  if (icon && icon !== failed)
    return (
      <img
        src={icon}
        width={24}
        height={24}
        className="shrink-0 object-contain"
        alt=""
        aria-hidden="true"
        onError={() => setFailed(icon)}
      />
    );
  return <Icon name="terminal" size={20} className="shrink-0 text-teal-d" />;
}

function Activity({ active, pending }: { active: number; pending: number }) {
  const tr = useUiText();
  if (!active && !pending) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-2 text-label font-medium">
      {active > 0 && (
        <span className="text-teal-d">{tr('remote.activeBadge', { value: active })}</span>
      )}
      {pending > 0 && (
        <span className="inline-flex items-center gap-1 text-ink2">
          <span aria-hidden className="size-1.5 rounded-full bg-amber" />
          {tr('remote.pendingBadge', { value: pending })}
        </span>
      )}
    </span>
  );
}

// 目录用紧凑的状态文字给标题留出空间。离线时不能把旧快照当成正在执行。
function RowStatus({ row }: { row: DirectoryRow }) {
  const tr = useUiText();
  if (row.session.archivedWorkspace)
    return (
      <span className="shrink-0 text-label text-mute-strong">{tr('remote.beforeReplacement')}</span>
    );
  const state = row.session.phase;
  const pending = state === 'input' || state === 'approval';
  if (!row.device.online || !(pending || state === 'error' || state === 'active')) {
    return (
      <span className="text-label shrink-0 text-mute-strong">
        {row.device.online ? sessionPhase(row.session) : tr('common.offline')}
      </span>
    );
  }
  return (
    <span
      className={
        'shrink-0 inline-flex items-center gap-1 text-code font-medium ' +
        (pending ? 'text-ink2' : state === 'error' ? 'text-rose' : 'text-teal-d')
      }
    >
      <span
        aria-hidden
        className={cn('size-1.5 rounded-full', pending ? 'bg-amber' : 'bg-current')}
      />
      {sessionPhase(row.session)}
    </span>
  );
}

const clock = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }),
);
const shortDate = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit' }),
);
function stamp(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return '—';
  return date.toDateString() === new Date().toDateString()
    ? clock().format(date)
    : shortDate().format(date);
}

// 会话操作和选择分开。菜单跟随列表滚动，靠近下沿时向上展开。
function SessionActions({
  row,
  bind,
  rename,
}: Pick<Props, 'bind' | 'rename'> & { row: DirectoryRow }) {
  const tr = useUiText();
  const { session, device } = row;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [side, setSide] = useState<'above' | 'below'>();
  const canRename = device.online && session.capabilities.native?.rename;
  const item =
    'flex w-full min-h-11 items-center gap-2 px-3 text-body-small text-ink cursor-pointer hover:bg-teal/10 focus-visible:-outline-offset-2';
  const dismiss = () => {
    setSide(undefined);
    trigger.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!side) return;
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setSide(undefined);
    };
    // 抽屉在 document 捕获 Esc，先在窗口消费一次，保留目录和焦点。
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    return () => {
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
    };
  }, [side]);

  return (
    <div ref={root} className="relative shrink-0">
      <button
        type="button"
        ref={trigger}
        aria-label={tr('remote.moreSessionActions')}
        aria-description={session.title}
        title={tr('remote.moreSessionActions')}
        aria-expanded={!!side}
        className={cn(
          'flex size-11 cursor-pointer items-center justify-center gap-1 text-mute-strong hover:text-teal-d focus-visible:-outline-offset-2 motion-safe:transition-opacity',
          side
            ? 'text-teal-d'
            : '[@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100',
        )}
        onClick={(event) => {
          if (side) return dismiss();
          const button = event.currentTarget;
          const bounds = button.getBoundingClientRect();
          const list = button.closest('[role="region"]')!.getBoundingClientRect();
          const space = list.bottom - bounds.bottom;
          setSide(
            space < (canRename ? 100 : 56) && bounds.top - list.top > space ? 'above' : 'below',
          );
        }}
      >
        {[0, 1, 2].map((i) => (
          <span key={i} aria-hidden className="size-1 rounded-full bg-current" />
        ))}
      </button>
      {side && (
        <div
          role="group"
          aria-label={tr('remote.sessionActions')}
          className={cn(
            'absolute right-2 z-10 w-36 rounded-xl border border-line bg-paper p-1 shadow-lift',
            side === 'above' ? 'bottom-full' : 'top-full',
          )}
        >
          {canRename && (
            <button
              type="button"
              className={item}
              onClick={() => {
                dismiss();
                rename(session);
              }}
            >
              <Icon name="edit" />
              {tr('remote.renameSession')}
            </button>
          )}
          <button
            type="button"
            className={item}
            onClick={() => {
              dismiss();
              bind(session.id);
            }}
          >
            <Icon name="users" />
            {tr('remote.sessionCollaboration')}
          </button>
        </div>
      )}
    </div>
  );
}

function SessionRow({
  row,
  selected,
  lastViewed,
  commands,
  select,
  bind,
  rename,
}: Pick<Props, 'selected' | 'lastViewed' | 'commands' | 'select' | 'bind' | 'rename'> & {
  row: DirectoryRow;
}) {
  const tr = useUiText();
  const { session: s, device: d, project } = row;
  const recent = !selected && lastViewed === s.id;
  const native = s.archivedWorkspace ? undefined : s.capabilities.native;
  const draft =
    !s.archivedWorkspace && (!!commands.drafts[s.id] || !!commands.staged[s.id]?.length);
  return (
    <div
      className={cn(
        'group/row ml-5 flex items-center border-l-2',
        s.id === selected || recent
          ? 'bg-teal/10 border-l-teal'
          : 'border-l-transparent hover:bg-paper-raised',
      )}
    >
      <button
        type="button"
        className="min-w-0 flex-1 text-left cursor-pointer py-2 pl-3 space-y-1 focus-visible:-outline-offset-2"
        data-session-id={s.id}
        data-last-viewed={recent || undefined}
        aria-current={s.id === selected ? 'true' : undefined}
        onClick={() => select(d, s)}
      >
        <span className="flex gap-2 items-center">
          <bdi
            className="min-w-0 flex-1 truncate font-medium text-body leading-snug text-ink"
            title={s.title}
          >
            {s.title || tr('remote.untitledSession')}
          </bdi>
          <time
            className="shrink-0 mono text-label text-mute-strong"
            dateTime={s.updatedAt}
            title={time(s.updatedAt)}
          >
            {stamp(s.updatedAt)}
          </time>
        </span>
        <span className="flex items-center gap-1.5 text-code leading-tight text-mute-strong">
          <Icon name="folder" size={13} className="shrink-0" />
          <bdi className="truncate" title={project}>
            {project}
          </bdi>
          {d.online && native?.subagents && <SubagentSummary session={s} />}
          {(draft || recent) && (
            <span className="shrink-0 text-teal-d">
              {draft ? tr('remote.draft') : tr('remote.lastOpened')}
            </span>
          )}
          <span className="ml-auto shrink-0">
            <RowStatus row={row} />
          </span>
        </span>
      </button>
      {s.archivedWorkspace ? (
        <span aria-hidden className="w-11 shrink-0" />
      ) : (
        <SessionActions row={row} bind={bind} rename={rename} />
      )}
    </div>
  );
}

export function SessionDirectory({
  ref,
  closeDrawer,
  ownerId,
  devices,
  sessions,
  createDisabled,
  manage,
  create,
  ...rowProps
}: Props) {
  const tr = useUiText();
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  // 归档在每次进入目录时默认收起，不写进设备折叠偏好。
  const [archives, setArchives] = useState(() => new Set<string>());
  const list = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const inDrawer = !!closeDrawer;
  const swipe = useDirectorySwipe('close', () => closeDrawer?.());
  const storageKey = 'chamber.remote.collapsed.v1.' + ownerId;
  const [collapsed, setCollapsed] = useState(() => readCollapsed(storageKey));
  const [limits, setLimits] = useState<Record<string, number>>({});
  // 查找暂时展开命中的路径。查找中手动折叠及展开更多不写回平常的浏览状态。
  const [foldedHits, setFoldedHits] = useState(() => new Set<string>());
  const [hitLimits, setHitLimits] = useState<Record<string, number>>({});
  const closed = query ? foldedHits : collapsed;
  const setClosed = query ? setFoldedHits : setCollapsed;
  const counts = query ? hitLimits : limits;
  const setCounts = query ? setHitLimits : setLimits;
  const preview = query ? PAGE_SIZE : PREVIEW;
  const index = useMemo(() => indexDirectory(devices, sessions), [devices, sessions]);
  const { matches, hits } = useMemo(() => filterDirectory(index, query), [index, query]);
  const branches = useMemo(
    () => directoryTree(index.groups, query ? hits : undefined),
    [index, query, hits],
  );
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...collapsed]));
    } catch {
      /* 保留内存状态 */
    }
  }, [collapsed, storageKey]);
  useLayoutEffect(() => {
    scrollTop.current = 0;
    if (list.current) list.current.scrollTop = 0;
  }, [query]);

  // Portal 切换会替换滚动节点，保留搜索、分页和展开状态，不用 reveal 重置筛选。
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = scrollTop.current;
  }, [inDrawer]);

  const searchFor = (text: string) => {
    setSearch(text);
    setFoldedHits(new Set());
    setHitLimits({});
  };
  const fold = (key: string, archive = false) => {
    const toggleArchive = archive && !query;
    const next = new Set(toggleArchive ? archives : closed);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    if (toggleArchive) setArchives(next);
    else setClosed(next);
  };

  // 会话可能在详情打开期间跨页、改名或新建。按最新目录还原路径，仅在已不匹配时清除筛选。
  useImperativeHandle(ref, () => ({
    reveal(id, reason) {
      const row = index.rows.find((item) => item.session.id === id);
      if (!row) return;
      const reset = !hits.has(row);
      if (reset) searchFor('');
      const rows = reset ? index.rows : matches;
      const archived = !!row.session.archivedWorkspace;
      const key = archived ? 'archive:' + row.group : row.group;
      const temporary = !!query && !reset;
      const expand = temporary ? setFoldedHits : setCollapsed;
      expand((prev) => {
        const next = new Set(prev);
        next.delete(row.device.id);
        next.delete(row.group);
        if (temporary) next.delete(key);
        return next;
      });
      if (archived && !temporary) setArchives((prev) => new Set(prev).add(key));
      // 新建会话将移到分区开头，只展开路径，不能按当前的末尾位置展开整组。
      if (reason === 'created') return;
      const rank =
        rows
          .filter((x) => x.group === row.group && !!x.session.archivedWorkspace === archived)
          .indexOf(row) + 1;
      const show = temporary ? setHitLimits : setLimits;
      if (rank > (temporary ? PAGE_SIZE : PREVIEW))
        show((prev) => ({ ...prev, [key]: Math.max(rank, prev[key] ?? 0) }));
    },
  }));

  const renderRow = (row: DirectoryRow) => (
    <SessionRow key={row.session.id} row={row} {...rowProps} />
  );

  // 预览和追加条数按分区隔离，旧设备的记录不能挤掉当前会话。
  const renderRows = (rows: DirectoryRow[], key: string) => {
    const limit = counts[key] ?? preview;
    const more = rows.length - limit;
    return (
      <div>
        {rows.slice(0, limit).map(renderRow)}
        {rows.length > preview && (
          <button
            type="button"
            className="flex min-h-11 w-full cursor-pointer items-center gap-2 pl-8 text-code text-teal-d hover:bg-paper-raised focus-visible:-outline-offset-2"
            onClick={(event) => {
              const button = event.currentTarget;
              setCounts((prev) => ({
                ...prev,
                [key]: more > 0 ? limit + PAGE_SIZE : preview,
              }));
              // 键盘或辅助技术展开时，Tab 应从新增条目继续，不自动打开会话。
              if (more > 0 && event.detail === 0)
                requestAnimationFrame(() => {
                  if (document.activeElement !== button) return;
                  const items =
                    button.parentElement?.querySelectorAll<HTMLButtonElement>(
                      'button[data-session-id]',
                    );
                  items?.item(limit)?.focus();
                });
            }}
          >
            {more > 0
              ? more > PAGE_SIZE
                ? tr('remote.showMoreCount', { value: PAGE_SIZE, value2: more })
                : tr('remote.showAllRemaining', { value: more })
              : tr('remote.collapseMore')}
            <span className={more > 0 ? '' : 'rotate-180'}>
              <Chevron open />
            </span>
          </button>
        )}
      </div>
    );
  };

  const tree = () =>
    branches.map(({ device, label, groups, count, archiveCount, active, pending }) => {
      const open = !closed.has(device.id);
      return (
        <section key={device.id} aria-label={label} className="border-b border-line">
          <div className="flex items-center bg-teal/5 border-b border-line">
            <button
              type="button"
              className={cn(toggle, 'pl-3 gap-2.5')}
              aria-expanded={open}
              onClick={() => fold(device.id)}
            >
              <Chevron open={open} />
              <Icon name="terminal" size={18} className="text-teal-d shrink-0" />
              <span className="min-w-0 flex-1 py-2">
                <span className="flex items-center gap-1.5">
                  <bdi
                    className="truncate font-display font-semibold text-body text-ink"
                    title={label}
                  >
                    {device.name}
                  </bdi>
                  {label !== device.name && (
                    <span className="shrink-0 mono text-label">#{device.id.slice(0, 8)}</span>
                  )}
                  <StatusDot status={device.online ? 'online' : 'offline'} pulse={false} size={7} />
                  {!device.online && (
                    <span className="text-label shrink-0 text-mute-strong">
                      {tr('common.offline')}
                    </span>
                  )}
                  <span className="ml-auto shrink-0 mono text-code text-mute-strong">
                    {!count && archiveCount
                      ? tr('remote.archivedCount', { value: archiveCount })
                      : count}
                  </span>
                </span>
                {!open && device.online && <Activity active={active} pending={pending} />}
              </span>
            </button>
            <IconButton
              name="settings"
              aria-label={tr('remote.manageDeviceByName', { value: label })}
              title={tr('remote.manageThisDevice')}
              className={actions}
              onClick={() => manage(device.id)}
            />
          </div>
          {open && !groups.length && (
            <p className="px-4 py-3 text-label text-mute-strong">
              {device.online ? tr('remote.workspacesNotSynced') : tr('remote.offlineNoWorkspaces')}
            </p>
          )}
          {open &&
            groups.map((group) => {
              const { rows, archived, key, client, canCreate } = group;
              const expanded = !closed.has(key);
              const archiveKey = 'archive:' + key;
              const showArchive = query ? !closed.has(archiveKey) : archives.has(archiveKey);
              return (
                <section
                  key={key}
                  aria-label={client}
                  className="ml-3 border-l border-line [&+section]:border-t"
                >
                  <div className="flex items-center">
                    <button
                      type="button"
                      className={cn(toggle, 'pl-3')}
                      aria-expanded={expanded}
                      onClick={() => fold(key)}
                    >
                      <Chevron open={expanded} />
                      <ClientMark name={client} />
                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 py-1.5">
                        <span className="flex min-w-0 gap-2 items-baseline">
                          <bdi
                            title={client}
                            className="truncate font-semibold text-body-small text-ink"
                          >
                            {client}
                          </bdi>
                          <span className="shrink-0 mono text-label text-mute-strong">
                            {!rows.length && archived.length
                              ? tr('remote.archivedCount', { value: archived.length })
                              : rows.length}
                          </span>
                        </span>
                        {device.online && (
                          <Activity active={group.active} pending={group.pending} />
                        )}
                      </span>
                    </button>
                    {canCreate && (
                      <IconButton
                        name="plus"
                        size={17}
                        className={cn(actions, 'text-teal-d')}
                        aria-label={tr('remote.newOnClient', { value: label, value2: client })}
                        disabled={createDisabled}
                        title={tr('remote.newClientSession', { value: client })}
                        onClick={() => create(key)}
                      />
                    )}
                  </div>
                  {expanded && (
                    <>
                      {!rows.length && !archived.length && (
                        <p className="pl-8 pr-3 pb-3 text-label text-mute-strong">
                          {canCreate ? tr('remote.createHere') : tr('remote.noSessions')}
                        </p>
                      )}
                      {renderRows(rows, key)}
                      {archived.length > 0 && (
                        <>
                          <button
                            type="button"
                            className={cn(
                              toggle,
                              'w-full pl-8 pr-3 text-mute-strong hover:bg-paper-raised hover:text-ink',
                            )}
                            aria-expanded={showArchive}
                            onClick={() => fold(archiveKey, true)}
                          >
                            <Icon name="archive" size={14} />
                            <span className="text-code">{tr('remote.archive')}</span>
                            <span className="mono text-label">{archived.length}</span>
                            <Chevron open={showArchive} />
                          </button>
                          {showArchive && renderRows(archived, archiveKey)}
                        </>
                      )}
                    </>
                  )}
                </section>
              );
            })}
        </section>
      );
    });
  const content = (
    <>
      <div className="shrink-0 px-3 py-2 border-b border-line bg-paper">
        <Input
          type="search"
          icon="search"
          className="max-sm:focus:text-step-18"
          placeholder={tr('remote.searchSessions')}
          aria-label={tr('remote.findSession')}
          value={search}
          onChange={(e) => searchFor(e.target.value)}
        />
      </div>
      <div
        ref={list}
        onScroll={(event) => {
          scrollTop.current = event.currentTarget.scrollTop;
        }}
        role="region"
        aria-label={tr('remote.sessionList')}
        tabIndex={0}
        className="overflow-y-auto overscroll-contain flex-1 min-h-11"
      >
        {query && !matches.length ? (
          <EmptyState
            title={tr('remote.noMatchingSessions')}
            description={tr('remote.searchSuggestion')}
            action={
              <Button size="sm" onClick={() => searchFor('')}>
                {tr('common.clearFilters')}
              </Button>
            }
          />
        ) : (
          tree()
        )}
      </div>
    </>
  );
  return closeDrawer ? (
    <Drawer
      open
      title={tr('remote.switchSession')}
      placement="left-navigation"
      onClose={closeDrawer}
    >
      <div className="flex min-h-0 flex-1 flex-col [touch-action:pan-y_pinch-zoom]" {...swipe}>
        {content}
      </div>
    </Drawer>
  ) : (
    content
  );
}
