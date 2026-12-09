@echo off
chcp 65001 >nul
set PYTHONUTF8=1
cd /d "%~dp0"

if not exist .venv (
  echo Создаю виртуальное окружение...
  python -m venv .venv || (echo Не найден Python 3.10+ & pause & exit /b 1)
)
call .venv\Scripts\activate.bat
python -m pip install -q -r requirements.txt

if not exist static\kg_grid.geojson python fetch_kg_grid.py

start "" cmd /c "timeout /t 3 >nul & start http://localhost:8000"
python server.py
pause
