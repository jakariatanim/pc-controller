@echo off
chcp 65001 >nul
title Build Controller
cd /d "%~dp0"
echo Compiling bridge.cs to controller.exe...
"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /r:System.Drawing.dll /r:System.Windows.Forms.dll /out:"controller.exe" "bridge.cs"
if errorlevel 1 (
    echo [ERROR] Build failed!
) else (
    echo [SUCCESS] controller.exe updated successfully!
)
pause
