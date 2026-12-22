@echo off
setlocal EnableExtensions
title Clipper_Aplication

rem ============================================================================
rem  Clipper_Aplication launcher (Windows)
rem
rem  Usage:
rem    start.bat                Build (if needed) and start backend + frontend
rem    start.bat --dev          Start the frontend in Next.js dev mode
rem    start.bat --no-browser   Do not open the browser automatically
rem    start.bat --help         Show this help
rem
rem  The backend runs on http://127.0.0.1:8000 and the frontend on
rem  http://127.0.0.1:3000. Each service gets its own console window so you can
rem  watch logs; close those windows (or press Ctrl+C in them) to stop.
rem ============================================================================

set "DEV=0"
set "OPEN_BROWSER=1"

:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="--dev" set "DEV=1"
if /i "%~1"=="--no-browser" set "OPEN_BROWSER=0"
if /i "%~1"=="--help" goto usage
if /i "%~1"=="-h" goto usage
shift
goto parse_args

:usage
echo Usage: start.bat [--dev] [--no-browser]
echo.
echo   --dev          Run the Next.js frontend in development mode (hot reload).
echo   --no-browser   Start the servers without opening http://127.0.0.1:3000.
echo.
echo Environment variables respected: FFMPEG_PATH, FFPROBE_PATH, YTDLP_PATH.
exit /b 0

:args_done
cd /d "%~dp0"
set "ROOT=%CD%"
set "BACKEND_PORT=8000"
set "FRONTEND_PORT=3000"
set "BACKEND_URL=http://127.0.0.1:%BACKEND_PORT%"
set "FRONTEND_URL=http://127.0.0.1:%FRONTEND_PORT%"

echo ============================================================
echo  Clipper_Aplication
echo ============================================================
echo.

rem ---------------------------------------------------------------- Python
set "PY="
if exist "%ROOT%\.venv\Scripts\python.exe" set "PY=%ROOT%\.venv\Scripts\python.exe"
if defined PY goto python_found
if exist "%ROOT%\backend\.venv\Scripts\python.exe" set "PY=%ROOT%\backend\.venv\Scripts\python.exe"
if defined PY goto python_found

where python >nul 2>nul
if errorlevel 1 goto no_python

rem Use the system Python when the backend dependencies are already available.
python -c "import fastapi, uvicorn, faster_whisper, librosa, soundfile, fontTools, yt_dlp, multipart" >nul 2>nul
if not errorlevel 1 (
  set "PY=python"
  goto python_found
)

rem Otherwise create a local virtual environment and install the requirements.
echo [setup] Creating Python virtual environment in .venv ...
python -m venv "%ROOT%\.venv"
if errorlevel 1 goto venv_fail
set "PY=%ROOT%\.venv\Scripts\python.exe"
echo [setup] Installing backend dependencies - first run only, this can take a few minutes ...
"%PY%" -m pip install --upgrade pip >nul 2>nul
"%PY%" -m pip install -r "%ROOT%\backend\requirements.txt"
if errorlevel 1 goto pip_fail
goto python_found

:no_python
echo [error] Python was not found on PATH.
echo         Install Python 3.10 or newer from https://www.python.org/downloads/
echo         and tick "Add python.exe to PATH", then run start.bat again.
goto fail

:venv_fail
echo [error] Could not create the virtual environment in .venv.
echo         Make sure the "venv" module is available and the folder is writable.
goto fail

:pip_fail
echo [error] Failed to install backend dependencies from backend\requirements.txt.
echo         Check your internet connection and run start.bat again.
goto fail

:python_found
for /f "delims=" %%v in ('"%PY%" --version 2^>^&1') do set "PY_VERSION=%%v"
echo [ok] %PY_VERSION% - %PY%

rem ---------------------------------------------------------------- Node / npm
where node >nul 2>nul
if errorlevel 1 goto no_node
where npm >nul 2>nul
if errorlevel 1 goto no_node
for /f "delims=" %%v in ('node --version 2^>nul') do set "NODE_VERSION=%%v"
echo [ok] Node %NODE_VERSION%

if not exist "%ROOT%\frontend\node_modules" (
  echo [setup] Installing frontend dependencies with npm install ...
  pushd "%ROOT%\frontend"
  call npm install
  if errorlevel 1 (
    popd
    goto npm_fail
  )
  popd
)

rem ---------------------------------------------------------------- Backend
set "NEED_BACKEND=1"
call :check_url "%BACKEND_URL%/api/health"
if not errorlevel 1 set "NEED_BACKEND=0"

if "%NEED_BACKEND%"=="0" goto backend_already_running
echo [start] Launching backend on %BACKEND_URL% ...
start "Clipper Backend" /D "%ROOT%\backend" cmd /k ""%PY%" -m uvicorn main:app --host 127.0.0.1 --port %BACKEND_PORT%"
goto backend_wait

:backend_already_running
echo [ok] Backend is already running at %BACKEND_URL%

:backend_wait
call :wait_url "%BACKEND_URL%/api/health" 90
if errorlevel 1 goto backend_fail
echo [ready] Backend API: %BACKEND_URL%/docs

rem ---------------------------------------------------------------- Frontend
set "NEED_FRONTEND=1"
call :check_url "%FRONTEND_URL%"
if not errorlevel 1 set "NEED_FRONTEND=0"
if "%NEED_FRONTEND%"=="0" (
  echo [ok] Frontend is already running at %FRONTEND_URL%
  goto frontend_ready
)

if "%DEV%"=="1" goto start_frontend_dev

if exist "%ROOT%\frontend\.next\BUILD_ID" goto start_frontend_prod
echo [setup] Building the frontend for production with npm run build ...
pushd "%ROOT%\frontend"
call npm run build
if errorlevel 1 (
  popd
  goto frontend_build_fail
)
popd

:start_frontend_prod
echo [start] Launching frontend on %FRONTEND_URL% ...
start "Clipper Frontend" /D "%ROOT%\frontend" cmd /k "npm run start"
goto wait_frontend

:start_frontend_dev
echo [start] Launching frontend dev server on %FRONTEND_URL% ...
start "Clipper Frontend" /D "%ROOT%\frontend" cmd /k "npm run dev"

:wait_frontend
call :wait_url "%FRONTEND_URL%" 120
if errorlevel 1 goto frontend_fail

:frontend_ready
echo.
echo ============================================================
echo  Clipper_Aplication is running.
echo    App:       %FRONTEND_URL%
echo    API docs:  %BACKEND_URL%/docs
echo  Close the "Clipper Backend" / "Clipper Frontend" windows to stop.
echo ============================================================
echo.

if "%OPEN_BROWSER%"=="1" (
  echo [open] Opening %FRONTEND_URL% in your browser ...
  start "" "%FRONTEND_URL%"
)

rem Keep the window open when the script was double-clicked from Explorer.
echo %cmdcmdline% | find /i "/c" >nul 2>nul
if not errorlevel 1 (
  echo Press any key to close this launcher window ^(the servers keep running^).
  pause >nul
)
exit /b 0

rem ---------------------------------------------------------------- failures
:no_node
echo [error] Node.js was not found on PATH.
echo         Install Node.js 20 LTS or newer from https://nodejs.org/ and run start.bat again.
goto fail

:npm_fail
echo [error] npm install failed in the frontend folder. Check the output above.
goto fail

:frontend_build_fail
echo [error] npm run build failed. Run "npm run build" inside frontend to see the details.
goto fail

:backend_fail
echo.
echo [error] The backend did not become healthy at %BACKEND_URL%/api/health.
echo         Check the "Clipper Backend" window for errors and make sure port %BACKEND_PORT% is free.
goto fail

:frontend_fail
echo.
echo [error] The frontend did not respond at %FRONTEND_URL%.
echo         Check the "Clipper Frontend" window for errors and make sure port %FRONTEND_PORT% is free.
goto fail

:fail
echo.
echo Startup failed. Fix the issue above and run start.bat again.
echo %cmdcmdline% | find /i "/c" >nul 2>nul
if not errorlevel 1 pause
exit /b 1

rem ---------------------------------------------------------------- helpers
:check_url
rem Returns 0 when the URL answers with a non-error HTTP status.
where curl >nul 2>nul
if errorlevel 1 goto check_url_powershell
curl.exe -fsS -o NUL --max-time 3 "%~1" >nul 2>nul
exit /b %errorlevel%

:check_url_powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri '%~1'; if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>nul
exit /b %errorlevel%

:wait_url
rem wait_url <url> <seconds>
set "WAIT_URL=%~1"
set /a WAIT_TRIES=%~2
:wait_url_loop
call :check_url "%WAIT_URL%"
if not errorlevel 1 exit /b 0
set /a WAIT_TRIES-=1
if %WAIT_TRIES% leq 0 exit /b 1
ping -n 2 127.0.0.1 >nul
goto wait_url_loop
