# AGENT-CODE-HOOK | Remote Harness §12.21, §12.24, §12.33. Embedded in the
# Bridge. Its stdin closing (including a crashed host) releases only our values.
$ErrorActionPreference = 'Stop'
$key = 'CODEX_APP_SERVER_WS_URL'
$tag = 'CHAMBER_MANAGED_CODEX_ADDRESS'
$scope = $env:RH_SCOPE
$addr = $env:RH_ADDRESS
if ($scope -notin 'User','Process' -or $addr -cnotmatch '^ws://127\.0\.0\.1:[0-9]{1,5}/desktop/[a-zA-Z0-9_-]{32}$') { exit 2 }

if ($scope -eq 'User') {
    # The framework's User setter broadcasts once per write, with a timeout
    # per window. Update both registry values first. Bound the whole fan-out
    # separately from the shell that launches ChatGPT from the user's icon.
    Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class DesktopEnvironment {
    delegate bool Visit(IntPtr hwnd, IntPtr context);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr context);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr FindWindowW(string className, string title);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, UIntPtr param, string value,
                                            uint flags, uint timeout, out UIntPtr result);

    static bool Refresh(IntPtr hwnd, uint milliseconds) {
        const uint WM_SETTINGCHANGE = 0x001a, SMTO_ABORTIFHUNG = 2;
        UIntPtr result;
        return SendMessageTimeoutW(hwnd, WM_SETTINGCHANGE, UIntPtr.Zero, "Environment",
                                   SMTO_ABORTIFHUNG, milliseconds, out result) != IntPtr.Zero;
    }
    public static void Publish(bool starting) {
        var shell = FindWindowW("Shell_TrayWnd", null);
        // No Explorer during logoff is fine. A new lease must wait for it.
        if (shell == IntPtr.Zero ? starting : !Refresh(shell, 2000))
            throw new InvalidOperationException("Desktop environment refresh unavailable");
        var elapsed = Stopwatch.StartNew();
        EnumWindows(delegate(IntPtr hwnd, IntPtr context) {
            if (elapsed.ElapsedMilliseconds >= 2500) return false;
            if (hwnd != shell) Refresh(hwnd, 60);
            return true;
        }, IntPtr.Zero);
    }
}
"@
}

# Do not let the launch environment redirect the registry or mutex.
$mutex = [Threading.Mutex]::new($false,'Local\AgentChamber.Remote.'+$scope+'.'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
if (!$owned) { exit 2 }
$ownedTag = $ownedAddress = $changed = $false
$reg = $null
try {
    $current = [Environment]::GetEnvironmentVariable($key,$scope)
    $previous = [Environment]::GetEnvironmentVariable($tag,$scope)
    if ($scope -eq 'User' -and $null -ne [Environment]::GetEnvironmentVariable($key,'Machine')) { exit 2 }
    if ($null -ne $previous -and $previous -cnotmatch '^ws://127\.0\.0\.1:[0-9]{1,5}/desktop/[a-zA-Z0-9_-]{32}$') { exit 2 }
    if ($null -ne $current -and $current -cne $previous) { exit 2 }

    if ($scope -eq 'User') {
        $reg = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
        $reg.SetValue($tag,$addr,[Microsoft.Win32.RegistryValueKind]::String)
        $ownedTag = $true
        $reg.SetValue($key,$addr,[Microsoft.Win32.RegistryValueKind]::String)
        $ownedAddress = $true
        [DesktopEnvironment]::Publish($true)
    } else {
        [Environment]::SetEnvironmentVariable($tag,$addr,'Process')
        $ownedTag = $true
        [Environment]::SetEnvironmentVariable($key,$addr,'Process')
        $ownedAddress = $true
    }
    foreach ($name in @($key,$tag)) {
        if ([Environment]::GetEnvironmentVariable($name,$scope) -cne $addr) { exit 3 }
    }
    [Console]::WriteLine('ready')
    [Console]::Out.Flush()
    [void][Console]::ReadLine()
} finally {
    try {
        foreach ($name in @($key,$tag)) {
            if (($name -eq $key -and !$ownedAddress) -or ($name -eq $tag -and !$ownedTag)) { continue }
            if ([Environment]::GetEnvironmentVariable($name,$scope) -ceq $addr) {
                if ($scope -eq 'User') {
                    $reg.DeleteValue($name,$false)
                    $changed = $true
                } else {
                    [Environment]::SetEnvironmentVariable($name,$null,'Process')
                }
            }
            if ([Environment]::GetEnvironmentVariable($name,$scope) -ceq $addr) { throw 'Setting still active' }
        }
        if ($changed) { [DesktopEnvironment]::Publish($false) }
    } finally {
        if ($reg) { $reg.Dispose() }
        $mutex.ReleaseMutex()
        $mutex.Dispose()
    }
}
