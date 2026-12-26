import { account, checkProfile, readCredential } from './platform';
export { dpapi } from './platform/windows';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, isAbsolute, join, parse, resolve, sep } from 'node:path';
import {
  deviceFrameSchema,
  discoveryHarnesses,
  type DiscoveryHarness,
  PROTOCOL_VERSION,
  redeemSchema,
  type Credential,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { Journal } from './journal';
import { chamberOrigin } from './origin';
import { authorizeDevice } from './authorization';

export interface PairOptions {
  /** Web 与 API 可分站。仅 Web 打开确认页，凭据始终由 API 原站兑换。 */
  webOrigin?: string;
  server: string;
  name?: string;
  workspaces?: string[];
  code: string;
  stateDir?: string;
  /** Only a new pairing may select a different family or Kimi service. */
  harness?: string;
}

export interface WorkspaceGrant {
  /** 配对和 hello 只提交可见投影。目录另行协商，文件系统身份始终保留在本机。 */
  view: RemoteWorkspace;
  cwd: string;
  identity: string;
  /** 新档案另记创建时间，拒绝同一路径被回收的文件编号复用。 */
  birth?: string;
  /** 配对时固定本机档案。只进本机受保护配置，不进入授权预览、hello 或日志。 */
  kimiHome?: string;
}

export interface DeviceConfig extends Credential {
  server: string;
  grants: WorkspaceGrant[];
  /** 仅限浏览器授权的自动发现设备。原始 hello 为空，范围由每次 ready 确认。 */
  discovery?: { excludedHarnesses: DiscoveryHarness[]; kimiHome: string; claudeAware?: true };
  streamId: string;
  encryptionKey: string;
}

/** 只接受本机绝对路径。先拒绝 UNC、设备命名空间和目录联接，再解析原生目录。 */
export function directory(path: string) {
  if (process.platform === 'win32') path = path.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');
  const local = (name: string) =>
    isAbsolute(name) &&
    (process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(name) : !name.startsWith('//'));
  if (!local(path)) throw new Error('Expected a local absolute path');
  const absolute = resolve(path);
  let prefix = parse(absolute).root;
  for (const part of absolute.slice(prefix.length).split(sep)) {
    prefix = join(prefix, part);
    if (lstatSync(prefix).isSymbolicLink()) throw new Error('Unexpected directory link');
  }
  const cwd = realpathSync.native(absolute);
  if (!local(cwd) || parse(cwd).root === cwd) throw new Error('Expected a project directory');
  const stat = statSync(cwd, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw new Error('Expected a project directory');
  return { cwd, identity: stat.dev + ':' + stat.ino, birth: String(stat.birthtimeNs) };
}

/** 新配对按原生来源分流，允许两个 Kimi 服务共享一个档案。 */
export function automaticSelection(selection = discoveryHarnesses.join(',')) {
  const selected = selection.split(',');
  const enabled = discoveryHarnesses.filter((h) => selected.includes(h));
  if (!enabled.length || selected.length !== enabled.length)
    throw new Error('Invalid harness selection');
  return { excludedHarnesses: discoveryHarnesses.filter((h) => !enabled.includes(h)) };
}

/** 旧固定授权每个 Kimi 档案只允许一个服务入口。 */
export function harnessSelection(value = 'codex') {
  // 固定授权保留原来的规范顺序。两个 Kimi 入口共享档案，仍只可固定其一。
  const selected = discoveryHarnesses.filter((name) => value.split(',').includes(name));
  if (
    !selected.length ||
    selected.join(',') !== value ||
    (selected.includes('kimi-desktop') && selected.includes('kimi-web'))
  )
    throw new Error('Invalid harness selection');
  return value;
}

/** 允许服务尚未启动。后台绝不根据登录时的新环境变量切换档案。 */
export function kimiProfile() {
  const path = resolve(process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code'));
  if (parse(path).root === path) throw new Error('Invalid Kimi profile');
  try {
    return directory(path).cwd;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return path;
  }
}

/** 目录只解析一次。授权按安装顺序展开，原样保存在设备上，原生掉线不改变已核准的 hello。 */
export function workspaceGrants(paths: string[], selection?: string): WorkspaceGrant[] {
  const harnesses = harnessSelection(selection).split(',');
  const roots = paths.map(directory);
  if (!roots.length || new Set(roots.map((g) => g.identity)).size !== roots.length)
    throw new Error('Select at least one distinct workspace');
  return harnesses.flatMap((harness) => {
    const installationId = randomUUID();
    const profile = harness.startsWith('kimi-') ? { kimiHome: kimiProfile() } : {};
    return roots.map((grant) => ({
      ...grant,
      ...profile,
      view: {
        installationId,
        workspaceId: randomUUID(),
        harness,
        label: basename(grant.cwd),
        // 只用于新授权。旧档案未准许创建时仍保留 false。
        create: true,
      },
    }));
  });
}

/** 旧档案只有 codex。禁止猜测缺失的 Kimi 档案或将未识别的安装当作 Codex。 */
export function grantedHarnesses(grants: WorkspaceGrant[]) {
  const installations = new Map<string, string>();
  const workspaces = new Set<string>();
  let profile: string | undefined;
  for (const { view, kimiHome } of grants) {
    const { harness, installationId, workspaceId } = view;
    if (
      !discoveryHarnesses.some((h) => h === harness) ||
      workspaces.has(workspaceId) ||
      (installations.has(harness) && installations.get(harness) !== installationId) ||
      (!installations.has(harness) && [...installations.values()].includes(installationId))
    )
      throw new Error('Invalid workspace grant');
    if (harness.startsWith('kimi-')) {
      if (!kimiHome || !isAbsolute(kimiHome) || (profile && profile !== kimiHome))
        throw new Error('Invalid Kimi grant');
      profile = kimiHome;
    }
    installations.set(harness, installationId);
    workspaces.add(workspaceId);
  }
  return harnessSelection([...installations.keys()].join(','));
}

/** 以授权时解析出的实际目录为准。别名、大小写和目录重建都不得扩大许可。 */
export function allows(grant: WorkspaceGrant, path: unknown): boolean {
  if (typeof path !== 'string') return false;
  try {
    const current = directory(path);
    return (
      grant.cwd === current.cwd &&
      grant.identity === current.identity &&
      (!grant.birth || grant.birth === current.birth)
    );
  } catch {
    return false;
  }
}

export function statePaths(dir = account().state()) {
  if (!isAbsolute(dir)) throw new Error('Expected absolute state directory');
  return {
    dir,
    config: join(dir, account().credential),
    database: (id: string) => join(dir, id + '.sqlite'),
  };
}

async function redeem(server: string, { code, name }: PairOptions) {
  const response = await fetch(new URL('/api/v1/remote/pairings/redeem', server), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(redeemSchema.parse({ code, name: name ?? hostname() })),
  });
  if (!response.ok) throw new Error('Pairing failed');
  const { data } = (await response.json()) as { data?: Credential };
  return data;
}

export async function pairConnector(
  options: PairOptions | (Omit<PairOptions, 'code'> & { browser: boolean; signal: AbortSignal }),
): Promise<{ endpointId: string }> {
  const server = chamberOrigin(options.server).origin;
  const paths = statePaths(options.stateDir);
  const roots = options.workspaces ?? [];
  if (!roots.length && 'code' in options) throw new Error('Legacy pairing requires workspaces');
  const discovery = !roots.length ? automaticSelection(options.harness) : undefined;
  const grants = roots.length ? workspaceGrants(roots, options.harness) : [];
  // 只固定档案入口，不探测服务或会话。未安装 Kimi 不阻断 Codex 配对。
  const automatic = discovery && {
    ...discovery,
    claudeAware: true as const,
    kimiHome: resolve(process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code')),
  };
  const workspaces = grants.map((g) => g.view);
  deviceFrameSchema.parse({
    type: 'hello',
    version: PROTOCOL_VERSION,
    workspaces,
  });
  checkProfile(paths.dir, true);
  if (existsSync(paths.config)) throw new Error('Already paired');
  // 先确认当前用户凭据存储可用，再消费一次性码。
  account().protect('Protect', randomBytes(32));
  const data =
    'code' in options
      ? await redeem(server, options)
      : await authorizeDevice(
          server,
          options.name ?? hostname(),
          workspaces,
          options.browser,
          options.signal,
          undefined,
          discovery,
          options.webOrigin,
        );
  if (
    !data ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(data.endpointId) ||
    typeof data.token !== 'string' ||
    !/^[\x21-\x7e]{1,4096}$/.test(data.token)
  ) {
    throw new Error('Invalid device credential');
  }
  const { endpointId, token } = data;
  const streamId = randomUUID();
  const encryptionKey = randomBytes(32).toString('base64');
  const config: DeviceConfig = {
    server,
    endpointId,
    token,
    streamId,
    grants,
    encryptionKey,
    discovery: automatic,
  };
  const wrapped = account().protect('Protect', Buffer.from(JSON.stringify(config)));
  // 授权和游标共同生效。旧数据库永不原地清空，避免重放历史命令。
  new Journal(paths.database(endpointId), streamId, encryptionKey, true).close();
  writeFileSync(paths.config, wrapped, { flag: 'wx', mode: 0o600, flush: true });
  return { endpointId };
}

function readConfig(wrapped: Buffer) {
  const config = JSON.parse(account().protect('Unprotect', wrapped).toString()) as DeviceConfig;
  if (!config.discovery) grantedHarnesses(config.grants);
  else {
    const { excludedHarnesses, kimiHome, claudeAware } = config.discovery;
    if (
      config.grants.length ||
      !isAbsolute(kimiHome) ||
      !Array.isArray(excludedHarnesses) ||
      !excludedHarnesses.every((h) => discoveryHarnesses.includes(h)) ||
      new Set(excludedHarnesses).size !== excludedHarnesses.length ||
      excludedHarnesses.length >= discoveryHarnesses.length
    )
      throw new Error('Invalid discovery profile');
    // Old non-empty exclusions describe a closed subset of the old clients.
    // Empty exclusions keep their original meaning of all supported clients.
    if (!claudeAware && excludedHarnesses.length && !excludedHarnesses.includes('claude-code'))
      excludedHarnesses.push('claude-code');
  }
  return config;
}

/** 仅选择启动方式。真正连接仍由 openDevice 锁定并复核原始档案。 */
export function pairedHarnesses(stateDir?: string) {
  const { grants, discovery } = readConfig(readCredential(statePaths(stateDir).config));
  return discovery
    ? discoveryHarnesses.filter((h) => !discovery.excludedHarnesses.includes(h)).join(',')
    : grantedHarnesses(grants);
}

/** 运行中只读绑定摘要，不能争用正在补传的设备日志。 */
export function pairedSite(stateDir?: string) {
  const { server, endpointId } = readConfig(readCredential(statePaths(stateDir).config));
  return { origin: chamberOrigin(server).origin, endpointId };
}

/** Local hook ownership follows the pairing, not the optional state-dir flag.
 * Never open (or lock) a live SQLite journal just to uninstall user hooks. */
export function pairedStream(stateDir?: string) {
  const { config } = statePaths(stateDir);
  if (existsSync(config)) return readConfig(readCredential(config)).streamId;
}

/** 高级参数重跑只接受原始选择。不会把当前云端限制重置为初始范围。 */
export function sameScope(dir: string | undefined, roots: string[] | undefined, harness?: string) {
  const { grants, discovery } = readConfig(readCredential(statePaths(dir).config));
  if (!roots?.length) {
    return (
      !!discovery &&
      discovery.excludedHarnesses.join(',') ===
        automaticSelection(harness).excludedHarnesses.join(',')
    );
  }
  if (discovery) return false;
  const requested = workspaceGrants(roots, harness);
  return (
    grants.length === requested.length &&
    grants.every((grant, index) => {
      const expected = requested[index];
      return (
        grant.view.harness === expected.view.harness &&
        grant.cwd === expected.cwd &&
        grant.identity === expected.identity &&
        (!grant.birth || grant.birth === expected.birth) &&
        grant.kimiHome === expected.kimiHome
      );
    })
  );
}

export function openDevice(stateDir?: string) {
  const paths = statePaths(stateDir);
  checkProfile(paths.dir);
  const wrapped = readCredential(paths.config);
  const config = readConfig(wrapped);
  const path = paths.database(config.endpointId);
  const journal = new Journal(path, config.streamId, config.encryptionKey);
  return {
    config,
    journal,
    close(revoked: boolean) {
      journal.close();
      if (revoked) {
        if (readCredential(paths.config).equals(wrapped)) unlinkSync(paths.config);
        unlinkSync(path);
      }
    },
  };
}
