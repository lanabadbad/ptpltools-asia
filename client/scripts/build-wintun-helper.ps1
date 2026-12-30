$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'helpers\wintun-pipe.cs'
$outDir = Join-Path $root 'helpers\wintun'
$out = Join-Path $outDir 'wintun-pipe.exe'
$dll = Join-Path $outDir 'wintun.dll'
$csc = @(
    'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
    'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $csc) { throw '找不到 .NET Framework csc.exe；请安装 .NET Framework 4.x' }
if (-not (Test-Path $dll)) { throw "缺少 $dll；需要 Wintun 0.14.x 的 wintun.dll" }
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
& $csc /nologo /target:exe /platform:x64 /out:$out $source
if ($LASTEXITCODE -ne 0) { throw "编译失败，exit=$LASTEXITCODE" }
Write-Host "已生成 $out"
