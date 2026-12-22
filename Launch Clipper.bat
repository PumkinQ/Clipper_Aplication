@echo off
setlocal EnableExtensions
title Clipper Aplication
cd /d "%~dp0"
set "ROOT=%CD%"
set "SILENT=0"

:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="--silent" set "SILENT=1"
if /i "%~1"=="--rebuild" set "REBUILD=1"
if /i "%~1"=="--help" goto usage
shift
goto parse_args

:usage
echo Usage: "Launch Clipper.bat" [--silent] [--rebuild]
echo.
echo   Launches the Clipper Aplication desktop app (Electron).
echo   Backend (FastAPI) and frontend (Next.js) start automatically.
echo.
echo   --silent    Do not pause on errors or show extra console output.
echo   --rebuild   Force rebuilding the standalone Next.js frontend.
echo.
echo For a fully windowless launch use "Launch Clipper.vbs" (or a desktop shortcut to it).
exit /b 0

:args_done
set "ELECTRON=%ROOT%\node_modules\electron\dist\electron.exe"

where node >nul 2>nul
if errorlevel 1 goto no_node

if exist "%ELECTRON%" goto deps_ok
if "%SILENT%"=="0" echo [setup] Installing desktop dependencies ^(Electron^) - first run only...
call npm install --no-audit --no-fund
if errorlevel 1 goto npm_failed
if exist "%ELECTRON%" goto deps_ok
if exist "%ROOT%\node_modules\electron\install.js" (
  if "%SILENT%"=="0" echo [setup] Downloading the Electron runtime...
  node "%ROOT%\node_modules\electron\install.js"
)
if not exist "%ELECTRON%" goto npm_failed

:deps_ok
if defined REBUILD goto build_frontend
if exist "%ROOT%\frontend\.next\standalone\server.js" goto launch

:build_frontend
if "%SILENT%"=="0" echo [setup] Building the Next.js interface - first run only...
pushd "%ROOT%\frontend"
if not exist "node_modules" (
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    popd
    goto build_failed
  )
)
call npm run build:standalone
if errorlevel 1 (
  popd
  goto build_failed
)
popd

:launch
if "%SILENT%"=="1" goto launch_hidden
rem The Electron app starts the Python backend and the UI server itself.
start "" "%ELECTRON%" "%ROOT%"
exit /b 0

:launch_hidden
start "" /B "%ELECTRON%" "%ROOT%" >nul 2>nul
exit /b 0

:no_node
echo [error] Node.js was not found on PATH.
echo         Install Node.js 20 LTS or newer from https://nodejs.org/ and run this launcher again.
goto fail

:npm_failed
echo [error] npm install failed in the repository root. Check your internet connection and try again.
goto fail

:build_failed
echo [error] Building the frontend failed. Run "npm run build:standalone" inside frontend to see why.
goto fail

:fail
if "%SILENT%"=="0" pause
exit /b 1
