@echo off
chcp 65001 >nul
title Stop PC Remote Server
echo Stopping all PC Remote processes...

powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'runner\.js|server\.js|tunnel\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
taskkill /f /im controller.exe >nul 2>&1
taskkill /f /im engine.exe >nul 2>&1
taskkill /f /im bridge.exe >nul 2>&1
taskkill /f /im cloudflared.exe >nul 2>&1

echo [OK] All PC Remote services stopped!
