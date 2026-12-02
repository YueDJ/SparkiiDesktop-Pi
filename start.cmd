@echo off
setlocal EnableExtensions

rem ===== Sparkii Desktop local launcher =====
rem Usage:
rem   start.cmd               install deps, build, then launch
rem   start.cmd --no-build    launch only (skip install and rebuild)

set "SKIP_BUILD=0"
if /I "%~1"=="--no-build" set "SKIP_BUILD=1"

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "APP_DIR=%ROOT%\apps\desktop"

rem ===== Build provenance =====
rem A real-device report ("the send button is still a blank grey disc") turned
rem out to be an old checkout: start.cmd happily built code that was 5 commits
rem behind origin/main, so the send-button fix (#87) was never in the bundle.
rem Never pull here (that would touch the user's working tree); print branch +
rem short SHA + how far behind the upstream is, so the startup log and any
rem screenshot can be matched to a concrete build.
cd /d "%ROOT%"
set "GIT_BRANCH="
set "GIT_HASH="
set "GIT_BEHIND="
set "GIT_TRACKED="
where git >nul 2>nul
if errorlevel 1 (
    echo [INFO] git is not on PATH; build provenance is unavailable.
    goto :provenance_done
)
for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "GIT_BRANCH=%%b"
for /f "delims=" %%h in ('git rev-parse --short HEAD 2^>nul') do set "GIT_HASH=%%h"
rem Behind-count uses the branch upstream when it exists, else origin/main.
for /f "delims=" %%c in ('git rev-list --count HEAD..@{u} 2^>nul') do (
    set "GIT_BEHIND=%%c"
    set "GIT_TRACKED=@{u}"
)
if not defined GIT_BEHIND (
    for /f "delims=" %%c in ('git rev-list --count HEAD..origin/main 2^>nul') do (
        set "GIT_BEHIND=%%c"
        set "GIT_TRACKED=origin/main"
    )
)
if not defined GIT_HASH goto :provenance_no_git
echo [INFO] Checkout: %ROOT%
echo [INFO] Source: %GIT_BRANCH% @ %GIT_HASH%
if not defined GIT_BEHIND goto :provenance_done
if "%GIT_BEHIND%"=="0" goto :provenance_done
rem Show the real upstream name instead of the literal @{u}.
if "%GIT_TRACKED%"=="@{u}" for /f "delims=" %%u in ('git rev-parse --abbrev-ref @{u} 2^>nul') do set "GIT_TRACKED=%%u"
echo.
echo [WARN] This checkout is %GIT_BEHIND% commit(s) behind %GIT_TRACKED%.
echo [WARN] Run "git pull" and start again, otherwise you are looking at old code.
echo [WARN] (Symptom on builds before #87: the tender-radar send button is a
echo [WARN]  blank grey disc with no arrow in light and dark mode.)
echo.
goto :provenance_done

:provenance_no_git
echo [INFO] Not a git checkout; build provenance is unavailable.

:provenance_done

rem Local builds must embed the release public key, otherwise every update
rem manifest fails signature verification (fail closed). The public key is not
rem secret; reuse the local release-key folder when the env var is not set.
if not defined SPARKII_RELEASE_KEYS_FILE (
    if exist "%USERPROFILE%\.sparkii-release-keys\public-key.json" (
        set "SPARKII_RELEASE_KEYS_FILE=%USERPROFILE%\.sparkii-release-keys\public-key.json"
    )
)

rem pnpm 9's update-notifier keeps the process alive after "Done" while it waits
rem for the registry; on a slow registry this looked like start.cmd hanging (~2 min).
rem Disable it for this launcher so pnpm install returns in ~1s.
set "npm_config_update_notifier=false"

rem Node fallback for this machine (used only if node is not already on PATH).
if not defined SPARKII_NODE_DIR set "SPARKII_NODE_DIR=%LOCALAPPDATA%\hermes\node"

where node >nul 2>nul
if errorlevel 1 (
    if exist "%SPARKII_NODE_DIR%\node.exe" (
        set "PATH=%SPARKII_NODE_DIR%;%PATH%"
    ) else (
        echo [ERROR] Node.js not found. Install Node.js v22 or newer and add it to PATH.
        goto :fail
    )
)

where pnpm >nul 2>nul
if errorlevel 1 (
    where corepack >nul 2>nul
    if not errorlevel 1 (
        echo [INFO] pnpm not found, enabling pnpm via corepack...
        call corepack enable
        call corepack prepare pnpm@9.15.0 --activate
    )
)
where pnpm >nul 2>nul
if errorlevel 1 (
    echo [INFO] pnpm not found, installing pnpm@9 once...
    call npm install -g pnpm@9
    if errorlevel 1 (
        echo [ERROR] Failed to install pnpm. Run "npm install -g pnpm@9" or "corepack enable" manually.
        goto :fail
    )
)

if "%SKIP_BUILD%"=="1" goto :launch

echo [0/3] Installing workspace dependencies...
cd /d "%ROOT%"
if errorlevel 1 (
    echo [ERROR] Cannot change to %ROOT%
    goto :fail
)
rem better-sqlite3@13 ships win32 prebuilds. Do not compile against host Node
rem (Node 24 + no Visual Studio would fail here on node-gyp rebuild).
call pnpm install
if errorlevel 1 (
    echo [ERROR] pnpm install failed. From the repo root run: pnpm install
    echo [ERROR] If the log mentions better-sqlite3 / node-gyp / Visual Studio, delete node_modules and retry. Local install uses the package prebuild.
    goto :fail
)
if not exist "%APP_DIR%\node_modules\electron\cli.js" (
    echo [WARN] Electron package files are incomplete after pnpm install.
    echo [INFO] Re-materializing workspace dependencies...
    call pnpm install --force --no-frozen-lockfile
    if errorlevel 1 (
        echo [ERROR] Failed to repair the incomplete Electron package.
        echo [ERROR] Run "pnpm install --force --no-frozen-lockfile" from the repo root.
        goto :fail
    )
)

cd /d "%APP_DIR%"
if errorlevel 1 (
    echo [ERROR] Cannot change to %APP_DIR%
    goto :fail
)
if not exist "node_modules\electron\cli.js" (
    echo [ERROR] Electron package is still incomplete: node_modules\electron\cli.js is missing.
    echo [ERROR] Delete node_modules and run start.cmd again.
    goto :fail
)

rem Electron 44 downloads its binary lazily on first require.
call node -e "require('electron')"
if errorlevel 1 (
    echo [ERROR] Electron runtime download failed.
    echo [ERROR] Check network/proxy settings, then run this from apps\desktop:
    echo [ERROR]   node -e "require('electron')"
    goto :fail
)

echo [1/3] Building renderer...
call pnpm build:renderer
if errorlevel 1 goto :fail

echo [2/3] Building main/preload/pi-runtime...
call pnpm build:main
if errorlevel 1 goto :fail

goto :start_electron

:launch
cd /d "%APP_DIR%"
if errorlevel 1 (
    echo [ERROR] Cannot change to %APP_DIR%
    goto :fail
)

:start_electron
if not exist "dist-electron\main\index.js" (
    echo [ERROR] Missing dist-electron\main\index.js. Run start.cmd without --no-build.
    goto :fail
)
if not exist "dist\index.html" (
    echo [ERROR] Missing dist\index.html. Run start.cmd without --no-build.
    goto :fail
)
echo [3/3] Starting Electron...
echo [INFO] This is an unpackaged development build. Automatic update checks only work
echo [INFO] in the packaged build: use start-packaged.cmd or an installed Sparkii.
call pnpm exec electron .
if errorlevel 1 goto :fail
exit /b 0

:fail
echo.
echo [ERROR] start.cmd stopped. Scroll up for the first [ERROR] or build output.
if /I not "%SPARKII_NO_PAUSE%"=="1" pause
exit /b 1
