param(
  [string]$OutFile = "",
  [string]$ProcessName = "PetitPlanet",
  [string]$Key1Rva = "0x53155E8",
  [string]$Key2Rva = "0x53155F0",
  [string]$FlagRva = "0x530FE40"
)
# Read the packet-XOR key tables out of the running PetitPlanet process.
# Prints one JSON line: {"pid":..,"base":"0x..","flag":n,"key1":"<base64>","key2":"<base64>"}
# (keys are 4096-byte arrays; the RVA defaults match the global client and can
# be overridden per region via server/data/regions.json.)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PPKeyReader {
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr h);

    static byte[] Read(IntPtr h, long addr, int size) {
        byte[] buf = new byte[size];
        IntPtr got;
        if (!ReadProcessMemory(h, new IntPtr(addr), buf, size, out got) || (int)got != size)
            throw new Exception("ReadProcessMemory failed at 0x" + addr.ToString("x"));
        return buf;
    }

    static string ReadKey(IntPtr h, long slot) {
        byte[] ptrBuf = Read(h, slot, 8);
        long ptr = BitConverter.ToInt64(ptrBuf, 0);
        if (ptr == 0) return "";
        byte[] hdr = Read(h, ptr, 0x20);
        long len = BitConverter.ToInt64(hdr, 0x18);
        if (len <= 0 || len > (1 << 20)) return "";
        return Convert.ToBase64String(Read(h, ptr + 0x20, (int)len));
    }

    public static string ReadJson(int pid, long baseAddr, long rvaKey1, long rvaKey2, long rvaFlag) {
        IntPtr h = OpenProcess(0x0400 | 0x0010, false, pid);
        if (h == IntPtr.Zero) throw new Exception("OpenProcess failed: " + Marshal.GetLastWin32Error());
        try {
            int flag = Read(h, baseAddr + rvaFlag, 1)[0];
            string k1 = ReadKey(h, baseAddr + rvaKey1);
            string k2 = ReadKey(h, baseAddr + rvaKey2);
            return "{\"pid\":" + pid + ",\"base\":\"0x" + baseAddr.ToString("x") + "\",\"flag\":" + flag
                + ",\"key1\":\"" + k1 + "\",\"key2\":\"" + k2 + "\"}";
        } finally { CloseHandle(h); }
    }
}
"@

function Convert-Rva([string]$value) {
  $s = $value.Trim()
  if ($s.StartsWith('0x', [System.StringComparison]::OrdinalIgnoreCase)) { $s = $s.Substring(2) }
  return [Convert]::ToInt64($s, 16)
}

$rvaKey1 = Convert-Rva $Key1Rva
$rvaKey2 = Convert-Rva $Key2Rva
$rvaFlag = Convert-Rva $FlagRva
$procName = ($ProcessName -replace '\.exe$', '')
$p = Get-Process -Name $procName -ErrorAction SilentlyContinue | Select-Object -First 1
$out = '{"pid":0}'
if ($p) {
  $mod = $p.Modules | Where-Object { $_.ModuleName -eq 'GameAssembly.dll' } | Select-Object -First 1
  if ($mod) {
    try { $out = [PPKeyReader]::ReadJson($p.Id, [int64]$mod.BaseAddress, $rvaKey1, $rvaKey2, $rvaFlag) }
    catch { $out = '{"pid":' + $p.Id + ',"error":"' + ($_.Exception.Message -replace '"', "'") + '"}' }
  }
}
if ($OutFile) { Set-Content -Path $OutFile -Value $out -Encoding ascii }
else { Write-Output $out }
