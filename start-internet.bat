@echo off
chcp 65001 >nul
title PC Mobile Remote - Global Internet Mode
cd /d "%~dp0"

echo ======================================================
echo    PC MOBILE REMOTE CONTROLLER - GLOBAL INTERNET MODE
echo ======================================================
echo.

rem 1. Check controller.exe
if not exist "controller.exe" (
    echo [1/2] Compiling controller.exe...
    "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /r:System.Drawing.dll /r:System.Windows.Forms.dll /out:"controller.exe" "bridge.cs"
    if errorlevel 1 (
        echo Compilation failed!
        pause
        exit /b 1
    )
)

rem 2. Check cloudflared.exe
if not exist "cloudflared.exe" (
    echo [ERROR] cloudflared.exe not found!
    echo Please make sure cloudflared.exe is in this folder.
    pause
    exit /b 1
)

rem 3. Start Local Server and Global Tunnel together
echo [2/2] Starting Server and Global Cloudflare Tunnel...
"C:\Users\jakar\AppData\Roaming\Antigravity\bin\agy-node.cmd" runner.js

pause
