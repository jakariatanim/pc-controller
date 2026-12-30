@echo off
chcp 65001 >nul
title Setup PC Remote Auto-Start with Windows
cd /d "%~dp0"

echo ======================================================
echo    Windows চালু হলে অটোমেটিক রান করার কনফিগারেশন
echo ======================================================
echo.

set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_FILE=%STARTUP_DIR%\PCRemoteControl.vbs"

echo Set WshShell = CreateObject("WScript.Shell") > "%VBS_FILE%"
echo WshShell.CurrentDirectory = "%~dp0" >> "%VBS_FILE%"
echo WshShell.Run "wscript.exe """"%~dp0run-silent.vbs""""", 0, False >> "%VBS_FILE%"

echo [SUCCESS] Windows স্টার্টআপে সফলভাবে যোগ করা হয়েছে!
echo এখন থেকে আপনার পিসি অন করলেই রিমোট কন্ট্রোল ব্যাকগ্রাউন্ডে স্বয়ংক্রিয়ভাবে চালু হয়ে যাবে।
echo.
echo (অটো-রান বন্ধ করতে চাইলে 'remove-autostart.bat' চালাবেন)
echo.
pause
