@echo off
chcp 65001 >nul
title Remove PC Remote Auto-Start
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_FILE=%STARTUP_DIR%\PCRemoteControl.vbs"

if exist "%VBS_FILE%" (
    del /f /q "%VBS_FILE%"
    echo [OK] Windows Auto-Start সফলভাবে বন্ধ করা হয়েছে!
) else (
    echo Auto-Start সক্রিয় ছিল না।
)
pause
