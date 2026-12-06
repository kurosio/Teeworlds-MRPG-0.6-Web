#!/usr/bin/env python3
"""Write the single Zoraxy route file that this stack owns.

Zoraxy reads conf/proxy/*.config when it starts. This stack manages exactly one
file, ``web-tools.local.config``: a host rule that matches every Host header
(alias ``*``) and on its secondary plain-HTTP listener ``:80`` forwards the
public paths to the Compose services.

Why a host rule and not ``root.config``: Zoraxy needs a root rule only when no
host rule matches, and the ``*`` alias always matches, so ``root.config`` stays
untouched (a user rule there keeps working). ``BypassGlobalTLS`` is required:
the official image starts its primary listener with TLS on 443, and only a rule
that bypasses it is served by the plain :80 listener instead of being redirected
to HTTPS. The TLS listener on 443 serves the same rule itself, so HTTPS works
once docker-compose.yml publishes the port.

Settings come from the environment of the container (docker-compose.yml passes
STUDIO_UPSTREAM, TRANSLATIONS_UPSTREAM and SKINS_UPSTREAM from .env).

    python3 provision.py --config-dir ./zoraxy/config
    python3 provision.py --check          # print the rule, change nothing
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import subprocess
import tempfile
import time
from pathlib import Path

MARKER = "managed-by-teeworlds-tools"
HOST_FILE = "web-tools.local.config"
HOSTNAME = "web-tools.local"
STATIC_UPSTREAM = "127.0.0.1:5487"  # Zoraxy's built-in static server (www/html)
HTTP_LISTENER = ":80"
# The primary listener of the image is TLS on :443 and serves this rule as
# well (host routing matches on the Host header only), so :443 must NOT be
# listed here: ListeningPorts starts extra plain-HTTP listeners, which would
# race the TLS listener for the port. Publishing 443 in docker-compose.yml is
# all that is needed for HTTPS.

# public path -> (environment variable, default upstream)
ROUTES = (
    ("/skins-api/", "SKINS_UPSTREAM", "skins-api:8000"),
    ("/studio/", "STUDIO_UPSTREAM", "editor-studio:80"),
    ("/translations/", "TRANSLATIONS_UPSTREAM", "web-translate-editor:3001"),
)

UPSTREAM_RE = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?:([0-9]{1,5})")
UPSTREAM_RE_IPV6 = re.compile(r"\[([0-9A-Fa-f:.]+)\]:([0-9]{1,5})")


class ProvisionError(RuntimeError):
    pass


def clean_upstream(value: str, label: str) -> str:
    """Validate ``host:port`` (no scheme, no path) and return it normalised."""
    value = (value or "").strip().rstrip("/")
    match = UPSTREAM_RE_IPV6.fullmatch(value) or UPSTREAM_RE.fullmatch(value)
    if match is None:
        raise ProvisionError(
            f"{label} must look like host:port (for example editor-studio:80), got {value!r}"
        )
    port = int(match.groups()[-1])
    if not 1 <= port <= 65535:
        raise ProvisionError(f"{label} has an invalid port: {port}")
    return value


def upstream(name: str, default: str) -> str:
    return clean_upstream(os.environ.get(name) or default, name)


def rule() -> dict:
    """The complete host rule. Fields Zoraxy does not need keep their defaults."""
    directories = [
        {
            "MatchingPath": path,
            "Domain": upstream(name, default),
            "RequireTLS": False,
            "SkipCertValidations": False,
            "Disabled": False,
        }
        for path, name, default in ROUTES
    ]
    return {
        "ProxyType": 1,  # host rule (0 = root, 2 = virtual directory)
        "RootOrMatchingDomain": HOSTNAME,
        "MatchingDomainAlias": ["*"],
        "ActiveOrigins": [
            {
                "OriginIpOrDomain": STATIC_UPSTREAM,
                "RequireTLS": False,
                "SkipCertValidations": False,
                "SkipWebSocketOriginCheck": True,
                "Weight": 1,
            }
        ],
        "InactiveOrigins": [],
        "ListeningPorts": [HTTP_LISTENER],
        "BypassGlobalTLS": True,
        "Disabled": False,
        "AccessFilterUUID": "default",
        "VirtualDirectories": directories,
        "Tags": [MARKER],
    }


def write_rule(path: Path, content: str) -> bool:
    """Atomically replace ``path``; return False when it is already current."""
    try:
        if path.is_file() and path.read_text(encoding="utf-8") == content:
            return False
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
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


def is_ours(path: Path) -> bool:
    try:
        existing = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return True
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ProvisionError(f"Cannot read {path}: {exc}") from exc
    tags = existing.get("Tags") if isinstance(existing, dict) else None
    return isinstance(tags, list) and MARKER in tags


def zoraxy_version() -> str | None:
    """The config version of the installed Zoraxy binary, e.g. "335".

    Zoraxy writes conf/version itself on its first start. The stack turns
    config migrations off (CFGUPGRADE=false), but with a non-empty conf/proxy/
    and no version file that routine would treat the route file as a v3.0.7
    one and rewrite it through old structs. Recording the real version of the
    binary removes that trap without pinning the number here.
    """
    try:
        out = subprocess.run(
            ["zoraxy", "-version=true"], capture_output=True, text=True, timeout=10
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.search(r"(\d+)\.(\d+)\.(\d+)", out)
    if match is None:
        return None
    return "".join(str(int(part)) for part in match.groups())


def record_version(config_dir: Path) -> bool:
    """Create Zoraxy's conf/version when it is missing; never overwrite it."""
    path = config_dir / "conf" / "version"
    if path.exists():
        return False
    version = zoraxy_version()
    if version is None:
        print("[WARN] the Zoraxy version is unknown: conf/version is not written", file=sys.stderr)
        return False
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(version + "\n", encoding="utf-8")
    except OSError as exc:
        # A read-only config directory must not stop the gateway: the route
        # file itself is the only thing that has to be written.
        print(f"[WARN] cannot write {path}: {exc}", file=sys.stderr)
        return False
    return True


def provision(config_dir: Path) -> str:
    """Write the route file. Returns 'written', 'current' or 'replaced'."""
    proxy_dir = config_dir / "conf" / "proxy"
    target = proxy_dir / HOST_FILE

    replaced = False
    if target.exists() and not is_ours(target):
        # Never destroy a rule that someone else owns: keep a copy next to it
        # and take the name over. The stack has to start, and this rule is the
        # only one the stack writes.
        backup = target.with_name(f"{target.name}.backup-{time.strftime('%Y%m%d-%H%M%S')}")
        try:
            target.replace(backup)
        except OSError as exc:
            raise ProvisionError(f"Cannot move {target} aside: {exc}") from exc
        print(f"[WARN] {target} was not managed by this stack: kept as {backup.name}", file=sys.stderr)
        replaced = True

    content = json.dumps(rule(), indent=1, ensure_ascii=False) + "\n"
    try:
        written = write_rule(target, content)
    except OSError as exc:
        raise ProvisionError(f"Cannot write {target}: {exc}") from exc
    if record_version(config_dir):
        print("[INFO] Zoraxy config version recorded in conf/version")
    if written:
        return "replaced" if replaced else "written"
    return "current"


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config-dir", type=Path, help="persistent Zoraxy config directory")
    parser.add_argument("--check", action="store_true", help="print the rule and exit")
    args = parser.parse_args(argv)
    if not args.check and args.config_dir is None:
        parser.error("--config-dir is required unless --check is used")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.check:
            print(json.dumps(rule(), indent=1, ensure_ascii=False))
            return 0
        result = provision(args.config_dir)
    except ProvisionError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1

    if result == "current":
        print("[INFO] Zoraxy routes are already current")
    else:
        print(f"[INFO] Zoraxy routes {result}: {HOST_FILE}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
