/**
 * AGENT-CODE-HOOK | Remote Harness §12.5、§12.21
 * The Windows desktop bridge uses a private pipe to check both IPv4 loopback peers.
 * Keep the native source constant. Only numeric ports, a request id and a fixed role
 * cross the pipe. No session content, address, token or peer attributes are returned.
 */

import { registeredDesktop } from './windows';

// Win32 MIB_TCPROW_OWNER_PID and QueryFullProcessImageNameW. Compile once per
// bridge instead of querying CIM or launching another shell on every upgrade.
export const peerDefinition = String.raw`using System;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
public static class ChamberPeer {
    const int AfInet = 2, TcpTableOwnerPidConnections = 4, Established = 5;
    const int InsufficientBuffer = 122, ProcessQueryLimitedInformation = 0x1000, TokenQuery = 8;
    static readonly uint Loopback = BitConverter.ToUInt32(IPAddress.Loopback.GetAddressBytes(), 0);

    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable([Out] byte[] table, ref int bytes, bool sort,
                                           int family, int tableClass, uint reserved);
    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(int rights, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackageFullName(IntPtr process, ref uint length, StringBuilder name);
    [DllImport("kernel32.dll")]
    static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("advapi32.dll")]
    static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static int Port(byte[] table, int start) {
        return (table[start] << 8) | table[start + 1];
    }

    // MIB_TCPTABLE_OWNER_PID: DWORD count, then six DWORDs per IPv4 row.
    // Only the low two bytes of each port are defined, in network order.
    static uint Owner(int local, int remote) {
        const int RowSize = 24;
        int bytes = 65536;
        for (int attempt = 0; attempt < 3; ++attempt) {
            if (bytes < 4 || bytes > 16 * 1024 * 1024) return 0;
            var table = new byte[bytes];
            uint error = GetExtendedTcpTable(table, ref bytes, false, AfInet, TcpTableOwnerPidConnections, 0);
            if (error == InsufficientBuffer) continue;
            if (error != 0 || bytes < 4 || bytes > table.Length) return 0;
            uint count = BitConverter.ToUInt32(table, 0);
            if (count > (bytes - 4) / RowSize) return 0;
            uint match = 0;
            for (int i = 0, row = 4; i < count; ++i, row += RowSize) {
                if (BitConverter.ToUInt32(table, row) != Established ||
                    BitConverter.ToUInt32(table, row + 4) != Loopback || Port(table, row + 8) != local ||
                    BitConverter.ToUInt32(table, row + 12) != Loopback || Port(table, row + 16) != remote) continue;
                if (match != 0) return 0;
                match = BitConverter.ToUInt32(table, row + 20);
                if (match == 0) return 0;
            }
            return match;
        }
        return 0;
    }

    public static bool Matches(int local, int remote, string image, uint expected, uint sessionId, SecurityIdentifier user) {
        return Matches(local, remote, image, expected, sessionId, user, null);
    }

    // The running engine is pinned by PID and image. Desktop must additionally
    // belong to the exact Store registration resolved for this connection.
    public static bool Matches(int local, int remote, string image, uint expected, uint sessionId, SecurityIdentifier user, string package) {
        if (expected == 0 && String.IsNullOrEmpty(package)) return false;
        uint pid = Owner(local, remote);
        if (pid == 0 || (expected != 0 && pid != expected)) return false;
        IntPtr process = OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (process == IntPtr.Zero) return false;
        try {
            int length = 32768;
            var path = new StringBuilder(length);
            uint session;
            if (!QueryFullProcessImageNameW(process, 0, path, ref length) ||
                !String.Equals(path.ToString(), image, StringComparison.OrdinalIgnoreCase) ||
                !ProcessIdToSessionId(pid, out session)) return false;
            if (session != sessionId) return false;
            if (expected == 0) {
                uint size = 256;
                var full = new StringBuilder((int)size);
                if (GetPackageFullName(process, ref size, full) != 0 ||
                    !String.Equals(full.ToString(), package, StringComparison.OrdinalIgnoreCase)) return false;
            }
            IntPtr token;
            if (!OpenProcessToken(process, TokenQuery, out token)) return false;
            try {
                using (var peer = new WindowsIdentity(token)) {
                    if (peer.User == null || !peer.User.Equals(user)) return false;
                }
            } finally {
                CloseHandle(token);
            }
            // Keep the process handle open while confirming this exact connection still belongs to it.
            return Owner(local, remote) == pid;
        } finally {
            CloseHandle(process);
        }
    }
}`;

export const peerScript = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -TypeDefinition @'
${peerDefinition}
'@
$selfSession=[Diagnostics.Process]::GetCurrentProcess().SessionId
$selfUser=[Security.Principal.WindowsIdentity]::GetCurrent().User
while ($null -ne ($line=[Console]::ReadLine())) {
  if ($line -cnotmatch '^([0-9]+) (desktop|server) ([0-9]+) ([0-9]+)$') { exit 2 }
  $request=$Matches[1]
  $localPort=[int]$Matches[3]
  $remotePort=[int]$Matches[4]
  if ($Matches[2] -ceq 'server') {
    $expected=[uint32]$env:RH_SERVER_PID
    if (!$expected) { exit 2 }
    $valid=[ChamberPeer]::Matches($localPort,$remotePort,$env:RH_SERVER_IMAGE,$expected,$selfSession,$selfUser)
  } else {
    # Only desktop handshakes need a live registration lookup. Never reuse the
    # previous path when Windows is still registering an update.
    $valid=$false
    for($attempt=0;$attempt -lt 2;$attempt++){
      try {
        ${registeredDesktop}
        $valid=[ChamberPeer]::Matches($localPort,$remotePort,$chat,0,$selfSession,$selfUser,$pkg.PackageFullName)
        if($valid){break}
      } catch { $valid=$false }
      if(!$attempt){Start-Sleep -Milliseconds 100}
    }
  }
  [Console]::WriteLine($request+' '+[int]$valid)
  [Console]::Out.Flush()
}
`;
