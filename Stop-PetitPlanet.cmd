@echo off
rem Stops the local relay and the WinDivert proxy.
rem Self-elevates because they were started elevated by Start-PetitPlanet.cmd.
setlocal EnableExtensions
if /i "%~1"=="elevated" goto :stop
net session >nul 2>&1
if not errorlevel 1 goto :stop
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elevated' -Verb RunAs"
exit /b 0
:stop
echo Stopping PetitPlanet local relay / proxy...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'relay\.js|local-proxy\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
powershell -NoProfile -Command "Get-Process -Name 'windivert-pipe' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue"
echo Done.
pause
