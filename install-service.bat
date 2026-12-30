@echo off
title PC Remote - 24/7 Silent Background Setup
cd /d "%~dp0"

echo ======================================================
echo    PC REMOTE: 24/7 Silent Service Setup
echo ======================================================
echo.

set "STARTUP_FOLDER=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_TARGET=%STARTUP_FOLDER%\PCRemoteBackground.vbs"

echo [1/2] Installing to Windows Startup...
(
echo Set shellObj = CreateObject("WScript.Shell"^)
echo shellObj.CurrentDirectory = "%~dp0"
echo cmd = "cmd.exe /c call """ ^& "%~dp0start-silent.bat"""
echo shellObj.Run cmd, 0, False
) > "%VBS_TARGET%"

echo [2/2] Starting Background Service now...
wscript.exe "%VBS_TARGET%"

echo.
echo ======================================================
echo  SUCCESS! Background Service is now active!
echo ======================================================
echo.
echo 1. The service is now running in the background.
echo 2. Check your phone Telegram in a few seconds for the link!
echo 3. It will auto-start every time Windows turns on.
echo.
ping 127.0.0.1 -n 4 >nul
