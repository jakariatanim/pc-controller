@echo off
chcp 65001 >nul
title PC Remote 24/7 Service Uninstall
cd /d "%~dp0"

echo ======================================================
echo    PC REMOTE: ব্যাকগ্রাউন্ড সার্ভিস আনইনস্টল
echo ======================================================
echo.

set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "TARGET_VBS=%STARTUP_DIR%\PCRemoteBackground.vbs"

if exist "%TARGET_VBS%" (
    del /f /q "%TARGET_VBS%"
    echo [১/২] Windows স্টার্টআপ থেকে সফলভাবে রিমুভ করা হয়েছে!
) else (
    echo [১/২] স্টার্টআপে কোনো সার্ভিস পাওয়া যায়নি।
)

echo [২/২] রানিং প্রসেস বন্ধ করা হচ্ছে...
call "%~dp0stop.bat"

echo.
echo [✅ সম্পন্ন] ব্যাকগ্রাউন্ড অটো-সার্ভিস সফলভাবে বন্ধ ও ডিলিট করা হয়েছে!
echo.
pause
