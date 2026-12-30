/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.19、RH-25、RH-64
 * 只索引当前授权目录。发现设置里的 catalog 含有已排除项，不能用来补全列表或创建目标。
 */
import {
  supportsCreation,
  type RemoteEndpoint,
  type RemoteSession,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { clientId, clientName } from './DiscoveryEditor';

export const workspaceKey = (
  device: RemoteEndpoint,
  w: Pick<RemoteWorkspace, 'installationId' | 'workspaceId'>,
) => JSON.stringify([device.id, w.installationId, w.workspaceId]);

/** Antigravity 的持久授权不含新建，必须有当前连接核实的普通项目。 */
export function canCreateWorkspace(w: RemoteWorkspace) {
  return w.harness === 'antigravity'
    ? supportsCreation(w, 'native', w.antigravityProject)
    : w.create;
}

export function groupKey(device: RemoteEndpoint, w: RemoteWorkspace) {
  return JSON.stringify([device.id, clientId(w.harness)]);
}

export type DirectoryRow = {
  session: RemoteSession;
  device: RemoteEndpoint;
  label: string;
  project: string;
  group: string;
  client: string;
};
type ClientGroup = {
  key: string;
  client: string;
  canCreate: boolean;
  rows: DirectoryRow[];
  /** 仅设备替换前的只读快照，不包括可按需打开的设备历史。 */
  archived: DirectoryRow[];
};
type DeviceGroup = {
  device: RemoteEndpoint;
  label: string;
  clients: Map<string, ClientGroup>;
};

/** 按设备 ID 和安装、工作区的联合标识关联。两份目录可能在授权变更时短暂不同步。 */
export function indexDirectory(devices: RemoteEndpoint[], sessions: RemoteSession[]) {
  const groups = new Map<string, DeviceGroup>();
  const names = new Set<string>();
  const duplicates = new Set<string>();
  const projects = new Map<string, { w: RemoteWorkspace; group: ClientGroup }>();
  for (const { name } of devices) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  for (const device of devices) {
    const clients = new Map<string, ClientGroup>();
    const label = duplicates.has(device.name)
      ? device.name + ' #' + device.id.slice(0, 8)
      : device.name;
    groups.set(device.id, { device, label, clients });
    for (const w of device.workspaces) {
      const key = groupKey(device, w);
      const client = clientName(w.harness);
      const group = clients.get(key) ?? { key, client, canCreate: false, rows: [], archived: [] };
      group.canCreate ||= device.online && canCreateWorkspace(w);
      clients.set(key, group);
      projects.set(workspaceKey(device, w), { w, group });
    }
  }
  // useDirectory 维护本页的浏览顺序，正常会话和历史归档分别按此顺序展示。
  const rows: DirectoryRow[] = [];
  for (const session of sessions) {
    const node = groups.get(session.endpointId);
    if (!node) continue;
    const { device, label, clients } = node;
    // 替换前的投影只提供展示信息，即使安装与工作区标识复用，也不可继承新目录的名称或能力。
    const archived = session.archivedWorkspace;
    const match = archived ? undefined : projects.get(workspaceKey(device, session));
    // 历史快照可能已无工作区。沿用只读入口，不推断其属于其他同名客户端。
    const key = archived
      ? groupKey(device, archived)
      : (match?.group.key ?? JSON.stringify([device.id, null, session.installationId]));
    let group = clients.get(key);
    if (!group) {
      group = {
        key,
        client: archived ? clientName(archived.harness) : session.installationId,
        canCreate: false,
        rows: [],
        archived: [],
      };
      clients.set(key, group);
    }
    const row = {
      session,
      device,
      label,
      project: archived?.label ?? match?.w.label ?? session.workspaceId,
      group: key,
      client: group.client,
    };
    (archived ? group.archived : group.rows).push(row);
    rows.push(row);
  }
  return { groups: [...groups.values()], rows };
}

/** 查找跨设备、客户端、项目和标题，包括未展开的归档和预览之外的会话。 */
export function filterDirectory(index: ReturnType<typeof indexDirectory>, query: string) {
  const terms = query ? query.split(/\s+/) : [];
  const matches = index.rows.filter((row) => {
    if (!terms.length) return true;
    const text = [row.label, row.client, clientId(row.client), row.project, row.session.title]
      .join(' ')
      .toLowerCase();
    return terms.every((part) => text.includes(part));
  });
  const hits = new Set(matches);
  return { matches, hits };
}

// 先按完整匹配集统计，再裁剪预览，避免漏掉折叠区或下一批中等待用户处理的会话。
function summarize(rows: DirectoryRow[]) {
  let active = 0,
    pending = 0;
  for (const {
    session: { phase },
  } of rows) {
    if (phase === 'active') active++;
    if (phase === 'approval' || phase === 'input') pending++;
  }
  return { active, pending };
}

export function directoryTree(nodes: DeviceGroup[], hits?: Set<DirectoryRow>) {
  return nodes.flatMap(({ device, label, clients }) => {
    const groups = [...clients.values()].flatMap((group) => {
      const rows = hits ? group.rows.filter((row) => hits.has(row)) : group.rows;
      const archived = hits ? group.archived.filter((row) => hits.has(row)) : group.archived;
      return hits && !rows.length && !archived.length
        ? []
        : [{ ...group, rows, archived, ...summarize(rows) }];
    });
    if (hits && !groups.length) return [];
    const totals = groups.reduce(
      (sum, g) => ({
        count: sum.count + g.rows.length,
        archiveCount: sum.archiveCount + g.archived.length,
        active: sum.active + g.active,
        pending: sum.pending + g.pending,
      }),
      { count: 0, archiveCount: 0, active: 0, pending: 0 },
    );
    return [{ device, label, groups, ...totals }];
  });
}
