@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title AtomKGraph Launcher

rem ============================================
rem  AtomKGraph launcher
rem  clean old processes then start server + web
rem  usage: double click, or run: start.bat nopause
rem ============================================

set "PROJECT_ROOT=%~dp0"
if "%PROJECT_ROOT:~-1%"=="\" set "PROJECT_ROOT=%PROJECT_ROOT:~0,-1%"

set "PNPM=D:\Install\nodejs\node_global\pnpm.cmd"
if not exist "%PNPM%" set "PNPM=pnpm"

set "PORT_SERVER=3939"
set "PORT_WEB=5173"

echo.
echo ============================================
echo   AtomKGraph Launcher
echo   Project: %PROJECT_ROOT%
echo   pnpm:    %PNPM%
echo ============================================
echo.

echo [1/3] Cleaning old processes on ports %PORT_SERVER% / %PORT_WEB% ...
set "KILLED=0"
for %%P in (%PORT_SERVER% %PORT_WEB%) do (
  for /f "tokens=5" %%A in ('netstat -ano ^| findstr ":%%P " ^| findstr "LISTENING"') do (
    echo   port %%P held by PID %%A, killing ...
    taskkill /F /PID %%A >nul 2>&1
    set "KILLED=1"
  )
)
if "!KILLED!"=="0" echo   no process found on those ports.
echo   clean done.
echo.

echo [2/3] Starting server (port %PORT_SERVER%) ...
start "AtomKGraph Server" /D "%PROJECT_ROOT%" cmd /k ""%PNPM%" --filter @atomkgraph/server dev"

echo [3/3] Starting web (port %PORT_WEB%) ...
start "AtomKGraph Web" /D "%PROJECT_ROOT%" cmd /k ""%PNPM%" --filter @atomkgraph/web dev"

echo.
echo ============================================
echo   started
echo   server: http://127.0.0.1:%PORT_SERVER%
echo   web:    http://localhost:%PORT_WEB%
echo ============================================
echo Note: services run in separate windows; close them to stop.
echo.

endlocal
if /i not "%~1"=="nopause" pause
