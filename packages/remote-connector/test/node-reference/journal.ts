/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · 设备可靠性
 * [代码职责]
 *   - 管理设备独占 SQLite 日志、已打开会话、命令凭据和有序补传。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §4、§6、§10.3、§12.4、§12.18、§12.21
 * [关键不变量]
 *   - 调用厂商前提交去重记录。结果未知不重试，仅清理已确认事件。
 *   - §3.6 的本机媒体收据只保留已完成传输，不能从消息路径推断收据。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import {
  deviceFrameSchema,
  attachmentSchema,
  controlsSchema,
  type RemoteControls,
  type RemoteAttachment,
  receiptSchema,
  MAX_FRAME_BYTES,
  type DeviceReceipt,
  type RemoteWorkspace,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import type { WorkspaceGrant } from './pairing';

type Scope = Pick<RemoteWorkspace, 'installationId' | 'workspaceId'>;

// 本仓仍用 @types/node 20。只声明 Node 22.13+ 内置 SQLite 实际调用的同步接口。
type Value = string | number | Buffer;
interface Statement {
  run(...args: Value[]): { changes: number };
  get(...args: Value[]): Record<string, unknown> | undefined;
  all(...args: Value[]): Record<string, unknown>[];
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}
export const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => Database;
};
const MAX_PENDING_BYTES = 256 * 1024 * 1024;

/** 旧设备可能已将截断的代理对或 NUL 封进未确认帧。只修复显示字段，
 * 不重编号、不丢帧，不让损坏的审批继续提供允许选项。正常帧不重复反序列化。 */
function replayText(text: string): string {
  if (!/\\u(?:0000|d[89a-f][0-9a-f]{2})/i.test(text)) return text;
  const frame = deviceFrameSchema.parse(JSON.parse(text));
  if (frame.type !== 'update') throw new Error('Expected queued update');
  const clean = (value: string) => value.replace(/[\u0000\ud800-\udfff]/gu, '\uFFFD');
  const { session, messages } = frame.update;
  session.title = clean(session.title);
  for (const m of messages) m.text = clean(m.text);
  session.approvals = session.approvals.filter((prompt) => {
    const detail = clean(prompt.detail);
    if (detail !== prompt.detail) {
      prompt.detail = detail;
      prompt.decisions = prompt.decisions.filter((choice) => choice !== 'accept');
    }
    return prompt.decisions.length > 0;
  });
  if (!session.approvals.length) session.capabilities.approve = false;
  return JSON.stringify(frame);
}

/** 每个 endpoint 有独立的数据库，写锁随进程退出释放。仅密钥与设备配置一起由 DPAPI 包裹。 */
export class Journal {
  private readonly db: Database;
  private readonly key: Buffer;

  constructor(
    path: string,
    readonly streamId: string,
    key: string,
    initialize = false,
    private readonly limit = MAX_PENDING_BYTES,
  ) {
    this.key = Buffer.from(key, 'base64');
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA locking_mode=EXCLUSIVE;
        PRAGMA journal_mode=DELETE;
        PRAGMA synchronous=FULL;
        PRAGMA secure_delete=ON;
        PRAGMA max_page_count=81920;
        BEGIN EXCLUSIVE;
      `);
      if (initialize) {
        this.db.exec(`
          CREATE TABLE stream (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, bytes INTEGER NOT NULL);
          CREATE TABLE outbox (seq INTEGER PRIMARY KEY, frame BLOB NOT NULL);
          CREATE TABLE commands (id TEXT PRIMARY KEY, receipt TEXT, completed INTEGER);
          CREATE INDEX completed_at ON commands(completed);
          CREATE TABLE opened (native TEXT PRIMARY KEY, workspace TEXT NOT NULL);
          CREATE TABLE installation (slot INTEGER PRIMARY KEY, profile TEXT NOT NULL);
        `);
        this.db.prepare('INSERT INTO stream VALUES (?,0,0)').run(streamId);
      }
      // 已有凭据丢失日志时必须重新配对，不能从 seq=1 重启旧流或遗忘旧命令。
      if (this.db.prepare('SELECT id FROM stream').get()?.id !== streamId) {
        throw new Error('Device journal mismatch');
      }
      // 不重建旧配对或重置其补传水位。收据键不含明文路径，名称和元数据随设备密钥加密。
      this.db.exec('CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, receipt BLOB NOT NULL)');
      // §12.10 分页恢复不会补发用量。每条线程仅保留最后一次确认的快照，独立于命令与补传水位。
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS turn_usage (id TEXT PRIMARY KEY, snapshot BLOB NOT NULL)',
      );
      // 旧档案原地加表；原始审批快照、凭据、序号及既有去重记录均不改写。
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS discovered (id TEXT PRIMARY KEY, data BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS command_grants (id TEXT PRIMARY KEY, installation TEXT NOT NULL, workspace TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS kimi_owners (id TEXT PRIMARY KEY, installation TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS claude_links (id TEXT PRIMARY KEY, data BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS codex_ws (slot INTEGER PRIMARY KEY CHECK(slot=1), owner TEXT NOT NULL);
      `);
      this.db.exec('COMMIT');
      this.db
        .prepare('UPDATE commands SET completed=? WHERE receipt IS NULL AND completed IS NULL')
        .run(Date.now());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get full(): boolean {
    return Number(this.db.prepare('SELECT bytes FROM stream').get()?.bytes) >= this.limit;
  }

  get highWater(): number {
    return Number(this.db.prepare('SELECT seq FROM stream').get()?.seq);
  }

  private transaction(op: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      op();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* SQLite 可在磁盘满时自动回滚。 */
      }
      throw error;
    }
  }

  /** 序号和帧原子提交。只允许最后一个合法帧越过软限，预留空间保存终态回执。 */
  enqueue(update: SessionUpdate): void {
    this.transaction(() => {
      if (this.full) throw new Error('Outbox full');
      const seq = Number(this.db.prepare('SELECT seq FROM stream').get()?.seq) + 1;
      const frame = deviceFrameSchema.parse({
        type: 'update',
        streamId: this.streamId,
        seq,
        update,
      });
      const text = JSON.stringify(frame);
      if (Buffer.byteLength(text) > MAX_FRAME_BYTES) throw new Error('Frame too large');
      const encrypted = this.encrypt(String(seq), text);
      this.db.prepare('INSERT INTO outbox VALUES (?,?)').run(seq, encrypted);
      this.db.prepare('UPDATE stream SET seq=?, bytes=bytes+?').run(seq, encrypted.length);
    });
  }

  next(after: number): { seq: number; text: string } | undefined {
    const row = this.db
      .prepare('SELECT seq,frame FROM outbox WHERE seq>? ORDER BY seq LIMIT 1')
      .get(after);
    if (!row) return;
    const seq = Number(row.seq);
    return { seq, text: replayText(this.decrypt(String(seq), row.frame as Uint8Array)) };
  }

  private encrypt(id: string, text: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(this.streamId + ':' + id));
    return Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()]);
  }

  private decrypt(id: string, value: Uint8Array) {
    const data = Buffer.from(value);
    const cipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(this.streamId + ':' + id));
    cipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString();
  }

  /** 只保存从原生目录验证过的授权。目录、标签、文件身份与 Kimi 档案均按设备密钥加密。 */
  discovered(): WorkspaceGrant[] {
    return this.db
      .prepare('SELECT id,data FROM discovered WHERE id<>?')
      .all('kimiHome')
      .map(({ id, data }) => JSON.parse(this.decrypt('workspace:' + id, data as Uint8Array)));
  }

  rememberGrant(grant: WorkspaceGrant) {
    const id = grant.view.workspaceId;
    const data = this.encrypt('workspace:' + id, JSON.stringify(grant));
    this.db.prepare('INSERT INTO discovered VALUES (?,?)').run(id, data);
  }

  /** 旧 Codex 档案首次显式扩至 Kimi 时记录本机入口，后续环境变化不换档。 */
  kimiProfile(first: () => string) {
    const id = 'kimiHome';
    const row = this.db.prepare('SELECT data FROM discovered WHERE id=?').get(id);
    if (row) return this.decrypt(id, row.data as Uint8Array);
    const home = first();
    this.db.prepare('INSERT INTO discovered VALUES (?,?)').run(id, this.encrypt(id, home));
    return home;
  }

  /** 同一档案的两个服务可能返回同一会话，首个合法归属在重连、切换范围后仍固定。 */
  kimiOwner(nativeId: string, assign?: string) {
    const id = createHmac('sha256', this.key).update(nativeId).digest('hex');
    if (assign) this.db.prepare('INSERT OR IGNORE INTO kimi_owners VALUES (?,?)').run(id, assign);
    return this.db.prepare('SELECT installation FROM kimi_owners WHERE id=?').get(id)?.installation;
  }

  mediaReceipt(identity: string): RemoteAttachment | undefined {
    const id = createHmac('sha256', this.key).update(identity).digest('hex');
    const row = this.db.prepare('SELECT receipt FROM media WHERE id=?').get(id);
    if (row)
      return attachmentSchema.parse(
        JSON.parse(this.decrypt('media:' + id, row.receipt as Uint8Array)),
      );
  }

  rememberMedia(identity: string, part: RemoteAttachment) {
    const id = createHmac('sha256', this.key).update(identity).digest('hex');
    const receipt = this.encrypt('media:' + id, JSON.stringify(attachmentSchema.parse(part)));
    this.db.prepare('INSERT OR REPLACE INTO media (id,receipt) VALUES (?,?)').run(id, receipt);
  }

  usageCache(installation: string, workspace: string, native: string) {
    const scope = JSON.stringify([installation, workspace, native]);
    const id = createHmac('sha256', this.key).update(scope).digest('hex');
    return {
      read: (turn: string, model: string) => {
        const row = this.db.prepare('SELECT snapshot FROM turn_usage WHERE id=?').get(id);
        if (!row) return;
        const data = JSON.parse(this.decrypt('usage:' + id, row.snapshot as Uint8Array));
        if (data.turn === turn && data.model === model)
          return controlsSchema.shape.usage.parse(data.usage);
      },
      write: (turn: string, model: string, usage: NonNullable<RemoteControls['usage']>) => {
        const snapshot = this.encrypt('usage:' + id, JSON.stringify({ turn, model, usage }));
        this.db.prepare('INSERT OR REPLACE INTO turn_usage VALUES (?,?)').run(id, snapshot);
      },
    };
  }

  ack(seq: number): void {
    this.transaction(() => {
      this.db
        .prepare(
          'UPDATE stream SET bytes=bytes-(SELECT coalesce(sum(length(frame)),0) FROM outbox WHERE seq<=?)',
        )
        .run(seq);
      this.db.prepare('DELETE FROM outbox WHERE seq<=?').run(seq);
    });
  }

  /** 首次才返回 undefined。收到过同一命令但无终态记录时，原生执行结果未知。 */
  claim(commandId: string, scope?: Scope): DeviceReceipt | undefined {
    if (this.db.prepare('INSERT OR IGNORE INTO commands (id) VALUES (?)').run(commandId).changes) {
      // 只有首次声明才能定归属。若中断于两次写入之间，该命令未交给原生且不能重投。
      if (scope)
        this.db
          .prepare('INSERT INTO command_grants VALUES (?,?,?)')
          .run(commandId, scope.installationId, scope.workspaceId);
      return;
    }
    const old = this.db.prepare('SELECT receipt FROM commands WHERE id=?').get(commandId);
    return old?.receipt
      ? receiptSchema.parse(JSON.parse(String(old.receipt)))
      : { commandId, state: 'unknown' };
  }

  commandScope(commandId: string): Scope | undefined {
    const row = this.db.prepare('SELECT * FROM command_grants WHERE id=?').get(commandId);
    if (row)
      return { installationId: String(row.installation), workspaceId: String(row.workspace) };
  }

  finish(receipt: DeviceReceipt): void {
    const json = JSON.stringify(receiptSchema.parse(receipt));
    this.db
      .prepare('UPDATE commands SET receipt=?,completed=? WHERE id=? AND receipt IS NULL')
      .run(json, Date.now(), receipt.commandId);
  }

  /** v1 没有单独的回执 ACK。只补发近期结果，去重键继续保留。 */
  recent(): DeviceReceipt[] {
    return this.db
      .prepare('SELECT id,receipt FROM commands WHERE completed>=? ORDER BY completed')
      .all(Date.now() - 24 * 60 * 60 * 1000)
      .map((row) =>
        row.receipt
          ? receiptSchema.parse(JSON.parse(String(row.receipt)))
          : { commandId: String(row.id), state: 'unknown' },
      );
  }

  /** 只读识别旧档案的通道。探测失败不得写入 installation，也不能把同目录的两个服务合并。 */
  codexBinding(home: string): 'unbound' | 'proxy' | 'ws' | 'external' | 'other' {
    const row = this.db.prepare('SELECT profile FROM installation WHERE slot=1').get();
    if (!row) return 'unbound';
    for (const kind of ['proxy', 'ws'] as const) {
      if (
        row.profile !==
        createHmac('sha256', this.key)
          .update(kind + ':' + home)
          .digest('hex')
      )
        continue;
      if (kind === 'proxy') return kind;
      const claim = this.db.prepare('SELECT owner FROM codex_ws WHERE slot=1').get();
      // 早期后台 WS 档案只有托管桌面。外部地址卸载后须由用户重新提供，不能改投桌面。
      if (!claim || claim.owner === 'desktop') return 'ws';
      return claim.owner === 'external' ? 'external' : 'other';
    }
    return 'other';
  }

  bindProfile(path: string, wsOwner?: 'desktop' | 'external'): void {
    const id = createHmac('sha256', this.key).update(path).digest('hex');
    this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO installation VALUES (1,?)').run(id);
      if (this.db.prepare('SELECT profile FROM installation WHERE slot=1').get()?.profile !== id)
        throw new Error('Codex profile differs from paired installation');
      if (!wsOwner) return;
      this.db.prepare('INSERT OR IGNORE INTO codex_ws VALUES (1,?)').run(wsOwner);
      if (this.db.prepare('SELECT owner FROM codex_ws WHERE slot=1').get()?.owner !== wsOwner)
        throw new Error('Codex server differs from paired installation');
    });
  }

  /** §12.25 Keep only a live hook's session-specific pipe ticket for handover.
   * The authenticated device key binds it to this stream. Never use it for a
   * different native process, workspace, session, profile or incarnation. */
  private claudeKey(identity: string) {
    return createHmac('sha256', this.key)
      .update('claude:' + identity)
      .digest('hex');
  }

  /** A stopped CLI cannot emit its final hook after worker downtime.
   * Only retain links for processes still present in the authorized catalog. */
  pruneClaudeLinks(active: string[]) {
    const keep = new Set(active.map((id) => this.claudeKey(id)));
    for (const { id } of this.db.prepare('SELECT id FROM claude_links').all())
      if (typeof id === 'string' && !keep.has(id))
        this.db.prepare('DELETE FROM claude_links WHERE id=?').run(id);
  }

  claudeLink(identity: string, ticket?: string | null) {
    const id = this.claudeKey(identity);
    if (ticket === null) {
      this.db.prepare('DELETE FROM claude_links WHERE id=?').run(id);
    } else if (ticket !== undefined) {
      this.db
        .prepare('INSERT OR REPLACE INTO claude_links VALUES (?,?)')
        .run(id, this.encrypt('claude:' + id, ticket));
    } else {
      const row = this.db.prepare('SELECT data FROM claude_links WHERE id=?').get(id);
      if (row) return this.decrypt('claude:' + id, row.data as Uint8Array);
    }
  }

  remember(nativeId: string, workspaceId: string): void {
    this.db.prepare('INSERT OR REPLACE INTO opened VALUES (?,?)').run(nativeId, workspaceId);
  }

  wasOpened(nativeId: string, workspaceId: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM opened WHERE native=? AND workspace=?')
      .get(nativeId, workspaceId);
  }

  close(): void {
    this.db.close();
    this.key.fill(0);
  }
}
