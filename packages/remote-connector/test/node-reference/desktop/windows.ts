import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** All scripts are constants. Values are passed out of band, including paths containing spaces. */
export async function windows(script: string, args: Record<string, string> = {}): Promise<string> {
  if (process.platform !== 'win32')
    throw new Error('Windows is required for ChatGPT desktop integration.');
  const shell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const source =
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);\n" +
    script;
  const { stdout } = await exec(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(source, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 32768,
      env: { ...process.env, ...args },
    },
  ).catch(() => {
    throw new Error('Unable to verify the local Windows desktop environment.');
  });
  return stdout.trim();
}

export interface DesktopInstall {
  app: string;
  codex: string;
  version: string;
}

/** 当前用户的商店注册是唯一来源。版本目录只对这次查询有效。 */
export const registeredDesktop = String.raw`
    $pkg=Get-AppxPackage -Name OpenAI.Codex | Where-Object {
      $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.SignatureKind -eq 'Store' -and $_.Status -eq 'Ok'
    } | Sort-Object Version -Descending | Select-Object -First 1
    if(!$pkg -or !$pkg.PackageFullName -or !$pkg.InstallLocation){throw 'Missing signed desktop package'}
    $chat=Join-Path $pkg.InstallLocation 'app\ChatGPT.exe'
    if(!(Test-Path -LiteralPath $chat -PathType Leaf)){throw 'Missing desktop'}
`;

/** 创建受管服务及核实换代候选时均重新查询注册，不复用旧版安装路径。 */
export async function discoverDesktop(): Promise<DesktopInstall> {
  const raw = await windows(String.raw`
    ${registeredDesktop}
    $cli=Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
    if(!(Test-Path -LiteralPath $cli -PathType Leaf)){throw 'Missing binary'}
    @{app=$chat;codex=$cli;version=$pkg.Version.ToString()} | ConvertTo-Json -Compress
  `);
  return JSON.parse(raw) as DesktopInstall;
}
