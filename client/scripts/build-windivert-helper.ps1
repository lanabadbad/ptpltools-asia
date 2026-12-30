$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'helpers\windivert-pipe.cs'
$outDir = Join-Path $root 'helpers\windivert'
$out = Join-Path $outDir 'windivert-pipe.exe'
$dll = Join-Path $outDir 'WinDivert.dll'
$sys = Join-Path $outDir 'WinDivert64.sys'
$csc = @(
    'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
    'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $csc) { throw '找不到 .NET Framework csc.exe；请安装 .NET Framework 4.x' }
foreach ($file in @($dll, $sys)) {
    if (-not (Test-Path $file)) { throw "缺少 $file" }
}
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
& $csc /nologo /target:exe /platform:x64 /out:$out $source
if ($LASTEXITCODE -ne 0) { throw "编译失败，exit=$LASTEXITCODE" }
Write-Host "已生成 $out"
