@echo off
rem Every utility in Docker behind Zoraxy: Editor Studio, skins_api, the Discord
rem bridge and the web translation editor.
rem
rem   run_docker_stack.bat              start everything (images are built on the first run)
rem   run_docker_stack.bat stop         stop stack containers (data and user services are kept)
rem   run_docker_stack.bat restart      reconcile containers (preserve Zoraxy UI edits)
rem   run_docker_stack.bat update       git pull, pull images, rebuild and restart
rem   run_docker_stack.bat status       show the containers
rem   run_docker_stack.bat logs         follow the logs
rem   run_docker_stack.bat doctor       check the stack and show the URLs
rem
rem Settings: .env next to docker-compose.yml (created from .env.example on the
rem first run). Every setting is described in .env.example and DOCKER.md.
setlocal EnableExtensions

rem Keep the window open when the file was opened with a double click.
set "PAUSE_ON_EXIT="
echo "%cmdcmdline%" | find /i "%~nx0" >nul 2>nul && set "PAUSE_ON_EXIT=1"

rem The containers print UTF-8 (init-db.php writes Russian text).
chcp 65001 >nul 2>nul

set "EXIT_CODE=0"
pushd "%~dp0"
if errorlevel 1 (
    echo [docker] ERROR: cannot open the directory of this file.
    set "EXIT_CODE=1"
    goto :done
)
set "PUSHED=1"

set "ACTION=%~1"
if not defined ACTION set "ACTION=start"

if /i "%ACTION%"=="start" goto :start
if /i "%ACTION%"=="up" goto :start
if /i "%ACTION%"=="stop" goto :stop
if /i "%ACTION%"=="down" goto :stop
if /i "%ACTION%"=="restart" goto :restart
if /i "%ACTION%"=="update" goto :update
if /i "%ACTION%"=="status" goto :status
if /i "%ACTION%"=="ps" goto :status
if /i "%ACTION%"=="logs" goto :logs
if /i "%ACTION%"=="doctor" goto :doctor
if /i "%ACTION%"=="help" goto :help
if /i "%ACTION%"=="-h" goto :help
if /i "%ACTION%"=="--help" goto :help

echo [docker] ERROR: unknown action "%ACTION%".
echo.
call :usage
set "EXIT_CODE=1"
goto :done

:help
call :usage
goto :done

:start
call :require_docker
if errorlevel 1 goto :fail

if not exist ".env" (
    copy /y ".env.example" ".env" >nul
    echo [docker] created .env from .env.example
)
if not exist "tools\discord\bridge.cfg" (
    copy /y "tools\discord\bridge.cfg.example" "tools\discord\bridge.cfg" >nul
    echo [docker] created tools\discord\bridge.cfg from bridge.cfg.example
)

rem Directories mounted from the host (paths relative to this file).
call :read_env MAPS_DIR ./maps
call :read_env MAPRES_DIR ./data/mapres
call :read_env TRANSLATION_ROOT ./server_lang
call :mkdir_if_missing "%MAPS_DIR%" "the studio will not see the maps"
call :mkdir_if_missing "%MAPRES_DIR%" "the studio will not see the textures"
call :mkdir_if_missing "%TRANSLATION_ROOT%" "the translation editor will not see the files"

rem Zoraxy creates its default route if absent and preserves user UI edits.
echo [docker] starting the containers (the first run builds the images and can take a few minutes)...
docker compose up -d --build --wait
if errorlevel 1 goto :start_failed

call :read_env BIND_ADDRESS 0.0.0.0
call :read_env ZORAXY_HTTP_PORT 80
call :read_env ZORAXY_HTTPS_PORT 443
call :read_env ZORAXY_ADMIN_PORT 8000
set "BRIDGE_STATE=idle - no bot token in tools\discord\bridge.cfg or .env"
findstr /r /c:"^[ ]*token[ ]*=[ ]*[^ ]" "tools\discord\bridge.cfg" >nul 2>nul && set "BRIDGE_STATE=running - bot token found (see: docker compose logs -f discord-bridge)"
findstr /r /c:"^DISCORD_BOT_TOKEN=." ".env" >nul 2>nul && set "BRIDGE_STATE=running - bot token found (see: docker compose logs -f discord-bridge)"

set "URL_HOST=%BIND_ADDRESS%"
if /i "%URL_HOST%"=="127.0.0.1" set "URL_HOST=localhost"
if /i "%URL_HOST%"=="0.0.0.0" set "URL_HOST=localhost"
if /i "%URL_HOST%"=="::" set "URL_HOST=localhost"
if "%URL_HOST%"=="::1" set "URL_HOST=[::1]"
set "URL_SUFFIX="
if not "%ZORAXY_HTTP_PORT%"=="80" set "URL_SUFFIX=:%ZORAXY_HTTP_PORT%"
set "GATEWAY_URL=http://%URL_HOST%%URL_SUFFIX%/"

set "GATEWAY_HTTPS_URL=https://%URL_HOST%/"
if not "%ZORAXY_HTTPS_PORT%"=="443" set "GATEWAY_HTTPS_URL=https://%URL_HOST%:%ZORAXY_HTTPS_PORT%/"
echo.
echo [docker] Web gateway:           %GATEWAY_URL%
echo [docker] Web gateway (HTTPS):   %GATEWAY_HTTPS_URL%
echo [docker] Editor Studio:         %GATEWAY_URL%studio/
echo [docker] Translation editor:   %GATEWAY_URL%translations/
echo [docker] skins_api:             %GATEWAY_URL%skins-api/health
echo [docker] Zoraxy administration: http://127.0.0.1:%ZORAXY_ADMIN_PORT%/
echo [docker] Discord bridge:       %BRIDGE_STATE%
echo.
echo [docker] Editor Studio log (the administrator password is printed on the first start):
docker compose logs --tail=15 editor-studio

if not defined NO_BROWSER start "" "%GATEWAY_URL%"
goto :done

:stop
call :require_docker
if errorlevel 1 goto :fail
docker compose down
if errorlevel 1 goto :fail
goto :done

:restart
call :require_docker
if errorlevel 1 goto :fail
rem Do not remove orphan containers for user-added services.
docker compose up -d --wait
if errorlevel 1 goto :start_failed
echo [docker] containers recreated.
goto :done

:update
call :require_docker
if errorlevel 1 goto :fail
where git >nul 2>nul
if errorlevel 1 (
    echo [docker] WARNING: git not found: skipping the repository update.
) else (
    git rev-parse --is-inside-work-tree >nul 2>nul
    if errorlevel 1 (
        echo [docker] WARNING: not a Git checkout: skipping the repository update.
    ) else (
        git pull --ff-only
        if errorlevel 1 goto :fail
    )
)
echo [docker] pulling registry images...
docker compose pull zoraxy
if errorlevel 1 goto :fail
docker compose build --parallel
if errorlevel 1 goto :fail
rem Do not remove orphan containers for user-added services.
docker compose up -d --wait
if errorlevel 1 goto :start_failed
echo [docker] update completed.
goto :done

:status
call :require_docker
if errorlevel 1 goto :fail
docker compose ps
if errorlevel 1 goto :fail
goto :done

:logs
call :require_docker
if errorlevel 1 goto :fail
docker compose logs -f --tail=200
if errorlevel 1 goto :fail
goto :done

:doctor
call :require_docker
if errorlevel 1 goto :fail
docker compose config -q
if errorlevel 1 echo [docker] ERROR: docker-compose.yml or .env is invalid.
docker compose ps
echo.
echo [docker] Public paths: /  /studio/  /translations/  /skins-api/health
goto :done

:start_failed
echo [docker] ERROR: the containers did not start. Check that the Zoraxy port is free.
echo [docker] The state of the containers and the last lines of their logs:
docker compose ps -a
docker compose logs --tail=40
goto :fail

:require_docker
where docker >nul 2>nul
if errorlevel 1 (
    echo [docker] ERROR: docker not found. Install Docker Desktop: https://docs.docker.com/desktop/install/windows-install/
    exit /b 1
)
docker info >nul 2>nul
if errorlevel 1 (
    echo [docker] ERROR: Docker is not running. Start Docker Desktop and run this file again.
    exit /b 1
)
docker compose version >nul 2>nul
if errorlevel 1 (
    echo [docker] ERROR: "docker compose" (Compose v2) not found. Update Docker Desktop.
    exit /b 1
)
exit /b 0

rem Creates a mounted host directory; a missing one is a warning, not a failure.
:mkdir_if_missing
if not exist "%~1" (
    mkdir "%~1" 2>nul
    if errorlevel 1 (
        echo [docker] WARNING: cannot create "%~1": %~2
    ) else (
        echo [docker] created "%~1"
    )
)
exit /b 0

:usage
echo Usage: run_docker_stack.bat [action]
echo.
echo   start (default)   build the images if needed and start every container
echo   stop              stop stack containers (data and user services are kept)
echo   restart           reconcile containers (preserve Zoraxy UI edits)
echo   update            git pull, pull registry images, rebuild and restart
echo   status            show the containers
echo   logs              follow the logs of every container
echo   doctor            check the configuration and show the container state
echo.
echo Settings: .env next to docker-compose.yml (see .env.example and DOCKER.md).
exit /b 0

rem Usage: call :read_env NAME [DEFAULT]
rem Sets NAME to the value of the NAME=value line of .env (the last one wins), or
rem to DEFAULT when there is none. A comment (" # ..."), quotes and spaces around
rem the value are removed. The value must not contain "!" (ports and paths).
:read_env
setlocal EnableDelayedExpansion
set "V="
set "PREFIX=%~1="
for /f "usebackq delims=" %%L in (".env") do (
    set "LINE=%%L"
    if not "!LINE!"=="!LINE:%PREFIX%!" (
        set "REST=!LINE:*%PREFIX%=!"
        if "!LINE!"=="!PREFIX!!REST!" set "V=!REST!"
    )
)
if not defined V set "V=%~2"
if not defined V goto :read_env_end
if not "!V:#=!"=="!V!" call :read_env_comment
:read_env_ltrim
if "!V:~0,1!"==" " set "V=!V:~1!" & goto :read_env_ltrim
:read_env_rtrim
if "!V:~-1!"==" " set "V=!V:~0,-1!" & goto :read_env_rtrim
set "V=!V:"=!"
:read_env_end
endlocal & set "%~1=%V%"
exit /b 0

rem Usage: call :read_env_comment   (V = value, may contain " # comment")
:read_env_comment
set "T=!V!"
set "KEEP="
:read_env_comment_loop
if "!T:~0,2!"==" #" goto :read_env_comment_end
if "!T:~0,1!"=="" goto :read_env_comment_end
set "KEEP=!KEEP!!T:~0,1!"
set "T=!T:~1!"
goto :read_env_comment_loop
:read_env_comment_end
set "V=!KEEP!"
exit /b 0

:fail
set "EXIT_CODE=1"

:done
if defined PUSHED popd
if defined PAUSE_ON_EXIT pause
exit /b %EXIT_CODE%
