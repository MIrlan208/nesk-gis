@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem Публичная ссылка через Cloudflare Tunnel. Положите cloudflared.exe рядом с этим файлом.
if not exist cloudflared.exe (
  echo Нет cloudflared.exe в папке проекта.
  pause & exit /b 1
)
start "НЭСК сервер" cmd /c start.bat
timeout /t 6 >nul
echo Ссылка вида https://....trycloudflare.com появится ниже:
cloudflared.exe tunnel --url http://localhost:8000
pause
