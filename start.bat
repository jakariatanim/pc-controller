@echo off
chcp 65001 >nul
title PC Mobile Remote Controller
cd /d "%~dp0"

echo [1/2] Checking Win32 Controller...
if not exist "controller.exe" (
    echo Compiling controller.exe with C# compiler...
    "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /r:System.Drawing.dll /r:System.Windows.Forms.dll /out:"controller.exe" "bridge.cs"
    if errorlevel 1 (
        echo Compilation failed!
        pause
        exit /b 1
    )
    echo Controller compiled successfully!
)

echo [2/2] Starting Remote Control Runner...
where node >nul 2>&1
if %errorlevel%==0 (
    node runner.js
) else (
    "C:\Users\jakar\AppData\Roaming\Antigravity\bin\agy-node.cmd" runner.js
)

pause
