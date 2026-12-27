#!/usr/bin/env bash
# Command-line interface, interactive menu and entry point.
# Sourced by tools.sh; this file is not a standalone command.

print_usage() {
    cat <<EOF2
Usage: $0 [command]

Setup:
  install                 install/repair, build and start (preserve app and Zoraxy data)
  prepare                 create configuration and directories without starting

Stack:
  start | stop | restart | status | logs [service...]
  build                   rebuild the images and restart
  zoraxy                  reconcile the gateway and restore missing managed Studio routes
  update                  update the sources and the images, then restart

Checks:
  doctor                  diagnose the installation
  test                    offline tests and health checks
  urls | config           URLs, paths and settings

Discord bridge (no web page: it connects outwards only):
  bridge                  container, config, token and the last log lines

File sync (mirrors folders to the game servers, runs as a service):
  file-sync install       install the utility, enable its autostart and start it
  file-sync status        configuration, autostart state and the last pass
  file-sync doctor        check this host, the folders and every server

Zoraxy management UI (127.0.0.1:8000, loopback or SSH tunnel):
  zoraxy-admin            is there an administrator account yet, and where to sign in
  zoraxy-admin-reset      forget the password: drop the accounts, create a new one

Other:
  compose <args...>       run Docker Compose directly
  uninstall               stop containers and remove autostart (data is kept)
  --no-systemd            use plain Compose without an autostart unit

Without a command: interactive menu on a terminal, install in automation.
EOF2
}

handle_cli() {
    local command="${1:-menu}"
    shift || true

    case "$command" in
        menu)       main_menu ;;
        config)     show_config_summary ;;
        install)    install_tools ;;
        prepare|setup) prepare_tools_stack ;;
        start|up)   start_tools ;;
        compose-up) compose_up_core ;;
        compose-down) require_docker; compose_tools down ;;
        stop|down)  stop_tools ;;
        restart)    restart_tools ;;
        toggle)     toggle_tools ;;
        status|ps)  status_tools ;;
        urls)       show_tools_urls ;;
        zoraxy)     restart_zoraxy ;;
        zoraxy-admin) zoraxy_admin_report ;;
        zoraxy-admin-reset) zoraxy_admin_reset ;;
        bridge|discord) bridge_status ;;
        file-sync|filesync)
            case "${1:-status}" in
                install|setup|enable) quick_install_file_sync ;;
                status|ps|"") file_sync_status ;;
                doctor|check)
                    ( cd "${FILE_SYNC_BIN%/*}" &&
                        SYNC_CONFIG="$FILE_SYNC_CONFIG" ./file-sync doctor ) ;;
                *) die "Usage: $0 file-sync [install|status|doctor]" ;;
            esac
            ;;
        logs)       logs_tools "$@" ;;
        build)      rebuild_and_restart_tools ;;
        update)     update_tools ;;
        test|tests) run_tools_tests ;;
        doctor|check) tools_doctor ;;
        uninstall)  uninstall_tools ;;
        compose)    require_docker; compose_tools "$@" ;;
        help|-h|--help) print_usage ;;
        *)          print_usage >&2; die "Unknown command: $command" ;;
    esac
}

main_menu() {
    while true; do
        print_header "WEB TOOLS"

        echo "--- Stack ---"
        echo " 1. Install / repair (autostart + build + start)"
        echo " 2. Update from GitHub"
        echo " 3. Start"
        echo " 4. Stop"
        echo " 5. Restart"
        echo " 6. Status"
        echo " 7. Logs"
        echo " 8. URLs"
        echo " 9. Rebuild and restart"

        echo "--- Checks ---"
        echo "10. Run tests"
        echo "11. Doctor"
        echo "12. Configuration"

        echo "--- Discord bridge (no web page) ---"
        echo "13. Bridge: container, config, token, last log lines"

        echo "--- Zoraxy management UI (127.0.0.1:8000) ---"
        echo "14. Administrator: state and where to sign in"
        echo "15. Reset the administrator (forgot the password)"

        echo "--- File sync (folders → game servers, autostart) ---"
        echo "16. Install and enable the autostart"
        echo "17. State: configuration, autostart, servers"

        echo "--- Other ---"
        echo "18. Uninstall (data is kept)"
        echo " 0. Exit"

        local choice=""
        read -r -p "Choose an action: " choice || choice=""

        case "$choice" in
            1) install_tools || true ;;
            2) update_tools || true ;;
            3) start_tools || true ;;
            4) stop_tools || true ;;
            5) restart_tools || true ;;
            6) status_tools || true ;;
            7) logs_tools || true ;;
            8) show_tools_urls ;;
            9) rebuild_and_restart_tools || true ;;
            10) run_tools_tests || true ;;
            11) tools_doctor || true ;;
            12) show_config_summary ;;
            13) bridge_status || true ;;
            14) zoraxy_admin_report ;;
            15) zoraxy_admin_reset || true ;;
            16) quick_install_file_sync || true ;;
            17) file_sync_status || true ;;
            18) uninstall_tools || true ;;
            0) echo "Goodbye."; break ;;
            "") warn "No input."; break ;;
            *) warn "Invalid choice: $choice" ;;
        esac
    done
}

main() {
    # --no-systemd / --systemd may appear anywhere in the arguments.
    local args=()
    local arg
    for arg in "$@"; do
        case "$arg" in
            --no-systemd) TOOLS_NO_SYSTEMD=1 ;;
            --systemd) TOOLS_NO_SYSTEMD=0 ;;
            *) args+=("$arg") ;;
        esac
    done

    local command="${args[0]:-}"
    if [[ -z "$command" ]]; then
        if [[ -t 0 ]]; then
            command="menu"
        else
            # One-action launch (fresh server, cron, automation).
            command="install"
        fi
        args=("$command")
    fi

    case "$command" in
        help|-h|--help)
            print_usage
            exit 0
            ;;
    esac

    check_dependencies "$command"
    check_optional_dependencies

    # doctor and config must work even on a broken checkout: they report.
    case "$command" in
        config|doctor|urls) ;;
        *) validate_config ;;
    esac

    validate_boolean_flag "INSTALL_DOCKER" "$INSTALL_DOCKER"
    validate_boolean_flag "TOOLS_NO_SYSTEMD" "$TOOLS_NO_SYSTEMD"
    validate_boolean_flag "SKIP_GIT_PULL" "$SKIP_GIT_PULL"

    handle_cli "${args[@]}"
}
