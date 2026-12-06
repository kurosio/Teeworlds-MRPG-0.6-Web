#!/usr/bin/env bash
# Command-line interface, interactive menu and entry point.
# Sourced by tools.sh; this file is not a standalone command.

print_usage() {
    cat <<EOF2
Usage: $0 [command]

Setup:
  install                 install/repair, enable autostart and start
  prepare                 create configuration and provision routes without starting
  update                  update GitHub sources/images and restart

Stack:
  start | stop | restart | status | logs [service...]
  urls | doctor | test | config

Services:
  add NAME --image IMAGE --port PORT --path /prefix/
  remove NAME | services | zoraxy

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
        menu)
            main_menu
            ;;
        config)
            show_config_summary
            ;;
        install)
            install_tools
            ;;
        prepare|setup)
            prepare_tools_stack
            ;;
        start|up)
            start_tools
            ;;
        compose-up)
            # Internal systemd entry point: do not recurse through systemctl.
            compose_up_core
            ;;
        stop|down)
            stop_tools
            ;;
        restart)
            restart_tools
            ;;
        toggle)
            toggle_tools
            ;;
        status|ps)
            status_tools
            ;;
        urls)
            show_tools_urls
            ;;
        zoraxy)
            restart_zoraxy
            ;;
        services)
            manage_service "$@"
            ;;
        add)
            manage_service add "$@"
            ;;
        remove)
            manage_service remove "$@"
            ;;
        logs)
            logs_tools "$@"
            ;;
        build)
            rebuild_and_restart_tools
            ;;
        update)
            update_tools
            ;;
        test|tests)
            run_tools_tests
            ;;
        doctor|check)
            tools_doctor
            ;;
        uninstall)
            uninstall_tools
            ;;
        compose)
            require_docker
            compose_tools "$@"
            ;;
        help|-h|--help)
            print_usage
            ;;
        *)
            print_usage >&2
            die "Unknown command: $command"
            ;;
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

        echo "--- Services ---"
        echo " 9. List additional services"
        echo "10. Add a service"
        echo "11. Remove a service"
        echo "12. Reprovision Zoraxy routes"

        echo "--- Checks ---"
        echo "13. Run tests"
        echo "14. Doctor"
        echo "15. Configuration"

        echo "--- Other ---"
        echo "16. Uninstall (data is kept)"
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
            9) manage_service list || true ;;
            10)
                local service_name service_image service_port service_path
                read -r -p "Service name (for example my-app): " service_name || service_name=""
                read -r -p "Docker image: " service_image || service_image=""
                read -r -p "Container port: " service_port || service_port=""
                read -r -p "Public path (for example /my-app/): " service_path || service_path=""
                if [[ -n "$service_name" && -n "$service_image" && -n "$service_port" && -n "$service_path" ]]; then
                    manage_service add "$service_name" --image "$service_image" --port "$service_port" --path "$service_path" || true
                else
                    warn "All four values are required; nothing was changed."
                fi
                ;;
            11)
                local remove_name
                read -r -p "Managed service name to remove: " remove_name || remove_name=""
                [[ -z "$remove_name" ]] || manage_service remove "$remove_name" || true
                ;;
            12) restart_zoraxy || true ;;
            13) run_tools_tests || true ;;
            14) tools_doctor || true ;;
            15) show_config_summary ;;
            16) uninstall_tools || true ;;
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
            # One-action launch (fresh server, cron, automation): without a
            # terminal, bare "tools.sh" installs and starts everything.
            command="install"
        fi
        # handle_cli defaults to "menu" on empty arguments — pass the
        # derived command explicitly.
        args=("$command")
    fi

    case "$command" in
        help|-h|--help)
            print_usage
            exit 0
            ;;
    esac

    check_dependencies
    check_optional_dependencies

    # doctor and config must work even on a broken checkout: they report.
    case "$command" in
        config|doctor|urls) ;;
        *) validate_config ;;
    esac

    validate_boolean_flag "TOOLS_FIX_PERMISSIONS" "$TOOLS_FIX_PERMISSIONS"
    validate_boolean_flag "INSTALL_DOCKER" "$INSTALL_DOCKER"
    validate_boolean_flag "TOOLS_NO_SYSTEMD" "$TOOLS_NO_SYSTEMD"
    validate_boolean_flag "SKIP_GIT_PULL" "$SKIP_GIT_PULL"

    handle_cli "${args[@]}"
}

