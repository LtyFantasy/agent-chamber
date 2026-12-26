/**
 * AGENT-CODE-HOOK | Remote Harness §12.23、§12.26、§12.28、§12.29
 * Resolve a standard, local installation without consulting the selected
 * workspace. Only explicit human resume can reach launchDsh().
 */
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { serverEnvironment } from './platform/environment';
import { directory } from './pairing';

const run = promisify(execFile);
const desktopName = 'DeepSeek Harness.exe';
const macCli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const web = ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'];

async function desktop() {
  if (!process.env.SystemRoot) return;
  const shell = join(
    process.env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  // A custom installation drive is common. Only accept the current user's
  // registered DeepSeek Desktop and its native binary, never a command string.
  const script = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    "$app=Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e'",
    "if($app.DisplayName -ne 'DeepSeek Harness'){exit 1}",
    "if($app.InstallLocation -notmatch '^[A-Za-z]:[\\\\/]'){exit 1}",
    "$file=Get-Item -LiteralPath (Join-Path $app.InstallLocation 'DeepSeek Harness.exe')",
    "if($file.VersionInfo.ProductName -ne 'DeepSeek Harness'){exit 1}",
    '[Console]::Write($file.FullName)',
  ].join('\n');
  const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 4000,
    encoding: 'utf8',
  });
  const bin = stdout.replace(/^\ufeff/, '');
  const dir = directory(dirname(bin)).cwd;
  if (
    join(dir, desktopName) !== bin ||
    !lstatSync(bin).isFile() ||
    !lstatSync(join(dir, 'resources', 'app.asar')).isFile()
  )
    return;
  return bin;
}

function trusted(file: string, home: string) {
  try {
    const target = realpathSync.native(file);
    const stat = lstatSync(target);
    if (
      !stat.isFile() ||
      !(stat.mode & 0o111) ||
      stat.mode & 0o022 ||
      (stat.uid !== 0 && stat.uid !== process.getuid!())
    )
      return;
    if (file === macCli) return target === macCli ? target : undefined;
    if ([home, '/usr', '/opt'].some((root) => target.startsWith(root + '/'))) return target;
  } catch {
    // Absent or inaccessible installations do not qualify for launch.
  }
}

export interface DshLauncher {
  bin: string;
  node?: string;
  identity: string;
}

export async function dshLauncher(home = homedir()): Promise<DshLauncher | undefined> {
  // An isolated adapter may read its own sample archive but cannot accidentally
  // start the signed-in user's GUI.
  if (home !== homedir()) return;
  try {
    let bin: string | undefined, node: string | undefined;
    if (process.platform === 'win32') bin = await desktop();
    else if (process.platform === 'darwin') bin = trusted(macCli, home);
    else if (process.platform === 'linux') {
      const dirs = [
        join(home, '.npm-global/bin'),
        join(home, '.local/bin'),
        '/usr/local/bin',
        '/usr/bin',
      ];
      bin = dirs.map((dir) => trusted(join(dir, 'dsh'), home)).find(Boolean);
      if (!bin || !bin.endsWith('/@deepseek-ai/dsh/lib/bin.js')) return;
      // systemd --user does not inherit shell initialization (including nvm).
      const nvm = join(home, '.nvm/versions/node');
      if (lstatSync(nvm, { throwIfNoEntry: false })?.isDirectory()) {
        const versions = readdirSync(nvm).filter((v) => /^v(24|2[6-9]|[3-9]\d)\.\d+\.\d+$/.test(v));
        dirs.unshift(
          ...versions
            .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
            .map((v) => join(nvm, v, 'bin')),
        );
      }
      node = dirs.map((dir) => trusted(join(dir, 'node'), home)).find(Boolean);
      if (!node) return;
    }
    if (!bin) return;
    const identity = [bin, ...(node ? [node] : [])]
      .map((file) => {
        const s = lstatSync(file, { bigint: true });
        return [file, s.dev, s.ino, s.size, s.mtimeNs].join(':');
      })
      .join('\n');
    return { bin, node, identity };
  } catch {
    return;
  }
}

/** Check for an unconnected native instance before spawning. pgrep emits
 * matching PIDs only. No process arguments or environment leave the OS tool. */
async function occupied() {
  if (process.platform === 'win32') {
    const tasklist = join(process.env.SystemRoot!, 'System32', 'tasklist.exe');
    const { stdout } = await run(
      tasklist,
      ['/NH', '/FO', 'CSV', '/FI', 'IMAGENAME eq ' + desktopName],
      { windowsHide: true, timeout: 3000, encoding: 'utf8' },
    );
    return stdout.toLowerCase().includes(desktopName.toLowerCase());
  }
  try {
    await run(
      '/usr/bin/pgrep',
      [
        '-u',
        String(process.getuid!()),
        '-f',
        '(dsh|dsh/lib/bin.js|dsh-desktop-host/lib/cli.js) +(--profile +)?web( |$)',
      ],
      { timeout: 2000 },
    );
    return true;
  } catch (err) {
    return (err as { code?: number }).code !== 1;
  }
}

/** A successful spawn is not readiness. Only the managed Host can prove that
 * the selected native session is available and obtain DSH's own writer lock. */
export async function launchDsh(expected: DshLauncher, active: () => boolean) {
  const home = homedir();
  const candidate = await dshLauncher(home);
  if (!candidate || candidate.identity !== expected.identity || !active() || (await occupied()))
    return false;
  const env = serverEnvironment(process.env);
  for (const key of Object.keys(env))
    if (/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|DSH_PRIMARY_RUNTIME)$/i.test(key))
      delete env[key];
  env.DSH_HOME = join(home, '.dsh');
  if (candidate.node) env.PATH = dirname(candidate.node) + ':/usr/local/bin:/usr/bin:/bin';
  const cwd = directory(
    join(env.DSH_HOME, 'profiles', process.platform === 'win32' ? 'desktop' : 'web'),
  ).cwd;
  if (!active()) return false;
  const child = spawn(
    candidate.node ?? candidate.bin,
    process.platform === 'win32' ? [] : candidate.node ? [candidate.bin, ...web] : web,
    { cwd, env, windowsHide: true, detached: true, stdio: 'ignore' },
  );
  await once(child, 'spawn');
  child.unref();
  return true;
}
