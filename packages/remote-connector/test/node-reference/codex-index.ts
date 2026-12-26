/**
 * =============================================================================
 * AGENT-CODE-HOOK | Remote Harness · Codex 离线目录
 * [功能概念] 当前用户、已授权档案下的持久主会话。
 * [代码职责] 只读原生 SQLite 元数据。原生档案路径和索引水位留在本机。
 * [权威文档] Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §12.18、§12.29
 * [关键不变量] 禁止遍历项目目录、跨档案路径与目录联接。标题沿用原生字段。
 * [修改检查]
 *   □ 先核对原生 schema、来源、目录身份和授权。
 *   □ 联查 codex-offline、codex-rollout 与原生 resume。
 *   □ 修改归属和契约时同步专题。
 *   □ 用隔离档案验证损坏索引、归档和替换目录。
 * =============================================================================
 */
import { lstatSync, type BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { readOnlyIndex } from './local-index';
import { bounded } from './codex-session';
import { nativeTime } from './session-directory';
import { directory } from './pairing';
import type { DatabaseSync } from './journal';

type Database = InstanceType<typeof DatabaseSync>;
// @types/node 20 尚无内置 SQLite。必须显式 readOnly，不允许在空档案建库。
const SQLite = require('node:sqlite').DatabaseSync as new (
  path: string,
  options: { readOnly: true },
) => Database;

export interface CodexEntry {
  id: string;
  cwd: string;
  title: string;
  createdAt?: string;
  updatedAt: string;
  rollout: string;
}

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sources = new Set(['cli', 'vscode', 'appServer', 'app_server']);

function owned(stat: BigIntStats) {
  return !process.getuid || stat.uid === BigInt(process.getuid());
}

export function fileIdentity(stat: BigIntStats) {
  if (!stat.isFile() || !stat.ino || !owned(stat) || stat.nlink !== 1n)
    throw new Error('Invalid Codex file');
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

function rolloutPath(home: string, id: string, path: unknown) {
  if (typeof path !== 'string' || !isAbsolute(path)) return;
  const file = process.platform === 'win32' ? path.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '') : path;
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(file)) return;
  const parts = relative(join(home, 'sessions'), file).split(sep);
  if (
    parts.length !== 4 ||
    !/^\d{4}$/.test(parts[0]) ||
    !/^\d{2}$/.test(parts[1]) ||
    !/^\d{2}$/.test(parts[2]) ||
    !/^rollout-[0-9T:-]+-[a-f0-9-]+\.jsonl(?:\.zst)?$/i.test(parts[3]) ||
    !parts[3].replace(/\.zst$/, '').endsWith('-' + id + '.jsonl')
  )
    return;
  return join(home, 'sessions', ...parts);
}

/** 在打开前后核对真实父目录、文件描述符和版本。目录扫描不打开正文。 */
export function rolloutStamp(path: string) {
  const parent = directory(dirname(path));
  if (join(parent.cwd, basename(path)) !== path) throw new Error('Codex path changed');
  return fileIdentity(lstatSync(path, { bigint: true }));
}

function read(home: string, file: string, id?: string): CodexEntry[] {
  const db = new SQLite(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=50');
    if (db.prepare("SELECT type FROM sqlite_schema WHERE name='threads'").get()?.type !== 'table')
      return [];
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(threads)')
        .all()
        .map((row) => row.name),
    );
    const guards = [
      'agent_nickname',
      'agent_role',
      'agent_path',
      'attached_thread_parent_id',
      'parent_thread_id',
      'archived_at',
    ]
      .filter((key) => columns.has(key))
      .map((key) => key + ' IS NULL');
    if (columns.has('ephemeral')) guards.push('ephemeral=0');
    if (columns.has('thread_source'))
      guards.push(
        "(thread_source IS NULL OR thread_source IN ('user','cli','vscode','appServer','app_server'))",
      );
    // 原生标题可能沿用首句。按原生名称显示，不读取正文或预览来生成或过滤标题。
    const title = columns.has('title') ? 'title' : 'NULL';
    const name = columns.has('name') ? "NULLIF(name,'')" : 'NULL';
    const time = columns.has('updated_at_ms')
      ? 'COALESCE(updated_at_ms,updated_at*1000)'
      : 'updated_at*1000';
    const created = columns.has('created_at') ? 'created_at*1000' : 'NULL';
    const birth = columns.has('created_at_ms')
      ? 'COALESCE(created_at_ms,' + created + ')'
      : created;
    const sql =
      'SELECT id,cwd,source,rollout_path,substr(COALESCE(' +
      name +
      ',' +
      title +
      '),1,512) AS label,' +
      time +
      ' AS ms,' +
      birth +
      ' AS birth FROM threads WHERE archived=0' +
      guards.map((guard) => ' AND ' + guard).join('') +
      (id ? ' AND id=?' : '') +
      ' ORDER BY ms DESC';
    const rows = db.prepare(sql).all(...(id ? [id] : []));
    const entries: CodexEntry[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const { id, cwd, ms, label, source } = row;
      if (
        typeof id !== 'string' ||
        !idPattern.test(id) ||
        seen.has(id) ||
        typeof cwd !== 'string' ||
        typeof source !== 'string' ||
        !sources.has(source) ||
        typeof ms !== 'number' ||
        !(ms > 0 && ms < 253402300800000)
      )
        continue;
      const rollout = rolloutPath(home, id, row.rollout_path);
      if (!rollout) continue;
      seen.add(id);
      const title = typeof label === 'string' && label.trim() ? bounded(label, 512).text : 'Codex';
      entries.push({
        id,
        cwd,
        title,
        rollout,
        createdAt: nativeTime(row.birth),
        updatedAt: new Date(ms).toISOString(),
      });
    }
    return entries;
  } finally {
    db.close();
  }
}

/** 只支持经验证的 state_5 格式。切换格式不能退回扫描整个 HOME 或猜测来源。 */
export class CodexIndex {
  private version?: string;
  private entries: CodexEntry[] = [];
  private origin?: ReturnType<typeof directory>;

  profile() {
    const current = directory(process.env.CODEX_HOME || join(homedir(), '.codex'));
    const info = lstatSync(current.cwd, { bigint: true });
    this.origin ??= current;
    if (
      !owned(info) ||
      current.cwd !== this.origin.cwd ||
      current.identity !== this.origin.identity ||
      current.birth !== this.origin.birth
    )
      throw new Error('Codex profile changed');
    return current.cwd;
  }

  scan() {
    const home = this.profile();
    const db = join(home, 'state_5.sqlite');
    const { url, stamp } = readOnlyIndex(db);
    if (stamp !== this.version) {
      const entries = read(home, url);
      if (readOnlyIndex(db).stamp !== stamp) throw Error('Codex index changed');
      this.entries = entries;
      this.version = stamp;
    }
    return this.entries;
  }

  /** 每次读取及启动前绕过缓存，重验是否仍可见和属于同一目录。 */
  matches(entry: CodexEntry) {
    const home = this.profile();
    const db = join(home, 'state_5.sqlite');
    const { url, stamp } = readOnlyIndex(db);
    const rows = read(home, url, entry.id);
    return (
      readOnlyIndex(db).stamp === stamp &&
      rows.length === 1 &&
      rows[0].cwd === entry.cwd &&
      rows[0].rollout === entry.rollout
    );
  }

  clear() {
    this.entries = [];
    this.version = undefined;
  }
}
