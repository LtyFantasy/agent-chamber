import { windows } from './windows';

/** The current user's Startup folder can be redirected. Never guess it from APPDATA.
 * A test can supply its own folder here, but the CLI exposes no destination override.
 * Keep paths out of PowerShell source, and never save over an existing shortcut.
 */
export async function startupLink(
  operation: 'install' | 'status' | 'uninstall',
  exe: string,
  installation: string,
  folder?: string,
  /** 迁移只允许从同一安装 ID 的原入口切换，保留重定向 Startup 目录。 */
  previous?: string,
) {
  // Use a hidden launcher at login. The worker derives its profile from its own executable.
  // Paths are data even if they contain quotes or PowerShell operators.
  if (!/^[0-9a-f-]{36}$/.test(installation)) throw new Error('Invalid installation');
  const argumentsFor = (program: string) => {
    const launch =
      "& ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
      Buffer.from(program).toString('base64') +
      "'))) login " +
      installation;
    return (
      '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' +
      Buffer.from(launch, 'utf16le').toString('base64')
    );
  };
  const args = argumentsFor(exe);
  const result = await windows(
    String.raw`
    $dir=$env:RH_STARTUP_DIR
    if($env:RH_STARTUP_USER -eq 'yes'){$dir=[Environment]::GetFolderPath('Startup')}
    if(!$dir){throw 'No Startup folder'}
    $path=Join-Path $dir ('Agent Chamber Remote '+$env:RH_STARTUP_ID+'.lnk')
    $shell=New-Object -ComObject WScript.Shell
    $target=Join-Path $PSHOME 'powershell.exe'
    if(!(Test-Path -LiteralPath $path) -and $env:RH_STARTUP_OP -eq 'install'){
      $temp=Join-Path $dir (([guid]::NewGuid().ToString())+'.lnk')
      try {
        $item=$shell.CreateShortcut($temp)
        $item.TargetPath=$target
        $item.Arguments=$env:RH_STARTUP_ARGS
        $item.WindowStyle=7
        $item.Description='Agent Chamber Remote Connector'
        $item.Save()
        [IO.File]::Move($temp,$path)
      } finally { [IO.File]::Delete($temp) }
    }
    if(!(Test-Path -LiteralPath $path)){'absent';exit}
    $item=$shell.CreateShortcut($path)
    if($item.TargetPath -ne $target -or $item.WindowStyle -ne 7 -or
       $item.Description -cne 'Agent Chamber Remote Connector'){'conflict';exit}
    if($item.Arguments -cne $env:RH_STARTUP_ARGS){
      if($env:RH_STARTUP_OP -ne 'install' -or !$env:RH_STARTUP_PREVIOUS -or
         $item.Arguments -cne $env:RH_STARTUP_PREVIOUS){'conflict';exit}
      $temp=Join-Path $dir (([guid]::NewGuid().ToString())+'.lnk')
      $backup=$temp+'.bak'
      try {
        [IO.File]::Copy($path,$temp)
        $new=$shell.CreateShortcut($temp)
        $new.Arguments=$env:RH_STARTUP_ARGS
        $new.Save()
        [IO.File]::Replace($temp,$path,$backup)
      } finally { [IO.File]::Delete($temp); [IO.File]::Delete($backup) }
    }
    if($env:RH_STARTUP_OP -eq 'uninstall'){[IO.File]::Delete($path);'absent';exit}
    'enabled'
    `,
    {
      RH_STARTUP_DIR: folder ?? '',
      RH_STARTUP_USER: folder === undefined ? 'yes' : 'no',
      RH_STARTUP_ID: installation,
      RH_STARTUP_OP: operation,
      RH_STARTUP_ARGS: args,
      RH_STARTUP_PREVIOUS: previous ? argumentsFor(previous) : '',
    },
  );
  if (result === 'enabled' || result === 'absent' || result === 'conflict') return result;
  throw new Error('Cannot confirm the login shortcut.');
}
