/** AGENT-CODE-HOOK | Remote Harness §12.26 · Preserve existing per-user DPAPI envelopes and shortcuts. */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { startupLink } from '../desktop/startup';

/** 固定系统程序和脚本。秘密只经匿名管道输入输出，绝不作为命令行参数或明文回退。 */
export function dpapi(operation: 'Protect' | 'Unprotect', input: Buffer): Buffer {
  if (process.platform !== 'win32' || !process.env.SystemRoot) {
    throw new Error('Windows user profile required');
  }
  const system = join(
    process.env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const script = `$ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $result = [Security.Cryptography.ProtectedData]::${operation}($bytes,$null,'CurrentUser')
    [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const result = spawnSync(system, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 15000,
    input: input.toString('base64'),
    encoding: 'utf8',
  });
  if (result.status !== 0 || !result.stdout) throw new Error('Windows user protection unavailable');
  return Buffer.from(result.stdout, 'base64');
}

export const windowsHost = {
  state: () => join(process.env.LOCALAPPDATA ?? '', 'AgentChamber', 'remote-connector'),
  credential: 'device.dpapi',
  protect: dpapi,
  link: startupLink,
  open(url: string) {
    // Fixed script. The locally constructed URL enters via stdin, never as shell source.
    if (process.platform !== 'win32' || !process.env.SystemRoot) return false;
    const shell = join(
      process.env.SystemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const script =
      "$ErrorActionPreference='Stop'; Start-Process -FilePath ([Console]::In.ReadToEnd())";
    return (
      spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        timeout: 8000,
        input: url,
      }).status === 0
    );
  },
};
