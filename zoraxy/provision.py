#!/usr/bin/env python3
"""Provision the supported Zoraxy file-format routes for this web stack.

Zoraxy has no stable public API for writing proxy rules. Its supported,
repeatable automation path is the JSON files in conf/proxy followed by a
restart. --config-dir is the persistent /opt/zoraxy/config mount. This helper
only manages the two files identified by MARKER; other hosts and user-created
Zoraxy routes are left alone.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

MARKER = "managed-by-teeworlds-tools"
ROOT_FILE = "root.config"
HOST_FILE = "web-tools.local.config"
HOSTNAME = "web-tools.local"
STATIC_UPSTREAM = "127.0.0.1:5487"
HTTP_LISTENER = ":80"


class ProvisionError(RuntimeError):
    pass


def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = re.split(r"\s+#", value.strip(), maxsplit=1)[0].strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key.strip()] = value
    return values


def setting(env: dict[str, str], key: str, default: str) -> str:
    return env.get(key) or os.environ.get(key) or default


def validate_upstream(value: str, label: str) -> str:
    value = value.strip().rstrip("/")
    if not value:
        raise ProvisionError(f"{label} must not be empty")
    try:
        # urlsplit("editor-studio:80") treats the hostname as a URI scheme;
        # adding // makes host:port parse as an authority without allowing a
        # real scheme in the configured value.
        parsed = urlsplit("//" + value)
        port = parsed.port
    except ValueError as exc:
        raise ProvisionError(f"{label} is invalid: {exc}") from exc
    if not parsed.hostname or parsed.path not in ("", "/"):
        raise ProvisionError(f"{label} must be host:port (for example editor-studio:80), got {value!r}")
    if parsed.query or parsed.fragment:
        raise ProvisionError(f"{label} must not contain a query string or fragment")
    if port is None or not 1 <= port <= 65535:
        raise ProvisionError(f"{label} must include a port between 1 and 65535, got {value!r}")
    if parsed.username is not None or parsed.password is not None:
        raise ProvisionError(f"{label} must not contain credentials")
    hostname = parsed.hostname
    try:
        ipaddress.ip_address(hostname)
    except ValueError:
        dns_name = hostname[:-1] if hostname.endswith(".") else hostname
        label = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
        if len(dns_name) > 253 or re.fullmatch(rf"(?:{label}\.)*{label}", dns_name) is None:
            raise ProvisionError(f"{label} must be a valid hostname or IP address, got {value!r}")
    if ":" in hostname:
        hostname = f"[{hostname}]"
    return f"{hostname}:{port}"


def load_existing(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ProvisionError(f"Cannot read existing Zoraxy rule {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise ProvisionError(f"Existing Zoraxy rule {path} is not a JSON object")
    return value


def managed_matches(existing: dict | None, domain: str) -> bool:
    if not existing:
        return False
    tags = existing.get("Tags")
    if not isinstance(tags, list) or MARKER not in tags:
        return False
    if existing.get("RootOrMatchingDomain") != domain:
        return False
    return existing.get("ProxyType") == (0 if domain == "/" else 1)


def proxy_rule(proxy_type: int, domain: str, upstream: str, vdirs: list[dict]) -> dict:
    return {
        "ProxyType": proxy_type,
        "RootOrMatchingDomain": domain,
        "MatchingDomainAlias": [],
        "ActiveOrigins": [{
            "OriginIpOrDomain": upstream,
            "RequireTLS": False,
            "SkipCertValidations": False,
            "SkipWebSocketOriginCheck": False,
            "Weight": 1,
        }],
        "InactiveOrigins": [],
        "UseStickySession": False,
        "UseActiveLoadBalance": False,
        "Disabled": False,
        "ListeningPorts": [],
        "BypassGlobalTLS": False,
        "EnableConnectSupport": False,
        "TlsOptions": {},
        "VirtualDirectories": vdirs,
        "EnableUpgradeForwarding": False,
        "DisableWebSocket": False,
        "WebsocketTimeout": 0,
        "EnableTimeoutRefreshOnActivity": True,
        "EnableWebsocketRawForwarding": False,
        "HeaderRewriteRules": {
            "UserDefinedHeaders": [],
            "RequestHostOverwrite": "",
            "HSTSMaxAge": 0,
            "EnablePermissionPolicyHeader": False,
            "PermissionPolicy": None,
            "DisableHopByHopHeaderRemoval": False,
            "DisableUserAgentHeaderRemoval": False,
        },
        "EnableWebsocketCustomHeaders": False,
        "AuthenticationProvider": {
            "AuthMethod": 0,
            "BasicAuthCredentials": [],
            "BasicAuthExceptionRules": [],
            "BasicAuthGroupIDs": [],
            "ForwardAuthURL": "",
            "ForwardAuthResponseHeaders": [],
            "ForwardAuthResponseClientHeaders": [],
            "ForwardAuthRequestHeaders": [],
            "ForwardAuthRequestExcludedCookies": [],
        },
        "RequireRateLimit": False,
        "RateLimit": 0,
        "RequireCaptcha": False,
        "CaptchaConfig": None,
        "DisableUptimeMonitor": False,
        "UptimeMonitorURI": "",
        "UptimeMonitorMethod": "",
        "UptimeMonitorInterval": 0,
        "UptimeMonitorMaxRecords": 0,
        "DisableAutoFallback": False,
        "DisableLogging": False,
        "DisableErrorRequestLogging": False,
        "DisableSuccRequestLogging": False,
        "DisableStatisticCollection": False,
        "DisableErrorStatistic": False,
        "DisableSuccStatistic": False,
        "BlockCommonExploits": False,
        "BlockAICrawlers": False,
        "MitigationAction": 0,
        "AllowedMethods": [],
        "DisableChunkedTransferEncoding": False,
        "ForceHTTP11": False,
        "AccessFilterUUID": "default",
        "DefaultSiteOption": 0,
        "DefaultSiteValue": "",
        "Tags": [MARKER],
    }


def vdir(path: str, upstream: str) -> dict:
    return {
        "MatchingPath": path,
        "Domain": upstream,
        "RequireTLS": False,
        "SkipCertValidations": False,
        "Disabled": False,
        "BlockAccess": False,
        "BlockStatusCode": 0,
    }


def atomic_write_json(path: Path, value: dict) -> bool:
    content = json.dumps(value, indent=1, ensure_ascii=False) + "\n"
    try:
        if path.is_file() and path.read_text(encoding="utf-8") == content:
            return False
    except OSError:
        pass
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o664)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return True


def custom_routes(catalog_path: Path | None = None) -> list[dict]:
    """Load optional services without making them a requirement for routing."""
    if catalog_path is None:
        catalog_path = Path(__file__).with_name("services.json")
    if not catalog_path.is_file():
        return []
    try:
        items = json.loads(catalog_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ProvisionError(f"Cannot read service catalog {catalog_path}: {exc}") from exc
    if not isinstance(items, list):
        raise ProvisionError(f"Service catalog {catalog_path} must be a JSON list")
    paths: set[str] = set()
    routes: list[dict] = []
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            raise ProvisionError(f"Invalid service in {catalog_path}")
        name = item["name"]
        path = item.get("path", "")
        if type(item.get("port")) is not int:
            raise ProvisionError(f"Invalid container port for {name}")
        upstream = validate_upstream(f"{name}:{item['port']}", f"{name} upstream")
        if not re.fullmatch(r"[a-z][a-z0-9-]{1,30}", name):
            raise ProvisionError(f"Invalid service name: {name!r}")
        if not re.fullmatch(r"/[a-z0-9][a-z0-9-]{0,30}(?:/[a-z0-9][a-z0-9-]{0,30})*/", path or ""):
            raise ProvisionError(f"Invalid public path for {name}: {path!r}")
        if path in paths or any(
            path.startswith(other) or other.startswith(path)
            for other in {"/studio/", "/skins-api/", "/translations/", *paths}
        ):
            raise ProvisionError(f"Overlapping public path: {path}")
        paths.add(path)
        routes.append(vdir(path, upstream))
    # Zoraxy selects the first matching prefix, so sort nested routes first.
    return sorted(routes, key=lambda item: item["MatchingPath"], reverse=True)


def build_rules(env: dict[str, str], catalog_path: Path | None = None) -> tuple[dict, dict]:
    studio = validate_upstream(setting(env, "STUDIO_UPSTREAM", "editor-studio:80"), "STUDIO_UPSTREAM")
    translations = validate_upstream(
        setting(env, "TRANSLATIONS_UPSTREAM", "web-translate-editor:3001"), "TRANSLATIONS_UPSTREAM"
    )
    skins = validate_upstream(setting(env, "SKINS_UPSTREAM", "skins-api:8000"), "SKINS_UPSTREAM")
    # Zoraxy's official image starts its primary listener with TLS on 443 and
    # its entrypoint does not expose the inbound-port/TLS flags. A secondary
    # listener is therefore the supported file-based way to provide plain HTTP
    # on container port 80. The wildcard alias makes that listener work for
    # localhost, IP addresses and arbitrary Host headers; the host rule also
    # adds the missing-trailing-slash redirect for /studio, /translations, etc.
    # The longest prefix must come first: Zoraxy uses the first prefix match.
    directories = [
        vdir("/skins-api/", skins),
        vdir("/studio/", studio),
        vdir("/translations/", translations),
    ]
    directories.extend(custom_routes(catalog_path))
    root = proxy_rule(0, "/", STATIC_UPSTREAM, directories)
    host = proxy_rule(1, HOSTNAME, STATIC_UPSTREAM, directories)
    host["MatchingDomainAlias"] = ["*"]
    host["ListeningPorts"] = [HTTP_LISTENER]
    return root, host


def provision(config_dir: Path, env: dict[str, str], catalog_path: Path | None = None) -> tuple[bool, bool]:
    # The binary runs with -conf=./conf from /opt/zoraxy/config, so proxy
    # rules belong to conf/proxy even though the persistent mount is config/.
    proxy_dir = config_dir / "conf" / "proxy"
    proxy_dir.mkdir(parents=True, exist_ok=True)
    root_path = proxy_dir / ROOT_FILE
    host_path = proxy_dir / HOST_FILE
    old_root = load_existing(root_path)
    old_host = load_existing(host_path)
    root, host = build_rules(env, catalog_path or config_dir.parent / "services.json")

    for path, existing, domain in (
        (root_path, old_root, "/"),
        (host_path, old_host, HOSTNAME),
    ):
        if existing is None or managed_matches(existing, domain):
            continue
        tags = [str(tag) for tag in existing.get("Tags", [])]
        detail = f" (tags: {', '.join(tags)})" if tags else ""
        raise ProvisionError(
            f"Refusing to overwrite unmanaged Zoraxy rule {path}{detail}. "
            "Back it up and remove it, or restore the original defaults, then run "
            "'sudo ./tools.sh zoraxy' again."
        )

    # This helper owns its tagged files completely; Zoraxy's own config
    # upgrader remains responsible for upstream schema changes after restart.
    root_changed = atomic_write_json(root_path, root)
    host_changed = atomic_write_json(host_path, host)
    return root_changed, host_changed


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config-dir", type=Path, required=True)
    parser.add_argument("--env-file", type=Path)
    parser.add_argument("--catalog", type=Path, help="optional service catalog (default: services.json next to this script)")
    parser.add_argument("--check", action="store_true", help="validate and report without writing")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        env = read_env(args.env_file) if args.env_file else {}
        if args.check:
            root, host = build_rules(env, args.catalog)
            print(json.dumps({"root": root, "host": host}, indent=1))
            return 0
        root_changed, host_changed = provision(args.config_dir, env, args.catalog)
    except ProvisionError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1
    if root_changed or host_changed:
        files = []
        if root_changed:
            files.append(ROOT_FILE)
        if host_changed:
            files.append(HOST_FILE)
        print(f"[INFO] Zoraxy routes updated: {', '.join(files)}")
    else:
        print("[INFO] Zoraxy routes are already current")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
