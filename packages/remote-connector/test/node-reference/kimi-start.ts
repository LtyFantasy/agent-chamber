/**
 * AGENT-CODE-HOOK | Remote Harness §12.18、§12.26、§12.28–29
 * 只在明确接续时启动获选产品。复用现有 KAP 身份检查，绝不向进程传递消息、目录或远程参数。
 */
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { KapAbsent, KapHost } from './kimi-kap';
import { directory } from './pairing';
import { serverEnvironment } from './platform/environment';

const run = promisify(execFile);

function executable(path: string, desktop: boolean) {
  try {
    if (!isAbsolute(path)) return;
    if (process.platform === 'win32') {
      directory(dirname(path));
      if (
        basename(path).toLowerCase() !== (desktop ? 'kimi code.exe' : 'kimi.exe') ||
        !lstatSync(path).isFile() ||
        (desktop && !lstatSync(join(dirname(path), 'resources', 'app.asar')).isFile())
      )
        return;
      return path;
    }
    const real = realpathSync.native(path);
    const st = lstatSync(real);
    if (
      st.isFile() &&
      st.mode & 0o111 &&
      !(st.mode & 0o022) &&
      (st.uid === 0 || st.uid === process.getuid!()) &&
      [homedir(), '/opt', '/usr'].some((dir) => real.startsWith(dir + sep))
    )
      return real;
  } catch {
    // Unsupported or removed native installation.
  }
}

/** 安装入口取自当前账号，不能由项目、会话索引或不受信任的 PATH 指定。 */
export async function kimiExecutable(harness: string) {
  if (harness === 'kimi-web') {
    if (process.platform === 'win32')
      return executable(join(homedir(), '.kimi-code', 'bin', 'kimi.exe'), false);
    for (const bin of [
      '.kimi-code/bin',
      '.local/bin',
      '.npm-global/bin',
      'bin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
    ]) {
      const path = executable(join(isAbsolute(bin) ? bin : join(homedir(), bin), 'kimi'), false);
      if (path) return path;
    }
    return;
  }
  if (harness !== 'kimi-desktop') return;
  if (process.platform === 'darwin') {
    // Launch only the native bundle at its installed location. Deep links and
    // Launch Services may resolve a different application with the same name.
    const contents = '/Applications/Kimi Code.app/Contents';
    const bin = join(contents, 'MacOS', 'Kimi Code');
    try {
      if (
        realpathSync.native(bin) !== bin ||
        !lstatSync(join(contents, 'Resources', 'app.asar')).isFile()
      )
        return;
      const st = lstatSync(bin);
      if (
        st.isFile() &&
        st.mode & 0o111 &&
        !(st.mode & 0o022) &&
        (st.uid === 0 || st.uid === process.getuid!())
      )
        return bin;
    } catch {
      // Uninstalled, redirected or incomplete application.
    }
    return;
  }
  if (process.platform !== 'win32') return;
  // Windows Desktop 1.7 的 NSIS 产品键，允许当前用户安装时自选目录。
  if (process.env.SystemRoot) {
    const reg = join(process.env.SystemRoot, 'System32', 'reg.exe');
    const key =
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\8e1a5331-d39b-57b9-8da5-3dc7219b2990';
    const result = await run(reg, ['query', key, '/v', 'DisplayIcon'], {
      windowsHide: true,
      timeout: 2000,
      maxBuffer: 8192,
    }).catch(() => undefined);
    const path = result && /REG_SZ\s+"?([^"\r\n]+?\.exe)"?(?:,0)?\s*$/i.exec(result.stdout)?.[1];
    if (path) return executable(path, true);
  }
  if (process.env.LOCALAPPDATA)
    return executable(
      join(process.env.LOCALAPPDATA, 'Programs', 'Kimi Code', 'Kimi Code.exe'),
      true,
    );
}

async function loopbackPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  if (!address || typeof address === 'string') throw new Error('Kimi port unavailable');
  return String(address.port);
}

async function existing(home: string, harness: string) {
  try {
    return await KapHost.connect(home, harness);
  } catch (error) {
    if (!(error instanceof KapAbsent)) throw error;
  }
}

/** 进程启动只证明已提交。失租、超时或注册失败均不结束原生进程，不二次启动。 */
export async function wakeKimi(
  home: string,
  harness: string,
  current: () => boolean,
  submitted: () => void,
  beforeLaunch: () => Promise<boolean>,
) {
  const running = await existing(home, harness);
  if (running) return running;
  const cmd = await kimiExecutable(harness);
  if (!cmd || !current()) throw new Error('Kimi unavailable');
  const env = { ...serverEnvironment(process.env), KIMI_CODE_HOME: home };
  const options = { cwd: homedir(), env, windowsHide: true };
  const args: string[] = [];
  if (harness === 'kimi-web') {
    const { stdout } = await run(cmd, ['--version'], {
      ...options,
      timeout: 4000,
      maxBuffer: 8192,
    });
    if (!/^2\.10\.\d+$/.test(stdout.trim())) throw new Error('Unsupported Kimi CLI');
    args.push('web', '--no-open', '--host', '127.0.0.1', '--port', await loopbackPort());
  }
  // 版本检查期间原生端可能已自行上线，必须再次检查。
  if (!current() || !(await beforeLaunch())) throw new Error('Kimi session changed');
  const arrived = await existing(home, harness);
  if (arrived) return arrived;
  if (!current()) throw new Error('Expired Kimi launch');
  const child = spawn(cmd, args, { ...options, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  submitted();
  child.unref();
  const until = Date.now() + 12000;
  while (current() && Date.now() < until) {
    await delay(200);
    if (!current()) break;
    try {
      return await KapHost.connect(home, harness);
    } catch {
      // Electron 或 CLI 可能先写注册信息后创建监听。等待同一服务，不改变目标。
    }
  }
  throw new Error('Unconfirmed Kimi launch');
}
