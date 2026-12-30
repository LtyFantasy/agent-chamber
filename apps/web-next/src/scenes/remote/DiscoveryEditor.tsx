/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.18、§12.45
 * 编辑人类账号的设备发现范围。目录只提供可排除的项目，不授予会话操作或 Agent 权限。
 * 与 remote-api、use-remote 和 tests/remote.test.tsx 同步维护。
 */
import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useState } from 'react';
import {
  discoveryHarnesses,
  type DiscoveryHarness,
  type DiscoveryPolicy,
  type RemoteEndpoint,
} from '@agent-chamber/remote-protocol';
import { Button, Input, Select, Tabs, Toggle } from '../../ui';
import { DeviceSettings, SettingsSummary, settingToggle } from './DeviceSettings';

export const clientNames: Record<DiscoveryHarness, string> = {
  codex: 'Codex',
  'kimi-desktop': 'Kimi Code Desktop',
  'kimi-web': 'Kimi Code Web',
  'deepseek-harness': 'DeepSeek Harness',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
};

/** Fixed grants can carry a legacy display name instead of a discovery protocol ID. */
export function clientId(harness: string) {
  const raw = harness.toLowerCase();
  return discoveryHarnesses.find((id) => clientNames[id].toLowerCase() === raw) ?? raw;
}

export function clientName(harness: string) {
  const id = clientId(harness);
  return Object.hasOwn(clientNames, id) ? clientNames[id as DiscoveryHarness] : harness;
}

type Discovery = NonNullable<RemoteEndpoint['discovery']>;

function change<T extends string>(items: T[], id: T, allowed: boolean) {
  return allowed ? items.filter((item) => item !== id) : [...items, id];
}

// 首屏在手机上保留搜索、五行和保存操作。长列表复用弹框的滚动区。
const PROJECT_PAGE_SIZE = 5;

// 与已保存范围按集合比较，搜索和分页不参与计数。
function difference(values: string[], other: string[]) {
  const existing = new Set(other);
  return values.filter((id) => !existing.has(id)).length;
}

// 目录按客户端上报。同一路径只给一个开关，同名目录用设备分配的项目标识区分。
function knownProjects(discovery: Discovery) {
  const projects = new Map<string, string>();
  for (const { projectId, label } of discovery.catalog) {
    if (projectId) projects.set(projectId.toLowerCase(), label);
  }
  for (const id of discovery.excludedProjects)
    if (!projects.has(id)) projects.set(id, uiText('remote.unreportedProjects'));
  return projects;
}

export function DiscoveryEditor({
  deviceName,
  discovery,
  close,
  busy,
  usable,
  error,
  save,
  back,
}: {
  deviceName: string;
  discovery: Discovery;
  close: () => void;
  busy: boolean;
  usable: boolean;
  error: string;
  save: (policy: DiscoveryPolicy) => void;
  back: () => void;
}) {
  const tr = useUiText();
  // 编辑期间保留原 revision。若另一端已改动，禁止用新版本号提交旧选择。
  const [revision] = useState(discovery.revision);
  const [mode, setMode] = useState(discovery.mode);
  const [clients, setClients] = useState(discovery.excludedHarnesses);
  const [excluded, setExcluded] = useState(discovery.excludedProjects);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState('projects');
  const [onlyExcluded, setOnlyExcluded] = useState(false);
  const [limit, setLimit] = useState(PROJECT_PAGE_SIZE);
  const projects = knownProjects(discovery);
  const counts = new Map<string, number>();
  for (const label of projects.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  const excludedSet = new Set(excluded);
  const filter = query.trim().toLowerCase();
  const visible = [...projects].filter(
    ([id, label]) =>
      (!onlyExcluded || excludedSet.has(id)) &&
      (!filter || label.toLowerCase().includes(filter) || id.includes(filter)),
  );
  const all = mode === 'all';
  const stale = revision !== discovery.revision;
  const disabled = busy || stale || !usable || !!error;
  const added =
    difference(clients, discovery.excludedHarnesses) +
    difference(excluded, discovery.excludedProjects);
  const changes =
    Number(mode !== discovery.mode) +
    (all
      ? added +
        difference(discovery.excludedHarnesses, clients) +
        difference(discovery.excludedProjects, excluded)
      : 0);
  const reset = () => {
    setMode(discovery.mode);
    setClients(discovery.excludedHarnesses);
    setExcluded(discovery.excludedProjects);
    setOnlyExcluded(false);
  };
  const conflict = error || (!busy && stale ? tr('remote.deviceSettingsConflict') : '');
  const narrowsScope = all ? added > 0 : discovery.mode === 'all';
  const activeClients = discoveryHarnesses.length - clients.length;
  const activeProjects = [...projects.keys()].filter((id) => !excludedSet.has(id)).length;
  const clientList = (
    <>
      <div className="divide-y divide-line">
        {discoveryHarnesses.map((id) => (
          <Toggle
            key={id}
            className={settingToggle}
            label={clientNames[id]}
            disabled={disabled}
            checked={!clients.includes(id)}
            onChange={(allowed) => setClients(change(clients, id, allowed))}
          />
        ))}
      </div>
      <p className="mt-2 text-label text-mute-strong">{tr('remote.claudeHookToggle')}</p>
    </>
  );
  const projectList = !projects.size ? (
    <p>{tr('remote.excludeWhenReported')}</p>
  ) : (
    <>
      <div className="flex items-center gap-2 mb-1">
        <Input
          wrapperClassName="min-w-0 flex-1 sm:min-h-9"
          type="search"
          icon="search"
          aria-label={tr('remote.findProject')}
          placeholder={tr('remote.projectNameOrId')}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(PROJECT_PAGE_SIZE);
          }}
        />
        <Button
          size="sm"
          aria-pressed={onlyExcluded}
          variant={onlyExcluded ? 'primary' : 'line'}
          onClick={() => {
            setOnlyExcluded(!onlyExcluded);
            setLimit(PROJECT_PAGE_SIZE);
          }}
        >
          {tr('remote.onlyExcluded')}
        </Button>
      </div>
      {/* 搜索时保留首屏五行的高度，避免弹框随每个按键上下跳动。 */}
      <div
        className="divide-y divide-line data-[paged=true]:min-h-55"
        data-paged={projects.size >= PROJECT_PAGE_SIZE}
      >
        {!visible.length && (
          <p className="py-4">
            {onlyExcluded && !filter ? tr('remote.noneExcluded') : tr('remote.noMatchingProjects')}
          </p>
        )}
        {visible.slice(0, limit).map(([id, label]) => (
          <div key={id} className="flex items-center gap-3">
            <div className="flex-1 min-w-0 py-1.5">
              <bdi className="text-ink">{label}</bdi>
              {((counts.get(label) ?? 0) > 1 || label === tr('remote.unreportedProjects')) && (
                <span className="block mono text-code text-mute-strong" title={id}>
                  #{id.slice(0, 8)}
                </span>
              )}
            </div>
            <Toggle
              className={settingToggle + ' max-w-11'}
              aria-label={label + ' #' + id.slice(0, 8)}
              disabled={disabled}
              checked={!excludedSet.has(id)}
              onChange={(allowed) => setExcluded(change(excluded, id, allowed))}
            />
          </div>
        ))}
      </div>
      {visible.length > limit && (
        <button
          type="button"
          className="min-h-11 cursor-pointer text-teal-d hover:underline"
          onClick={() => setLimit(limit + PROJECT_PAGE_SIZE)}
        >
          {tr('remote.moreProjects')} · {visible.length - limit}
        </button>
      )}
      <p className="mt-2 text-label text-mute-strong">{tr('remote.projectExclusionHint')}</p>
    </>
  );

  return (
    <DeviceSettings
      title={tr('remote.discoveryScope')}
      deviceName={deviceName}
      back={back}
      close={close}
      busy={busy}
      editor={{
        dirty: !!changes && !conflict,
        disabled,
        notice: conflict
          ? tr('remote.scopeConflictHint')
          : changes
            ? tr('remote.scopeChanges', { value: changes })
            : undefined,
        warning: conflict || (narrowsScope ? tr('remote.excludeSessionWarning') : undefined),
        reset,
        saveLabel: tr('remote.saveScope'),
        save: () =>
          save({
            mode,
            revision,
            excludedHarnesses: all ? clients : [],
            excludedProjects: all ? excluded : [],
          }),
      }}
    >
      <SettingsSummary title={all ? tr('remote.autoDiscovery') : tr('remote.originalFoldersOnly')}>
        {all ? tr('remote.allProjectsHint') : tr('remote.fixedDiscoveryHint')}
        {all && !clients.includes('antigravity') && (
          <span className="block">{tr('remote.antigravityScope')}</span>
        )}
      </SettingsSummary>
      {discovery.hasSelection && (
        <label className="flex min-h-11 items-center justify-between gap-3 text-ink">
          {tr('remote.discoveryMode')}
          <Select
            className="min-w-0 w-3/5 truncate sm:min-h-9"
            disabled={disabled}
            value={mode}
            onChange={(e) => setMode(e.target.value === 'selected' ? 'selected' : 'all')}
          >
            <option value="selected">{tr('remote.originalClientsAndFolders')}</option>
            <option value="all">{tr('remote.discoverAllProjects')}</option>
          </Select>
        </label>
      )}
      {all && (
        <>
          <Tabs
            label={tr('remote.discoveryScope')}
            value={tab}
            onChange={setTab}
            className="[&_[role=tab]]:px-2 [&_[role=tab]]:tracking-normal [&_[role=tab]]:text-body-small [&_[role=tablist]]:gap-3"
            items={[
              {
                id: 'clients',
                label:
                  tr('remote.clients') + '  ' + activeClients + ' / ' + discoveryHarnesses.length,
                content: clientList,
              },
              {
                id: 'projects',
                label: tr('remote.projectsTab') + '  ' + activeProjects + ' / ' + projects.size,
                content: projectList,
              },
            ]}
          />
          {!activeClients && (
            <p className="mt-2 border-l-2 border-amber pl-2 text-label">
              {tr('remote.allClientsOff')}
            </p>
          )}
          {(!!excluded.length || !!clients.length) && (
            <Button
              className="mt-2"
              size="sm"
              disabled={disabled}
              onClick={() => {
                setClients([]);
                setExcluded([]);
                setOnlyExcluded(false);
              }}
            >
              {tr('remote.restoreClientsProjects')}
            </Button>
          )}
        </>
      )}
    </DeviceSettings>
  );
}
