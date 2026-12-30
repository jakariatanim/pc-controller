@echo off
cd /d "%~dp0"
if not exist "controller.exe" (
    "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /r:System.Drawing.dll /r:System.Windows.Forms.dll /out:"controller.exe" "bridge.cs"
)
where node >nul 2>&1
if %errorlevel%==0 (
    node runner.js
) else (
    "C:\Users\jakar\AppData\Roaming\Antigravity\bin\agy-node.cmd" runner.js
)
