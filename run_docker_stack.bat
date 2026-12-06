@echo off
rem Every utility in Docker behind Zoraxy: Editor Studio, skins_api, the Discord
rem bridge and the web translation editor.
rem
rem   run_docker_stack.bat              start everything (images are built on the first run)
rem   run_docker_stack.bat stop         stop stack containers (data and user services are kept)
rem   run_docker_stack.bat restart      reconcile containers (preserve Zoraxy UI edits)
rem   run_docker_stack.bat update       update the clean code clone, rebuild and restart
rem   run_docker_stack.bat status       show the containers
rem   run_docker_stack.bat logs         follow the logs
rem   run_docker_stack.bat doctor       check the stack and show the URLs
rem   run_docker_stack.bat compose ... run Compose with the configured data root
rem
rem Code lives in a clean clone under %LOCALAPPDATA%; persistent config/data stay
rem in TOOLS_DATA_DIR (defaults to this folder). Set TOOLS_DATA_DIR to override.
rem Every setting is described in .env.example and DOCKER.md.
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
set "TOOLS_LAUNCH_DIR=%CD%"
set "TOOLS_DATA_DIR_OVERRIDE=%TOOLS_DATA_DIR%"
if not defined TOOLS_CODE_DIR set "TOOLS_CODE_DIR=%LOCALAPPDATA%\Teeworlds-MRPG-0.6-Web\code"
for %%I in ("%TOOLS_CODE_DIR%") do set "TOOLS_CODE_DIR=%%~fI"

set "ACTION=%~1"
if not defined ACTION set "ACTION=start"

if /i "%ACTION%"=="help" goto :help
if /i "%ACTION%"=="-h" goto :help
if /i "%ACTION%"=="--help" goto :help
set "KNOWN_ACTION="
for %%A in (start up stop down restart update status ps logs doctor compose) do if /i "%ACTION%"=="%%A" set "KNOWN_ACTION=1"
if not defined KNOWN_ACTION goto :unknown_action

call :bootstrap_code
if errorlevel 1 goto :fail
if "%BOOTSTRAP_REDIRECT%"=="1" goto :run_clean_wrapper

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
if /i "%ACTION%"=="compose" goto :compose_passthrough

:unknown_action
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

if not exist "%TOOLS_ENV_FILE%" (
    if not exist "%TOOLS_CODE_DIR%\.env.example" (
        echo [docker] ERROR: .env.example is missing from the clean code checkout.
        goto :fail
    )
    copy /y "%TOOLS_CODE_DIR%\.env.example" "%TOOLS_ENV_FILE%" >nul
    if errorlevel 1 (
        echo [docker] ERROR: could not create the data-root .env from .env.example.
        goto :fail
    )
    echo [docker] created %TOOLS_ENV_FILE% from .env.example
)
if not exist "%BRIDGE_CFG_PATH%" (
    if not exist "%TOOLS_CODE_DIR%\tools\discord\bridge.cfg.example" (
        echo [docker] ERROR: bridge.cfg.example is missing from the clean code checkout.
        goto :fail
    )
    for %%I in ("%BRIDGE_CFG_PATH%") do if not exist "%%~dpI" mkdir "%%~dpI" >nul 2>nul
    if errorlevel 1 (
        echo [docker] ERROR: could not create the bridge config directory.
        goto :fail
    )
    copy /y "%TOOLS_CODE_DIR%\tools\discord\bridge.cfg.example" "%BRIDGE_CFG_PATH%" >nul
    if errorlevel 1 (
        echo [docker] ERROR: could not create the data-root bridge.cfg from its example.
        goto :fail
    )
    echo [docker] created %BRIDGE_CFG_PATH% from bridge.cfg.example
)

rem Relative bind paths in .env are resolved under TOOLS_DATA_DIR, like Linux Compose.
call :read_env MAPS_DIR ./maps
call :read_env MAPRES_DIR ./data/mapres
call :read_env TRANSLATION_ROOT ./server_lang
call :mkdir_data_if_missing "%MAPS_DIR%" "the studio will not see the maps"
if errorlevel 1 goto :fail
call :mkdir_data_if_missing "%MAPRES_DIR%" "the studio will not see the textures"
if errorlevel 1 goto :fail
call :mkdir_data_if_missing "%TRANSLATION_ROOT%" "the translation editor will not see the files"
if errorlevel 1 goto :fail

call :compose config -q
if errorlevel 1 (
    echo [docker] ERROR: docker-compose.yml or the data-root .env is invalid; no containers were started.
    goto :fail
)

rem Snapshot current images so a failed build/recreate can restore the previous stack.
call :snapshot_images
if errorlevel 1 goto :fail

rem Zoraxy creates its default route if absent and preserves user UI edits.
echo [docker] starting the containers (the first run builds the images and can take a few minutes)...
call :compose up -d --build --wait
if errorlevel 1 goto :start_failed
call :clear_recovery

call :read_env BIND_ADDRESS 0.0.0.0
call :read_env ZORAXY_HTTP_PORT 80
call :read_env ZORAXY_HTTPS_PORT 443
call :read_env ZORAXY_ADMIN_PORT 8000
set "BRIDGE_STATE=idle - no bot token in the data-root bridge.cfg or .env"
findstr /r /c:"^[ ]*token[ ]*=[ ]*[^ ]" "%BRIDGE_CFG_PATH%" >nul 2>nul && set "BRIDGE_STATE=running - bot token found (see: run_docker_stack.bat compose logs -f discord-bridge)"
findstr /r /c:"^DISCORD_BOT_TOKEN=." "%TOOLS_ENV_FILE%" >nul 2>nul && set "BRIDGE_STATE=running - bot token found (see: run_docker_stack.bat compose logs -f discord-bridge)"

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
call :compose logs --tail=15 editor-studio

if not defined NO_BROWSER start "" "%GATEWAY_URL%"
goto :done

:stop
call :require_docker
if errorlevel 1 goto :fail
call :compose down
if errorlevel 1 (
    echo [docker] ERROR: the stack could not be stopped.
    goto :fail
)
goto :done

:restart
call :require_docker
if errorlevel 1 goto :fail
call :compose config -q
if errorlevel 1 (
    echo [docker] ERROR: docker-compose.yml or the data-root .env is invalid; no restart was attempted.
    goto :fail
)
call :snapshot_images
if errorlevel 1 goto :fail
rem Do not remove orphan containers for user-added services.
call :compose up -d --wait
if errorlevel 1 goto :start_failed
call :clear_recovery
echo [docker] containers reconciled.
goto :done

:update
call :require_docker
if errorlevel 1 goto :fail

rem Never let an ordinary update reapply .env values to saved Studio settings.
if not defined EDITOR_STUDIO_SYNC_CONFIG call :read_env EDITOR_STUDIO_SYNC_CONFIG 0
if /i "%EDITOR_STUDIO_SYNC_CONFIG%"=="1" (
    echo [docker] ERROR: update stopped: EDITOR_STUDIO_SYNC_CONFIG=1 would overwrite saved Editor Studio settings.
    echo [docker] Set it to 0 for updates; for an intentional sync use:
    echo [docker] run_docker_stack.bat compose exec -e EDITOR_STUDIO_SYNC_CONFIG=1 editor-studio editor-studio-init
    goto :fail
)

call :compose config -q
if errorlevel 1 (
    echo [docker] ERROR: invalid Compose/data-root .env configuration; no update was attempted.
    goto :fail
)
set "UPDATE_OLD_REV="
set "UPDATE_GIT_CHECKOUT="
set "GIT_STATUS_FILE=%TEMP%\teeworlds-tools-git-status-%RANDOM%-%RANDOM%.tmp"
where git >nul 2>nul
if errorlevel 1 goto :update_no_git
git rev-parse --is-inside-work-tree >nul 2>nul
if errorlevel 1 goto :update_not_checkout

git status --porcelain --untracked-files=normal > "%GIT_STATUS_FILE%"
if errorlevel 1 (
    del /q "%GIT_STATUS_FILE%" >nul 2>nul
    echo [docker] ERROR: cannot check the Git worktree; refusing to update.
    goto :fail
)
for %%F in ("%GIT_STATUS_FILE%") do if %%~zF GTR 0 (
    del /q "%GIT_STATUS_FILE%" >nul 2>nul
    echo [docker] ERROR: local tracked or untracked changes are present; update refused.
    git status --short
    echo [docker] Commit/stash changes first, or update manually without pulling.
    goto :fail
)
del /q "%GIT_STATUS_FILE%" >nul 2>nul
for /f "delims=" %%H in ('git rev-parse --verify HEAD 2^>nul') do set "UPDATE_OLD_REV=%%H"
if not defined UPDATE_OLD_REV (
    echo [docker] ERROR: cannot record the current Git revision; refusing to update.
    goto :fail
)
set "UPDATE_GIT_CHECKOUT=1"
goto :update_snapshot

:update_no_git
echo [docker] WARNING: git not found: skipping the repository update.
goto :update_snapshot

:update_not_checkout
echo [docker] WARNING: not a Git checkout: skipping the repository update.

:update_snapshot
call :snapshot_images
if errorlevel 1 goto :fail
if defined UPDATE_GIT_CHECKOUT (
    git pull --ff-only
    if errorlevel 1 goto :update_git_failed
    call :compose config -q
    if errorlevel 1 goto :update_failed
)
echo [docker] pulling registry images...
call :compose pull zoraxy
if errorlevel 1 goto :update_failed
call :compose build --pull --parallel
if errorlevel 1 goto :update_failed
rem Compose recreates only changed services and retains named/bind-mounted data.
call :compose up -d --wait
if errorlevel 1 goto :update_failed
call :clear_recovery
echo [docker] update completed.
goto :done

:update_git_failed
echo [docker] ERROR: fast-forward update failed; no merge was attempted and no conflict was created.
set "UPDATE_CURRENT_REV="
for /f "delims=" %%H in ('git rev-parse --verify HEAD 2^>nul') do set "UPDATE_CURRENT_REV=%%H"
if "%UPDATE_CURRENT_REV%"=="%UPDATE_OLD_REV%" (
    call :clear_recovery
    goto :fail
)
goto :update_failed

:update_failed
echo [docker] ERROR: update failed; restoring the previous source and container images.
call :rollback_update
set "EXIT_CODE=1"
goto :done

:status
call :require_docker
if errorlevel 1 goto :fail
call :compose ps
if errorlevel 1 goto :fail
goto :done

:logs
call :require_docker
if errorlevel 1 goto :fail
call :compose logs -f --tail=200
if errorlevel 1 goto :fail
goto :done

:doctor
call :require_docker
if errorlevel 1 goto :fail
call :compose config -q
if errorlevel 1 (
    echo [docker] ERROR: docker-compose.yml or the data-root .env is invalid.
    goto :fail
)
call :compose ps
if errorlevel 1 goto :fail
echo.
echo [docker] Public paths: /  /studio/  /translations/  /skins-api/health
goto :done

:start_failed
echo [docker] ERROR: the containers did not start. Check that the Zoraxy port is free.
if defined RECOVERY_READY (
    echo [docker] restoring the previous image set and container state...
    call :rollback_stack
)
echo [docker] The state of the containers and the last lines of their logs:
call :compose ps -a
call :compose logs --tail=40
goto :fail

:snapshot_images
set "RECOVERY_READY="
set "STACK_HAD_CONTAINERS=0"
set "RECOVERY_ID=%RANDOM%-%RANDOM%"
set "SNAPSHOT_ERROR="
call :compose ps -a >nul 2>nul
if errorlevel 1 exit /b 1
for %%S in (zoraxy skins-api editor-studio web-translate-editor discord-bridge) do (
    call :snapshot_service %%S
    if errorlevel 1 goto :snapshot_images_failed
)
if defined SNAPSHOT_ERROR goto :snapshot_images_failed
set "RECOVERY_READY=1"
echo [docker] rollback snapshot ready (existing containers: %STACK_HAD_CONTAINERS%).
exit /b 0

:snapshot_images_failed
echo [docker] ERROR: could not snapshot every existing service image; update was not attempted.
call :clear_recovery
exit /b 1

:snapshot_service
for /f "tokens=1" %%C in ('docker compose --project-directory "%TOOLS_DATA_DIR%" --env-file "%TOOLS_ENV_FILE%" -f "%TOOLS_COMPOSE_FILE%" ps -a -q %~1 2^>nul') do if not defined OLD_REF_%~1 (
    set "SNAPSHOT_ERROR=1"
    for /f "tokens=1,* delims=;" %%I in ('docker inspect --format "{{.Image}};{{.Config.Image}}" %%C 2^>nul') do (
        docker image inspect "%%I" >nul 2>nul
        if errorlevel 1 (
            echo [docker] WARNING: the previous %~1 image is missing; snapshotting the existing container.
            docker commit --pause=true --change "ENV EDITOR_DB_PASSWORD=" --change "ENV DISCORD_BOT_TOKEN=" --message "Teeworlds tools rollback snapshot for %~1" "%%C" "teeworlds-tools/rollback-%RECOVERY_ID%-%~1:previous" >nul
            if errorlevel 1 exit /b 1
        ) else (
            docker image tag "%%I" "teeworlds-tools/rollback-%RECOVERY_ID%-%~1:previous" >nul 2>nul
            if errorlevel 1 exit /b 1
        )
        set "OLD_REF_%~1=%%J"
        set "BACKUP_%~1=teeworlds-tools/rollback-%RECOVERY_ID%-%~1:previous"
        set "STACK_HAD_CONTAINERS=1"
        set "SNAPSHOT_ERROR="
    )
)
if defined SNAPSHOT_ERROR exit /b 1
exit /b 0

:restore_images
set "RECOVERY_FAILED="
for %%S in (zoraxy skins-api editor-studio web-translate-editor discord-bridge) do if defined BACKUP_%%S call :restore_service %%S
if defined RECOVERY_FAILED exit /b 1
exit /b 0

:restore_service
set "IMAGE_REF="
set "BACKUP_TAG="
for /f "tokens=1,* delims==" %%A in ('set OLD_REF_%~1 2^>nul') do set "IMAGE_REF=%%B"
for /f "tokens=1,* delims==" %%A in ('set BACKUP_%~1 2^>nul') do set "BACKUP_TAG=%%B"
if not defined IMAGE_REF set "RECOVERY_FAILED=1"
if not defined BACKUP_TAG set "RECOVERY_FAILED=1"
echo %IMAGE_REF%| findstr /c:"@" >nul
if errorlevel 1 (
    docker image tag "%BACKUP_TAG%" "%IMAGE_REF%"
    if errorlevel 1 set "RECOVERY_FAILED=1"
)
exit /b 0

:rollback_stack
if not defined RECOVERY_READY exit /b 0
call :restore_images
if errorlevel 1 goto :rollback_stack_failed
if "%STACK_HAD_CONTAINERS%"=="1" (
    call :compose up -d --wait
    if errorlevel 1 goto :rollback_stack_failed
) else (
    call :compose down
    if errorlevel 1 goto :rollback_stack_failed
)
call :clear_recovery
echo [docker] previous container images/state restored; persistent data and volumes were kept.
exit /b 0

:rollback_stack_failed
echo [docker] WARNING: automatic container recovery was incomplete; snapshot tags are retained.
call :show_recovery_tags
exit /b 1

:rollback_update
set "ROLLBACK_SAFE=1"
if not defined UPDATE_GIT_CHECKOUT goto :rollback_reconcile
set "ROLLBACK_STATUS_FILE=%TEMP%\teeworlds-tools-rollback-status-%RANDOM%-%RANDOM%.tmp"
git status --porcelain --untracked-files=normal > "%ROLLBACK_STATUS_FILE%"
if errorlevel 1 set "ROLLBACK_SAFE=0"
for %%F in ("%ROLLBACK_STATUS_FILE%") do if %%~zF GTR 0 set "ROLLBACK_SAFE=0"
del /q "%ROLLBACK_STATUS_FILE%" >nul 2>nul
if "%ROLLBACK_SAFE%"=="0" goto :rollback_no_source_reset
set "UPDATE_CURRENT_REV="
for /f "delims=" %%H in ('git rev-parse --verify HEAD 2^>nul') do set "UPDATE_CURRENT_REV=%%H"
if not defined UPDATE_CURRENT_REV set "ROLLBACK_SAFE=0"
if "%ROLLBACK_SAFE%"=="0" goto :rollback_no_source_reset
if "%UPDATE_CURRENT_REV%"=="%UPDATE_OLD_REV%" goto :rollback_reconcile
git reset --hard "%UPDATE_OLD_REV%"
if errorlevel 1 set "ROLLBACK_SAFE=0"
if "%ROLLBACK_SAFE%"=="1" echo [docker] restored Git to the pre-update revision %UPDATE_OLD_REV%.
if "%ROLLBACK_SAFE%"=="0" goto :rollback_no_source_reset
goto :rollback_reconcile

:rollback_no_source_reset
echo [docker] WARNING: worktree changed during update; refusing to reset source files.

:rollback_reconcile
if "%ROLLBACK_SAFE%"=="1" goto :rollback_stack_only
call :restore_images
if errorlevel 1 echo [docker] WARNING: one or more image tags could not be restored.
echo [docker] service reconciliation was skipped to avoid combining mismatched source and images.
call :show_recovery_tags
exit /b 1

:rollback_stack_only
call :rollback_stack
if errorlevel 1 exit /b 1
exit /b 0

:clear_recovery
for %%S in (zoraxy skins-api editor-studio web-translate-editor discord-bridge) do call :remove_recovery_tag %%S
set "RECOVERY_READY="
set "STACK_HAD_CONTAINERS="
set "RECOVERY_ID="
set "SNAPSHOT_ERROR="
set "RECOVERY_FAILED="
set "UPDATE_OLD_REV="
set "UPDATE_GIT_CHECKOUT="
exit /b 0

:remove_recovery_tag
set "BACKUP_TAG="
for /f "tokens=1,* delims==" %%A in ('set BACKUP_%~1 2^>nul') do set "BACKUP_TAG=%%B"
if not defined BACKUP_TAG goto :remove_recovery_vars
docker image rm "%BACKUP_TAG%" >nul 2>nul
if errorlevel 1 echo [docker] WARNING: could not remove temporary tag %BACKUP_TAG%.
:remove_recovery_vars
set "BACKUP_%~1="
set "OLD_REF_%~1="
exit /b 0

:show_recovery_tags
echo [docker] retained recovery image tags:
for %%S in (zoraxy skins-api editor-studio web-translate-editor discord-bridge) do call :show_recovery_tag %%S
exit /b 0

:show_recovery_tag
set "BACKUP_TAG="
for /f "tokens=1,* delims==" %%A in ('set BACKUP_%~1 2^>nul') do set "BACKUP_TAG=%%B"
if defined BACKUP_TAG echo   %BACKUP_TAG%
exit /b 0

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
docker compose version --short >nul 2>nul
if errorlevel 1 (
    echo [docker] ERROR: "docker compose" (Compose v2) not found. Update Docker Desktop.
    exit /b 1
)
set "COMPOSE_VERSION="
for /f "delims=" %%V in ('docker compose version --short 2^>nul') do if not defined COMPOSE_VERSION set "COMPOSE_VERSION=%%V"
set "COMPOSE_VERSION=%COMPOSE_VERSION:v=%"
for /f "tokens=1,2 delims=." %%A in ("%COMPOSE_VERSION%") do (
    set "COMPOSE_MAJOR=%%A"
    set "COMPOSE_MINOR=%%B"
)
echo(%COMPOSE_MAJOR%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 goto :compose_version_old
echo(%COMPOSE_MINOR%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 goto :compose_version_old
if %COMPOSE_MAJOR% LSS 2 goto :compose_version_old
if %COMPOSE_MAJOR% EQU 2 if %COMPOSE_MINOR% LSS 20 goto :compose_version_old
exit /b 0

:compose_version_old
echo [docker] ERROR: Docker Compose 2.20 or newer is required for --wait and safe bind mounts (found "%COMPOSE_VERSION%").
exit /b 1

:bootstrap_code
set "BOOTSTRAP_REDIRECT=0"
set "TOOLS_REPO_URL="
for /f "delims=" %%U in ('git -C "%TOOLS_LAUNCH_DIR%" remote get-url origin 2^>nul') do if not defined TOOLS_REPO_URL set "TOOLS_REPO_URL=%%U"
if not defined TOOLS_REPO_URL set "TOOLS_REPO_URL=https://github.com/kurosio/Teeworlds-MRPG-0.6-Web.git"

if defined TOOLS_DATA_DIR_OVERRIDE (
    set "TOOLS_DATA_DIR=%TOOLS_DATA_DIR_OVERRIDE%"
) else (
    if /i "%TOOLS_LAUNCH_DIR%"=="%TOOLS_CODE_DIR%" (
        for /f "delims=" %%D in ('git -C "%TOOLS_CODE_DIR%" config --local --get tools.dataDir 2^>nul') do if not defined TOOLS_DATA_DIR set "TOOLS_DATA_DIR=%%D"
        if not defined TOOLS_DATA_DIR set "TOOLS_DATA_DIR=%LOCALAPPDATA%\Teeworlds-MRPG-0.6-Web\data"
    ) else (
        set "TOOLS_DATA_DIR=%TOOLS_LAUNCH_DIR%"
    )
)
if not exist "%TOOLS_DATA_DIR%\" (
    mkdir "%TOOLS_DATA_DIR%" >nul 2>nul
    if errorlevel 1 (
        echo [docker] ERROR: cannot create data directory "%TOOLS_DATA_DIR%".
        exit /b 1
    )
)
pushd "%TOOLS_DATA_DIR%" >nul 2>nul
if errorlevel 1 (
    echo [docker] ERROR: cannot open data directory "%TOOLS_DATA_DIR%".
    exit /b 1
)
set "TOOLS_DATA_DIR=%CD%"
popd >nul
set "WEB_TOOLS_DIR=%TOOLS_CODE_DIR%"
set "TOOLS_ENV_FILE=%TOOLS_DATA_DIR%\.env"
set "TOOLS_COMPOSE_FILE=%TOOLS_CODE_DIR%\docker-compose.yml"
set "BRIDGE_CFG_PATH=%TOOLS_DATA_DIR%\tools\discord\bridge.cfg"

if /i "%TOOLS_LAUNCH_DIR%"=="%TOOLS_CODE_DIR%" (
    if not exist "%TOOLS_CODE_DIR%\.git" exit /b 0
    goto :bootstrap_verify
)
if exist "%TOOLS_CODE_DIR%\.git" goto :bootstrap_verify
if exist "%TOOLS_CODE_DIR%\" (
    echo [docker] ERROR: code path is occupied by a non-Git directory: "%TOOLS_CODE_DIR%".
    exit /b 1
)
where git >nul 2>nul
if errorlevel 1 (
    echo [docker] ERROR: Git is required to create the clean code clone.
    exit /b 1
)
for %%I in ("%TOOLS_CODE_DIR%") do set "TOOLS_CODE_PARENT=%%~dpI"
if not exist "%TOOLS_CODE_PARENT%" mkdir "%TOOLS_CODE_PARENT%" >nul 2>nul
if errorlevel 1 (
    echo [docker] ERROR: cannot create code parent directory "%TOOLS_CODE_PARENT%".
    exit /b 1
)
echo [docker] creating clean code clone at "%TOOLS_CODE_DIR%"...
git clone -- "%TOOLS_REPO_URL%" "%TOOLS_CODE_DIR%"
if errorlevel 1 (
    echo [docker] ERROR: could not clone the clean code checkout.
    exit /b 1
)

:bootstrap_verify
set "CLEAN_ORIGIN="
for /f "delims=" %%U in ('git -C "%TOOLS_CODE_DIR%" remote get-url origin 2^>nul') do if not defined CLEAN_ORIGIN set "CLEAN_ORIGIN=%%U"
if not defined CLEAN_ORIGIN (
    echo [docker] ERROR: cannot verify Git origin for "%TOOLS_CODE_DIR%".
    exit /b 1
)
if /i not "%CLEAN_ORIGIN%"=="%TOOLS_REPO_URL%" (
    echo [docker] ERROR: clean code path has a different Git origin; refusing to use it.
    echo [docker] Expected: %TOOLS_REPO_URL%
    echo [docker] Found:    %CLEAN_ORIGIN%
    exit /b 1
)
set "STORED_DATA_DIR="
for /f "delims=" %%D in ('git -C "%TOOLS_CODE_DIR%" config --local --get tools.dataDir 2^>nul') do if not defined STORED_DATA_DIR set "STORED_DATA_DIR=%%D"
if not defined STORED_DATA_DIR (
    git -C "%TOOLS_CODE_DIR%" config --local tools.dataDir "%TOOLS_DATA_DIR%"
    if errorlevel 1 (
        echo [docker] ERROR: cannot store the persistent data path in the clean clone.
        exit /b 1
    )
)
if /i "%TOOLS_LAUNCH_DIR%"=="%TOOLS_CODE_DIR%" exit /b 0
set "BOOTSTRAP_REDIRECT=1"
exit /b 0

rem Create a mounted host directory before Compose (create_host_path is disabled).
:mkdir_if_missing
if not exist "%~1" (
    mkdir "%~1" 2>nul
    if errorlevel 1 (
        echo [docker] ERROR: cannot create "%~1": %~2
        exit /b 1
    )
    echo [docker] created "%~1"
)
exit /b 0

rem Run Compose from the clean code file with all bind/config paths rooted in TOOLS_DATA_DIR.
:compose
docker compose --project-directory "%TOOLS_DATA_DIR%" --env-file "%TOOLS_ENV_FILE%" -f "%TOOLS_COMPOSE_FILE%" %*
exit /b %ERRORLEVEL%

:compose_passthrough
call :require_docker
if errorlevel 1 goto :fail
call :compose %2 %3 %4 %5 %6 %7 %8 %9
set "EXIT_CODE=%ERRORLEVEL%"
goto :done

rem Resolve relative bind paths against TOOLS_DATA_DIR before creating host directories.
:mkdir_data_if_missing
setlocal EnableExtensions
set "DATA_PATH=%~1"
if "%DATA_PATH:~1,1%"==":" goto :mkdir_data_path_ready
if "%DATA_PATH:~0,2%"=="\\" goto :mkdir_data_path_ready
if "%DATA_PATH:~0,1%"=="/" goto :mkdir_data_path_ready
set "DATA_PATH=%TOOLS_DATA_DIR%\%DATA_PATH%"
:mkdir_data_path_ready
call :mkdir_if_missing "%DATA_PATH%" "%~2"
set "RESULT=%ERRORLEVEL%"
endlocal & exit /b %RESULT%

:usage
echo Usage: run_docker_stack.bat [action]
echo.
echo   start (default)   build the images if needed and start every container
echo   stop              stop stack containers (data and user services are kept)
echo   restart           reconcile containers (preserve Zoraxy UI edits)
echo   update            fast-forward the clean code clone, rebuild and restart
echo   status            show the containers
echo   logs              follow the logs of every container
echo   doctor            check the configuration and show the container state
echo   compose ARGS     run Docker Compose with the configured data root and .env
echo.
echo Settings: .env under TOOLS_DATA_DIR (see .env.example and DOCKER.md).
exit /b 0

rem Usage: call :read_env NAME [DEFAULT]
rem Sets NAME to the value of the NAME=value line of TOOLS_ENV_FILE (the last one wins), or
rem to DEFAULT when there is none. A comment (" # ..."), quotes and spaces around
rem the value are removed. The value must not contain "!" (ports and paths).
:read_env
setlocal EnableDelayedExpansion
set "V="
set "PREFIX=%~1="
for /f "usebackq delims=" %%L in ("%TOOLS_ENV_FILE%") do (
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

:run_clean_wrapper
set "PAUSE_ON_EXIT="
call "%TOOLS_CODE_DIR%\run_docker_stack.bat" %*
set "EXIT_CODE=%ERRORLEVEL%"
goto :done
