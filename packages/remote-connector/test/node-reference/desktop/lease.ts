import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

/**
 * The helper owns the lease. Its stdin closes if the worker exits unexpectedly.
 * Never remove a value which changed while this instance was running.
 */
const lease = String.raw`
$ErrorActionPreference='Stop'
$key='CODEX_APP_SERVER_WS_URL'
$scope=$env:RH_SCOPE
$address=$env:RH_DESKTOP_ADDRESS
$leaseKey='CHAMBER_MANAGED_CODEX_ADDRESS'
$mutexName='Local\AgentChamber.Remote.'+$scope+'.'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex=[Threading.Mutex]::new($false,$mutexName)
try{$owned=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$owned=$true}
if(!$owned){exit 2}
try {
  $current=[Environment]::GetEnvironmentVariable($key,$scope)
  $last=[Environment]::GetEnvironmentVariable($leaseKey,$scope)
  if($scope -eq 'User' -and $null -ne [Environment]::GetEnvironmentVariable($key,'Machine')){exit 2}
  if($null -ne $last -and $last -cnotmatch '^ws://127\.0\.0\.1:[0-9]+/desktop/[a-zA-Z0-9_-]{32}$'){exit 2}
  if($null -ne $current -and $current -cne $last){exit 2}
  [Environment]::SetEnvironmentVariable($leaseKey,$address,$scope)
  [Environment]::SetEnvironmentVariable($key,$address,$scope)
  if([Environment]::GetEnvironmentVariable($key,$scope) -cne $address){exit 3}
  [Console]::WriteLine('ready')
  [Console]::Out.Flush()
  [void][Console]::ReadLine()
} finally {
  try {
    if([Environment]::GetEnvironmentVariable($key,$scope) -ceq $address){
      [Environment]::SetEnvironmentVariable($key,$null,$scope)
    }
    if([Environment]::GetEnvironmentVariable($leaseKey,$scope) -ceq $address){
      [Environment]::SetEnvironmentVariable($leaseKey,$null,$scope)
    }
    if([Environment]::GetEnvironmentVariable($key,$scope) -ceq $address){throw 'Setting still active'}
  } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
}
`;

/** Only explicit desktop sharing can acquire User. Tests use Process in a subprocess. */
export async function acquireDesktopLease(address: string, scope: 'User' | 'Process') {
  if (
    process.platform !== 'win32' ||
    !/^ws:\/\/127\.0\.0\.1:\d+\/desktop\/[\w-]{32}$/.test(address)
  )
    throw new Error('Invalid desktop endpoint.');
  const shell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const helper = spawn(
    shell,
    [
      '-NonInteractive',
      '-NoProfile',
      '-EncodedCommand',
      Buffer.from(lease, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      env: { ...process.env, RH_SCOPE: scope, RH_DESKTOP_ADDRESS: address },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  helper.stdin.on('error', () => {});
  const ended = once(helper, 'close').then(
    ([code]) => code === 0,
    () => false,
  );
  const lines = createInterface({ input: helper.stdout });
  const ready = await Promise.race([
    once(lines, 'line').then(([line]) => line === 'ready'),
    ended.then(() => false),
  ]);
  lines.close();
  if (!ready) {
    helper.stdin.end();
    throw new Error(
      'Desktop sharing is unavailable or a different app-server setting is already configured.',
    );
  }
  return {
    ended,
    async release() {
      helper.stdin.end();
      if (!(await ended)) throw new Error('Desktop setting restoration could not be confirmed.');
    },
  };
}
