/**
 * AGENT-CODE-HOOK | Remote Harness §12.18
 * 只从原生目录解析项目，按设备日志保存本机身份。租约范围可变，原始配对快照不可变。
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  deviceFrameSchema,
  discoveryAllows,
  interactiveHarnesses as discoveryHarnesses,
  type DiscoveryPolicy,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import type { Journal } from './journal';
import { allows, directory, kimiProfile, type WorkspaceGrant } from './pairing';

export type Scope = Pick<RemoteWorkspace, 'installationId' | 'workspaceId'>;
// 旧版 Node 对照实现只注册五种可交互客户端。Antigravity 只由 Rust 适配。
type DiscoveryHarness = (typeof discoveryHarnesses)[number];
type Kimi = Extract<DiscoveryHarness, 'kimi-desktop' | 'kimi-web'>;
export type ResolveProject = (path: unknown) => WorkspaceGrant | undefined;

/** KAP 的显式来源只有两种。历史会话可省略字段，不能把其他值当成 Web。 */
export function isKimiClientKind(kind: unknown): kind is 'desktop' | 'cli/web' {
  return kind === 'desktop' || kind === 'cli/web';
}

export interface KimiDiscovery {
  harness: Kimi;
  home: string;
  resolve: ResolveProject;
  connected(available: boolean): void;
  /** 只有全部工作区及分页读取成功才算完成探测。 */
  scanned(): void;
  owns(grant: WorkspaceGrant, id: string, kind: unknown, created?: boolean): boolean;
}

function key(path: string) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/** 每次切换范围重新取可见集合。被排除的项目也保留原有身份，不能通过换客户端绕过。 */
export class ProjectCatalog {
  private readonly paths = new Map<string, WorkspaceGrant>();
  private readonly identities = new Map<string, WorkspaceGrant>();
  private readonly installations = new Map<string, string>();
  private readonly missing = new Set<string>();
  private readonly visible = new Map<string, WorkspaceGrant>();
  private readonly groups = new Map<DiscoveryHarness, WorkspaceGrant[]>();
  private readonly services = new Map<Kimi, boolean>();
  private readonly owners = new Map<string, string>();
  private desktopPass = 0;

  constructor(
    private readonly initial: WorkspaceGrant[],
    private readonly journal: Journal,
    readonly policy: DiscoveryPolicy | undefined,
    private readonly notify: (view: RemoteWorkspace) => void,
    readonly dsh = false,
    readonly claude = false,
  ) {
    for (const harness of discoveryHarnesses) {
      // An older lease knows nothing about DSH, even when it says "all".
      if (harness === 'deepseek-harness' && !dsh) continue;
      if (harness === 'claude-code' && !claude) continue;
      if (
        policy?.mode === 'all'
          ? !policy.excludedHarnesses.includes(harness)
          : initial.some((g) => g.view.harness === harness)
      )
        this.groups.set(harness, []);
    }

    if (policy?.mode !== 'all') {
      if (!initial.length) throw new Error('Discovery approval required');
      for (const grant of initial) this.register(grant);
      return;
    }
    const existing = journal.discovered();
    for (const grant of existing) this.register(grant);
    // 切换时给旧授权补 projectId，沿用原安装、工作区及创建权限。绝不改原始 hello。
    for (const grant of initial) {
      if (existing.some((g) => g.view.workspaceId === grant.view.workspaceId)) continue;
      const projectId = this.identities.get(grant.identity)?.view.projectId ?? randomUUID();
      const pinned = { ...grant, view: { ...grant.view, projectId } };
      journal.rememberGrant(pinned);
      this.register(pinned);
    }
  }

  private register(grant: WorkspaceGrant) {
    const { view } = grant;
    this.paths.set(key(grant.cwd), grant);
    this.identities.set(grant.identity, grant);
    this.installations.set(view.harness, view.installationId);
    const group = this.groups.get(view.harness as DiscoveryHarness);
    if (!group || (this.policy && !discoveryAllows(this.policy, view))) return;
    this.visible.set(view.workspaceId, grant);
    group.push(grant);
  }

  slots() {
    return this.groups.entries();
  }

  current() {
    this.missing.clear();
    const visible: RemoteWorkspace[] = [];
    for (const g of this.visible.values()) {
      if (allows(g, g.cwd)) visible.push(g.view);
      else this.missing.add(g.view.workspaceId);
    }
    return visible;
  }

  permitted(scope: Scope) {
    const grant = this.visible.get(scope.workspaceId);
    return (
      !!grant && grant.view.installationId === scope.installationId && allows(grant, grant.cwd)
    );
  }

  /** 不遍历文件系统。原路径重建、同一文件切换路径或被替换成联接均不继承旧权限。 */
  resolve(harness: DiscoveryHarness, path: unknown) {
    const group = this.groups.get(harness);
    if (!group || typeof path !== 'string' || this.policy?.mode !== 'all') return;
    let root: ReturnType<typeof directory>;
    try {
      root = directory(path);
    } catch {
      return;
    }
    const prior = this.paths.get(key(root.cwd)) ?? this.identities.get(root.identity);
    if (
      prior &&
      (prior.cwd !== root.cwd ||
        prior.identity !== root.identity ||
        (prior.birth && prior.birth !== root.birth))
    )
      return;
    const projectId = prior?.view.projectId ?? randomUUID();
    if (this.policy.excludedProjects.includes(projectId)) return;
    const match = group.find((g) => g.view.projectId === projectId);
    if (match) {
      // A temporarily offline volume may return after ready. Announce it before any facts.
      if (this.missing.delete(match.view.workspaceId)) this.notify(match.view);
      return match;
    }
    const view = {
      installationId: this.installations.get(harness) ?? randomUUID(),
      workspaceId: randomUUID(),
      projectId,
      harness,
      create: true,
      label: basename(root.cwd),
    };
    if (!deviceFrameSchema.safeParse({ type: 'catalog', workspaces: [view] }).success) return;
    const grant = { ...root, view };
    this.journal.rememberGrant(grant);
    this.register(grant);
    this.notify(view);
    return grant;
  }

  kimi(harness: Kimi, home?: string): KimiDiscovery {
    // 只保留上一轮和当前轮 Web 暂缓认领的 ID，不能因另一端在线就永久漏掉 Web 独有的会话。
    let pending = new Map<string, number>();
    let deferred = new Map<string, number>();
    return {
      harness,
      home:
        home ??
        this.initial.find((g) => g.kimiHome)?.kimiHome ??
        this.journal.kimiProfile(kimiProfile),
      resolve: (path) => this.resolve(harness, path),
      connected: (available) => {
        this.services.set(harness, available);
        if (!available) {
          pending.clear();
          deferred.clear();
        }
      },
      scanned: () => {
        if (harness === 'kimi-desktop') this.desktopPass++;
        else {
          pending = deferred;
          deferred = new Map();
        }
      },
      owns: (grant, id, kind, created) => {
        if (kind !== undefined && !isKimiClientKind(kind)) return false;
        const { installationId } = grant.view;
        const owner = this.owners.get(id) ?? this.journal.kimiOwner(id);
        if (typeof owner === 'string') {
          this.owners.set(id, owner);
          return owner === installationId;
        }
        if (!created) {
          // 原固定授权曾通过同一服务看到两种来源，升级后仍保留已有工作区的归属。
          const old = this.initial.find(
            (g) =>
              g.identity === grant.identity &&
              (g.view.harness === 'kimi-desktop' || g.view.harness === 'kimi-web'),
          );
          if (old) {
            if (old.view.installationId !== installationId) return false;
          } else if (kind === undefined) {
            // 优先让 Desktop 认领。仅启用 Web 或 Desktop 已确认离线时不必等待。
            if (
              harness === 'kimi-web' &&
              this.groups.has('kimi-desktop') &&
              this.services.get('kimi-desktop') !== false
            ) {
              const firstSeen = pending.get(id) ?? this.desktopPass;
              if (firstSeen === this.desktopPass) {
                deferred.set(id, firstSeen);
                return false;
              }
            }
          } else {
            const preferred = kind === 'desktop' ? 'kimi-desktop' : 'kimi-web';
            if (preferred !== harness && this.services.get(preferred) !== false) return false;
          }
        }
        if (this.journal.kimiOwner(id, installationId) !== installationId) return false;
        this.owners.set(id, installationId);
        return true;
      },
    };
  }
}
