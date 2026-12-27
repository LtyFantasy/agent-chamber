/**
 * AGENT-CODE-HOOK | docs/api-definition.md §17.3 · docs/integrations/oss-dual-repo.md §7
 * 比较的是站点正式版。GitHub 只提供展示信息，实际执行由标准安装的宿主复核并互斥。
 */
import {
  ConflictException,
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  isSiteUpdateRunning,
  SITE_RELEASE_REPOSITORY,
  SITE_RELEASE_URL,
  SITE_RELEASE_VERSION,
  type SiteUpdate,
} from '@agent-chamber/shared';
import { resolveVersionInfo } from '../../common/site-version';
import { queryHost } from './site-update-host';

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 60 * 60 * 1000;
const GITHUB_TIMEOUT_MS = 6000;
type Check = Pick<SiteUpdate, 'checkedAt' | 'release'>;

function parts(version: string): number[] | null {
  if (version.length > 50 || !SITE_RELEASE_VERSION.test(version)) return null;
  const numbers = version.split('.').map(Number);
  return numbers.every(Number.isSafeInteger) ? numbers : null;
}

/** 私仓 x.y.z-dev 只比较三段数字。同号正式版不提示升级，未知版本不猜测。 */
function compare(current: string, release: Check['release']): SiteUpdate['comparison'] {
  if (!release) return 'unavailable';
  const local = parts(current.replace(/-dev$/, ''));
  const latest = parts(release.version);
  if (!local || !latest) return 'unknown';
  for (let i = 0; i < local.length; i++) {
    if (local[i] !== latest[i]) return local[i] < latest[i] ? 'newer' : 'ahead';
  }
  return 'current';
}

async function latestRelease(): Promise<Check['release']> {
  try {
    const res = await fetch(
      'https://api.github.com/repos/' + SITE_RELEASE_REPOSITORY + '/releases/latest',
      {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Agent-Chamber' },
        redirect: 'error',
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (data.draft !== false || data.prerelease !== false || typeof data.tag_name !== 'string') {
      return null;
    }
    const version = data.tag_name.slice(1);
    if (!data.tag_name.startsWith('v') || !parts(version)) return null;
    return {
      version,
      notes: typeof data.body === 'string' ? data.body : '',
      url: SITE_RELEASE_URL + version,
    };
  } catch {
    // 离线、限流或上游异常时不能把“未能检查”伪装成“已是最新版”。
    return null;
  }
}

@Injectable()
export class SiteUpdateService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly currentVersion = resolveVersionInfo().version;
  private cached?: Check;
  private checking?: Promise<Check>;
  private timer?: NodeJS.Timeout;
  private closed = false;

  onApplicationBootstrap() {
    // 生产启动不等 GitHub。开发与测试按需读取，不在构建 / 测试阶段主动联网。
    if (process.env.NODE_ENV === 'production') void this.check();
  }

  onModuleDestroy() {
    this.closed = true;
    clearTimeout(this.timer);
  }

  /** 一个进程只保留一份最近结果。页面、手动检查和定时检查复用在途请求。 */
  private check(force = false): Promise<Check> {
    if (this.checking) return this.checking;
    if (!force && this.cached) return Promise.resolve(this.cached);
    clearTimeout(this.timer);
    this.checking = latestRelease().then((release) => {
      this.cached = { release, checkedAt: new Date().toISOString() };
      this.checking = undefined;
      if (!this.closed) {
        this.timer = setTimeout(
          () => void this.check(true),
          release ? CHECK_INTERVAL_MS : RETRY_INTERVAL_MS,
        );
        this.timer.unref();
      }
      return this.cached;
    });
    return this.checking;
  }

  async status(force = false): Promise<SiteUpdate> {
    // 升级进度属于宿主，绝不能放进每日缓存。
    const [check, host] = await Promise.all([this.check(force), queryHost(this.currentVersion)]);
    return {
      currentVersion: this.currentVersion,
      ...check,
      comparison: compare(this.currentVersion, check.release),
      host: host === 'conflict' ? null : host,
    };
  }

  async upgrade(version: string): Promise<SiteUpdate> {
    const snapshot = await this.status();
    if (!snapshot.release || !snapshot.host) {
      throw new ServiceUnavailableException('Site update unavailable');
    }
    if (
      snapshot.comparison !== 'newer' ||
      snapshot.release.version !== version ||
      isSiteUpdateRunning(snapshot.host)
    ) {
      throw new ConflictException('Release or upgrade status changed');
    }
    const host = await queryHost(this.currentVersion, version);
    if (host === 'conflict') throw new ConflictException('Release or upgrade status changed');
    if (!host || host.version !== version || host.state !== 'checking') {
      throw new ServiceUnavailableException('Check the host upgrade status');
    }
    return { ...snapshot, host };
  }
}
