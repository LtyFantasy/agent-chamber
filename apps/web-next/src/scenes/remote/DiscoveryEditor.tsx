/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.18
 * 编辑人类账号的设备发现范围。目录只提供可排除的项目，不授予会话操作或 Agent 权限。
 * 与 remote-api、use-remote 和 tests/remote.test.tsx 同步维护。
 */
import { useState } from 'react';
import {
  discoveryHarnesses,
  type DiscoveryHarness,
  type DiscoveryPolicy,
  type RemoteEndpoint,
} from '@agent-chamber/remote-protocol';
import { Button, Field, Input, Select, Toggle } from '../../ui';

export const clientNames: Record<DiscoveryHarness, string> = {
  codex: 'Codex',
  'kimi-desktop': 'Kimi Code Desktop',
  'kimi-web': 'Kimi Code Web',
  'deepseek-harness': 'DeepSeek Harness',
  'claude-code': 'Claude Code',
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

function same(a: string[], b: string[]) {
  const items = new Set(b);
  return a.length === b.length && a.every((id) => items.has(id));
}

// 目录按客户端上报。同一路径只给一个开关，同名目录用设备分配的项目标识区分。
function knownProjects(discovery: Discovery) {
  const projects = new Map<string, string>();
  for (const { projectId, label } of discovery.catalog) {
    if (projectId) projects.set(projectId.toLowerCase(), label);
  }
  for (const id of discovery.excludedProjects)
    if (!projects.has(id)) projects.set(id, '暂未上报的项目');
  return projects;
}

export function DiscoveryEditor({
  discovery,
  busy,
  usable,
  error,
  save,
  back,
}: {
  discovery: Discovery;
  busy: boolean;
  usable: boolean;
  error: string;
  save: (policy: DiscoveryPolicy) => void;
  back: () => void;
}) {
  // 编辑期间保留原 revision。若另一端已改动，禁止用新版本号提交旧选择。
  const [revision] = useState(discovery.revision);
  const [mode, setMode] = useState(discovery.mode);
  const [clients, setClients] = useState(discovery.excludedHarnesses);
  const [excluded, setExcluded] = useState(discovery.excludedProjects);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  const projects = knownProjects(discovery);
  const filter = query.trim().toLowerCase();
  const visible = [...projects].filter(
    ([id, label]) => !filter || label.toLowerCase().includes(filter) || id.includes(filter),
  );
  const excludedSet = new Set(excluded);
  const all = mode === 'all';
  const stale = revision !== discovery.revision;
  const changed =
    mode !== discovery.mode ||
    (all &&
      (!same(clients, discovery.excludedHarnesses) || !same(excluded, discovery.excludedProjects)));
  const disabled = busy || stale || !usable;
  return (
    <>
      {discovery.hasSelection && (
        <Field label="发现方式">
          <Select
            disabled={disabled}
            value={mode}
            onChange={(e) => setMode(e.target.value === 'selected' ? 'selected' : 'all')}
          >
            <option value="selected">仅最初授权的客户端和目录</option>
            <option value="all">自动发现所有项目</option>
          </Select>
        </Field>
      )}
      {!all ? (
        <p>只同步配对时指定的工作区。切换到自动发现后可按客户端和项目设置例外。</p>
      ) : (
        <>
          <p className={discovery.mode === 'selected' ? 'border-l-2 border-amber pl-3' : undefined}>
            自动发现已开启客户端的所有项目，包括以后新建的项目。
          </p>
          <section className="space-y-2">
            <h3 className="text-ink font-medium">客户端</h3>
            {discoveryHarnesses.map((id) => (
              <Toggle
                key={id}
                className="flex w-full justify-between [&>button]:shrink-0"
                label={clientNames[id]}
                disabled={disabled}
                checked={!clients.includes(id)}
                onChange={(allowed) => setClients(change(clients, id, allowed))}
              />
            ))}
            {!clients.includes('claude-code') && (
              <p className="text-mute-strong">
                连接器会为当前用户配置 Claude Code hooks。关闭后停止接入并移除连接器添加的配置。
              </p>
            )}
            {clients.length === discoveryHarnesses.length && (
              <p className="border-l-2 border-amber pl-3">
                全部客户端已关闭，此设备的会话将不可见。
              </p>
            )}
          </section>
          <section className="border-t border-line pt-3 space-y-2">
            <h3 className="text-ink font-medium">项目 · 已排除 {excluded.length} 个</h3>
            {!projects.size ? (
              <p>设备上报项目后，可在这里逐个排除。</p>
            ) : (
              <>
                <p>关闭项目后，所有客户端都会排除这个目录。</p>
                {projects.size > 8 && (
                  <Input
                    type="search"
                    icon="search"
                    aria-label="查找项目"
                    placeholder="项目名或标识"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setLimit(30);
                    }}
                  />
                )}
                <div className="max-h-60 overflow-y-auto overscroll-contain pr-1">
                  {!visible.length && <p>没有匹配的项目。</p>}
                  {visible.slice(0, limit).map(([id, label]) => (
                    <div key={id} className="flex items-center gap-3 py-1.5">
                      <div className="flex-1 min-w-0">
                        <bdi className="text-ink">{label}</bdi>
                        <span className="block mono text-code text-mute-strong" title={id}>
                          #{id.slice(0, 8)}
                        </span>
                      </div>
                      <Toggle
                        aria-label={label + ' #' + id.slice(0, 8)}
                        disabled={disabled}
                        checked={!excludedSet.has(id)}
                        onChange={(allowed) => setExcluded(change(excluded, id, allowed))}
                      />
                    </div>
                  ))}
                  {visible.length > limit && (
                    <Button size="sm" onClick={() => setLimit(limit + 30)}>
                      显示更多项目
                    </Button>
                  )}
                </div>
              </>
            )}
          </section>
          {(!!excluded.length || !!clients.length) && (
            <Button
              size="sm"
              disabled={disabled}
              onClick={() => {
                setClients([]);
                setExcluded([]);
              }}
            >
              恢复全部客户端和项目
            </Button>
          )}
        </>
      )}
      <p className="text-mute-strong">排除会话会清除它的草稿并解除 Agent 绑定。云端记录保留。</p>
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        !busy && stale && <p role="alert">此设备的设置已在别处更改。请返回设备列表重新核对。</p>
      )}
      <div className="sticky -bottom-6 -mx-2 flex flex-wrap justify-end gap-2 border-t border-line bg-paper-raised px-2 py-3">
        <Button disabled={busy} onClick={back}>
          返回设备
        </Button>
        <Button
          variant="primary"
          loading={busy}
          disabled={disabled || !changed}
          onClick={() =>
            save({
              mode,
              revision,
              excludedHarnesses: all ? clients : [],
              excludedProjects: all ? excluded : [],
            })
          }
        >
          保存范围
        </Button>
      </div>
    </>
  );
}
