/**
 * AGENT-CODE-HOOK | Remote Harness §12.16、§12.18、§12.29
 * Kimi 2.10 的索引仅用于发现。读取主代理日志前复核本机目录、归属和原生状态。
 * 不遍历其他 profile，不读取 last_prompt、extra、附件或子代理。
 */
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readOnlyIndex } from './local-index';
import { nativeTime } from './session-directory';
import { isKimiClientKind } from './discovery';
import { record, type KapRecord } from './kimi-kap';
import { allows, directory, type WorkspaceGrant } from './pairing';

// @types/node 20 尚无 node:sqlite。这里只声明 22.13+ 的只读接口。
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (
    path: string,
    options: { readOnly: true },
  ) => {
    exec(sql: string): void;
    prepare(sql: string): { all(): KapRecord[] };
    close(): void;
  };
};

const sessionId = /^session_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const workspaceId = /^w[dm]_[a-z0-9_.-]{1,240}$/;

export interface KimiSummary extends KapRecord {
  id: string;
  workspace_id: string;
  cwd: string;
  updated_at: string;
  client_kind?: 'desktop' | 'cli/web';
}

/** 只接受本人的普通单链接文件。调用方先用 directory 核实整条目录链。 */
function identity(st: BigIntStats) {
  if (!st.isFile() || st.nlink !== 1n || (process.getuid && st.uid !== BigInt(process.getuid())))
    throw new Error('Invalid Kimi file');
  return { stamp: [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(':'), size: st.size };
}

function regular(path: string) {
  return identity(lstatSync(path, { bigint: true }));
}

/** Recheck the descriptor before reading. Replacing a file between stat and open must fail. */
export async function openKimiFile(path: string, stamp: string) {
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (identity(await file.stat({ bigint: true })).stamp !== stamp)
      throw new Error('Kimi file changed');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

function source(home: string) {
  const dir = directory(join(home, 'database')).cwd;
  return readOnlyIndex(join(dir, 'session-index-v5.sqlite'));
}

function summaries(url: string, harness: string) {
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    if (
      db.prepare("SELECT type FROM sqlite_schema WHERE name='session_summary'").all()[0]?.type !==
      'table'
    )
      throw Error('Unsupported Kimi index');
    const result = new Map<string, KimiSummary>();
    const access = harness === 'kimi-desktop' ? 1 : 2;
    const hasCreated = db
      .prepare('PRAGMA table_info(session_summary)')
      .all()
      .some((column) => column.name === 'created_at');
    // visibility_mask=0 表示旧记录没有指定可见范围。来源缺失交给已有归属规则。
    for (const row of db
      .prepare(
        'SELECT id, project_id, cwd, substr(title,1,512) AS title, updated_at, client_kind, visibility_mask ' +
          (hasCreated ? ', created_at ' : '') +
          'FROM session_summary WHERE archived=0 AND archived_at IS NULL AND parent_id IS NULL',
      )
      .all()) {
      const { id, project_id, cwd, title, updated_at, client_kind, visibility_mask } = row;
      if (
        typeof id !== 'string' ||
        !sessionId.test(id) ||
        typeof project_id !== 'string' ||
        !workspaceId.test(project_id) ||
        typeof cwd !== 'string' ||
        typeof updated_at !== 'number' ||
        !Number.isSafeInteger(updated_at) ||
        !Number.isFinite(new Date(updated_at).getTime()) ||
        (client_kind !== null && !isKimiClientKind(client_kind)) ||
        typeof visibility_mask !== 'number' ||
        !Number.isInteger(visibility_mask) ||
        visibility_mask < 0 ||
        visibility_mask > 15 ||
        (visibility_mask !== 0 && !(visibility_mask & access))
      )
        continue;
      result.set(id, {
        id,
        workspace_id: project_id,
        cwd,
        title,
        archived: false,
        created_at: nativeTime(row.created_at),
        updated_at: new Date(updated_at).toISOString(),
        ...(client_kind !== null && { client_kind }),
      });
    }
    return result;
  } finally {
    db.close();
  }
}

/** 目录轮询只校验文件身份和变更时间。原生索引变化时才重读元数据。 */
export class KimiIndex {
  private stamp?: string;
  private rows = new Map<string, KimiSummary>();
  private readonly profile;
  constructor(
    readonly home: string,
    readonly harness: string,
  ) {
    this.profile = directory(home);
  }
  list() {
    const profile = directory(this.home);
    if (profile.identity !== this.profile.identity || profile.birth !== this.profile.birth)
      throw new Error('Kimi profile moved');
    const { stamp, url } = source(this.home);
    if (stamp !== this.stamp) {
      const rows = summaries(url, this.harness);
      if (source(this.home).stamp !== stamp) throw new Error('Kimi index changed');
      // 另一个工作区写入不能让本次读取失效，也不能造成全量目录重发。
      for (const [id, row] of rows) {
        const previous = this.rows.get(id);
        if (previous && JSON.stringify(previous) === JSON.stringify(row)) rows.set(id, previous);
      }
      this.rows = rows;
      this.stamp = stamp;
    }
    return this.rows;
  }

  /** 元数据缺少对应状态文件时不创建授权目录，也不允许借索引中的链接跳转。 */
  present(row: KimiSummary) {
    try {
      const folder = directory(join(this.home, 'sessions', row.workspace_id, row.id)).cwd;
      return regular(join(folder, 'state.json')).size > 0n;
    } catch {
      return false;
    }
  }

  /** 点击打开/翻页/接续才访问 state.json。索引、目录与 main 声明必须指向同一会话。 */
  async verify(id: string, workspace: string, grant: WorkspaceGrant) {
    const row = this.list().get(id);
    if (!row || row.workspace_id !== workspace || !allows(grant, row.cwd))
      throw new Error('Kimi session moved');
    const folder = directory(join(this.home, 'sessions', workspace, id)).cwd;
    const path = join(folder, 'state.json');
    const before = regular(path);
    if (before.size > 2n * 1024n * 1024n) throw new Error('Invalid Kimi state');
    const file = await openKimiFile(path, before.stamp);
    let state: KapRecord;
    try {
      state = record(JSON.parse(await file.readFile('utf8')));
    } finally {
      await file.close();
    }
    const main = record(record(state.agents).main);
    const custom = record(state.custom ?? {});
    const dir = directory(join(folder, 'agents', 'main')).cwd;
    if (
      state.id !== id ||
      state.version !== 2 ||
      state.archived !== false ||
      (state.projectId !== undefined && state.projectId !== workspace) ||
      (state.environmentId !== undefined && state.environmentId !== 'local') ||
      state.archivedAt != null ||
      custom.parent_session_id != null ||
      custom.child_session_kind != null ||
      state.clientKind !== row.client_kind ||
      !allows(grant, state.cwd) ||
      main.type !== 'main' ||
      typeof main.homedir !== 'string' ||
      resolve(main.homedir) !== dir ||
      (state.visibility !== undefined &&
        (!Array.isArray(state.visibility) ||
          !state.visibility.includes(this.harness === 'kimi-desktop' ? 'desktop' : 'cli'))) ||
      regular(path).stamp !== before.stamp ||
      this.list().get(id) !== row
    )
      throw new Error('Invalid Kimi session');
    const wire = join(dir, 'wire.jsonl');
    const wireStamp = regular(wire).stamp;
    return { row, wire, wireStamp, stamp: before.stamp + '/' + wireStamp };
  }
}
