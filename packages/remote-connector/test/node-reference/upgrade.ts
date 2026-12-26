/**
 * AGENT-CODE-HOOK | Remote Harness §12.22 · 跨平台本机版本切换
 * 设备数据库、凭据和运行时配置不随二进制回滚。所有指针更新持有 command.lock。
 * 管理器与初装副本不被覆盖，待启用、在试、已确认是三个不同状态。
 */
import { constants, copyFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from './journal';
import { notifyWorker } from './worker-control';
import { StartupError } from './platform/startup';
import { chamberOrigin } from './origin';
import { pairedSite } from './pairing';
import {
  compareVersions,
  digest,
  download,
  imagePath,
  readRelease,
  validVersion,
  type Channel,
  type Image,
} from './releases';
import type { Installation, Host } from './background';

type Db = InstanceType<typeof DatabaseSync>;

export function guardFile(file: string, wait = false): Db | undefined {
  const db = new DatabaseSync(file);
  try {
    if (wait) db.exec('PRAGMA busy_timeout=3000');
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined;
    throw error;
  }
}

export function saveInstall(db: Db, host: Host, install: Installation) {
  const protectedConfig = host.protect('Protect', Buffer.from(JSON.stringify(install)));
  db.prepare('UPDATE lifecycle SET config=? WHERE slot=1').run(protectedConfig);
}

/** 仅存本次启动的握手回执与公共状态。旧版进程不需要理解新表。 */
export function initializeUpdates(db: Db) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS handover (slot INTEGER PRIMARY KEY, launch TEXT, expires INTEGER); CREATE TABLE IF NOT EXISTS upgrade (slot INTEGER PRIMARY KEY, healthy TEXT, phase TEXT, available TEXT, checked INTEGER, staged INTEGER); INSERT OR IGNORE INTO upgrade VALUES(1,NULL,'idle',NULL,NULL,0)",
  );
}

export function managerPath(dir: string, install: Installation) {
  return install.channel ? imagePath(dir, install.channel) : install.exe;
}
export function executable(dir: string, install: Installation) {
  const channel = install.channel;
  return channel?.active
    ? { exe: imagePath(dir, channel, channel.active), digest: channel.active.sha256 }
    : { exe: install.exe, digest: install.digest };
}

export function assertDevice(dir: string, install: Installation, host: Host, server?: string) {
  const device = (host.site ?? pairedSite)(dir);
  if (
    device.endpointId !== install.endpointId ||
    (server && chamberOrigin(server).origin !== device.origin)
  )
    throw new Error('Different device or site');
  return device.origin;
}

/** 首次在旧安装覆用相同命令时仅登记新版管理入口，旧进程继续使用原副本。 */
export async function enroll(
  dir: string,
  host: Host,
  install: Installation,
  legacy: boolean,
  server?: string,
  web?: string,
) {
  const origin = assertDevice(dir, install, host, server);
  if (!host.build || install.channel) throw new Error('Invalid enrollment');
  const manager = { version: host.build.version, sha256: await digest(host.exe) };
  const channel: Channel = {
    manager,
    publicKey: host.build.publicKey,
    origin: web ? chamberOrigin(web).origin : origin,
    ...(legacy ? { pending: manager } : { base: manager.version }),
  };
  const file = imagePath(dir, channel);
  if (!existsSync(file)) copyFileSync(host.exe, file, constants.COPYFILE_EXCL);
  if ((await digest(file)) !== manager.sha256)
    throw new StartupError('occupied_manager', 'Occupied manager path');
  install.channel = channel;
}

export function summary(db: Db, channel: Channel) {
  const state = db.prepare('SELECT phase,available,checked FROM upgrade WHERE slot=1').get();
  const phase = String(state?.phase);
  const check = [
    'idle',
    'checking',
    'current',
    'available',
    'downloading',
    'staged',
    'unavailable',
    'rejected',
    'rolledBack',
    'applied',
  ].includes(phase)
    ? phase
    : 'unknown';
  const version = channel.active?.version ?? channel.base ?? 'legacy';
  return {
    version,
    pending: channel.pending?.version,
    blocked: channel.blocked,
    available: validVersion(state?.available) ? state.available : undefined,
    checkedAt: typeof state?.checked === 'number' ? state.checked : undefined,
    check,
    phase: channel.trial ? 'verifying' : channel.pending ? 'waitingForIdle' : check,
  };
}

function floor(channel: Channel) {
  return [channel.base, channel.active?.version, channel.pending?.version, channel.blocked]
    .filter((v): v is string => !!v)
    .sort(compareVersions)
    .pop();
}

/** 独立下载互斥。网络阶段不占用命令锁，停机、撤权和卸载优先于迟到的下载。 */
export async function checkRelease(
  dir: string,
  host: Host,
  checkOnly: boolean,
  signal: AbortSignal,
  launch?: string,
) {
  const root = join(dir, 'background');
  const transfer = guardFile(join(root, 'download.lock'));
  if (!transfer) throw new Error('Update in progress');
  const db = new DatabaseSync(join(root, 'control.sqlite'));
  let owner: string | undefined;
  const locked = <T>(fn: (channel: Channel, install: Installation) => T) => {
    const lock = guardFile(join(root, 'command.lock'), true);
    if (!lock) throw new Error('Busy');
    try {
      const row = db.prepare('SELECT * FROM lifecycle WHERE slot=1').get();
      if (!row?.enabled || row.reason || (launch && row.requested !== launch))
        throw new Error('Disabled');
      const install: Installation = JSON.parse(
        host.protect('Unprotect', Buffer.from(row.config as Uint8Array)).toString(),
      );
      if (
        !install.channel ||
        install.channel.trial ||
        (owner && owner !== install.id) ||
        host.build?.publicKey !== install.channel.publicKey
      )
        throw new Error('Inactive channel');
      assertDevice(dir, install, host);
      owner = install.id;
      return fn(install.channel, install);
    } finally {
      lock.close();
    }
  };
  const phase = (value: string, version = '') =>
    db
      .prepare('UPDATE upgrade SET phase=?,available=?,checked=? WHERE slot=1')
      .run(value, version, Date.now());
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const channel = locked((ch) => {
      phase('checking');
      return ch;
    });
    let release;
    try {
      release = await readRelease(channel, signal);
    } catch {
      return locked((ch) => {
        phase('unavailable');
        return summary(db, ch);
      });
    }
    const newest = floor(channel);
    if (newest && compareVersions(release.version, newest) <= 0) {
      const same = [channel.active, channel.pending, channel.manager].find(
        (i) => i?.version === release.version,
      );
      const rejected =
        release.version !== newest ||
        channel.blocked === release.version ||
        (same && same.sha256 !== release.sha256);
      return locked((ch) => {
        phase(rejected ? 'rejected' : ch.pending ? 'staged' : 'current');
        return summary(db, ch);
      });
    }
    if (checkOnly)
      return locked((ch) => {
        phase('available', release.version);
        return summary(db, ch);
      });
    locked(() => phase('downloading', release.version));
    let obsolete: Image | undefined;
    let updated = channel;
    try {
      await download(dir, channel, release, signal, (publish) => {
        locked((ch, install) => {
          const now = floor(ch);
          signal.throwIfAborted();
          if (now && compareVersions(release.version, now) <= 0) throw new Error('Stale download');
          obsolete = ch.pending;
          updated = ch;
          ch.pending = { version: release.version, sha256: release.sha256 };
          db.exec('BEGIN IMMEDIATE');
          try {
            // commit 与文件发布处在同一命令锁内。卸载、撤权和并发迁移优先。
            const current = db
              .prepare('SELECT reason,enabled,requested FROM lifecycle WHERE slot=1')
              .get();
            if (!current?.enabled || current.reason) throw new Error('Disabled');
            publish();
            saveInstall(db, host, install);
            db.exec('UPDATE upgrade SET staged=1 WHERE slot=1');
            phase('staged', release.version);
            db.exec('COMMIT');
            notifyWorker(current.requested);
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        });
      });
    } catch {
      return locked((ch) => {
        phase('rejected');
        return summary(db, ch);
      });
    }
    await removeImage(dir, updated, obsolete).catch(() => {});
    return summary(db, updated);
  } finally {
    db.close();
    transfer.close();
  }
}

/** 只清理本安装拥有、摘要仍一致且不再受引用的文件。 */
export async function removeImage(dir: string, ch: Channel, image?: Image) {
  if (
    !image ||
    [ch.manager, ch.active, ch.pending, ch.previous, ch.trial?.previous].some(
      (i) => i?.sha256 === image.sha256,
    )
  )
    return;
  const file = imagePath(dir, ch, image);
  if (existsSync(file) && (await digest(file)) === image.sha256) unlinkSync(file);
}

/** 候选进程在确认云端握手前崩溃或上次中断，只恢复执行文件，不重放已发送操作。 */
export async function settleTrial(
  db: Db,
  host: Host,
  dir: string,
  install: Installation,
  running: boolean,
) {
  const ch = install.channel;
  if (!ch?.trial) return;
  const lifecycle = db.prepare('SELECT requested,event,reason FROM lifecycle WHERE slot=1').get();
  if (!running && !lifecycle?.requested && !lifecycle?.reason) {
    // 用户在试运行中正常暂停，留待下次启动再试，不把主动取消计为坏包。
    ch.pending = ch.active;
    ch.active = ch.trial.previous;
    ch.trial = undefined;
    saveInstall(db, host, install);
    db.exec("UPDATE upgrade SET phase='staged',staged=1 WHERE slot=1");
    return;
  }
  const verified =
    running &&
    lifecycle?.requested === ch.trial.launch &&
    !lifecycle.reason &&
    lifecycle.event !== 'failed' &&
    db.prepare('SELECT healthy FROM upgrade WHERE slot=1').get()?.healthy === ch.trial.launch;
  if (!verified && running) return;
  const stale = verified ? ch.previous : ch.active;
  if (verified) {
    ch.previous = ch.trial.previous;
  } else {
    ch.blocked = ch.active?.version;
    ch.active = ch.trial.previous;
  }
  ch.trial = undefined;
  saveInstall(db, host, install);
  db.prepare('UPDATE upgrade SET phase=?,staged=0,available=NULL WHERE slot=1').run(
    verified ? 'applied' : 'rolledBack',
  );
  await removeImage(dir, ch, stale).catch(() => {});
}

export async function beginTrial(
  db: Db,
  host: Host,
  dir: string,
  install: Installation,
  launch: string,
) {
  const ch = install.channel;
  if (!ch?.pending || ch.trial) return;
  assertDevice(dir, install, host);
  const valid = await digest(imagePath(dir, ch, ch.pending)).catch(() => undefined);
  if (valid !== ch.pending.sha256) {
    ch.blocked = ch.pending.version;
    ch.pending = undefined;
    db.exec("UPDATE upgrade SET phase='rejected',staged=0,available=NULL WHERE slot=1");
  } else {
    ch.trial = { launch, previous: ch.active };
    ch.active = ch.pending;
    ch.pending = undefined;
    db.exec('UPDATE upgrade SET healthy=NULL,staged=0 WHERE slot=1');
  }
  saveInstall(db, host, install);
}
