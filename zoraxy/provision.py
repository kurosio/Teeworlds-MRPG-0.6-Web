#!/usr/bin/env python3
"""Provision the stack's default Zoraxy route without clobbering user edits.

Zoraxy reads conf/proxy/*.config when it starts. This stack owns the default
``web-tools.local.config`` host rule. Other route files, Zoraxy accounts,
certificates and settings are not touched. A small SHA-256 state file in the
config directory lets this script update its route only while the route still
matches the last version it wrote. If a user edits the route in Zoraxy, or a
foreign/legacy file occupies the name, it is preserved rather than replaced.

The rule has alias ``*`` and forwards the public paths to Compose services. It
uses a host rule instead of ``root.config`` so an existing user root rule stays
untouched. ``BypassGlobalTLS`` lets the secondary plain-HTTP listener serve
port 80; the primary TLS listener serves the same rule on 443.

Settings come from the environment of the container (docker-compose.yml passes
STUDIO_UPSTREAM, TRANSLATIONS_UPSTREAM and SKINS_UPSTREAM from .env).

    python3 provision.py --config-dir ./zoraxy/config
    python3 provision.py --check          # print the proposed rule, change nothing
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import subprocess
import tempfile
from pathlib import Path

MARKER = "managed-by-teeworlds-tools"
HOST_FILE = "web-tools.local.config"
STATE_FILE = ".web-tools.local.config.sha256"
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
    ("/phpmyadmin/", "PHPMYADMIN_UPSTREAM", "phpmyadmin:80"),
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
    """Return whether a route carries our marker; malformed files are foreign."""
    try:
        existing = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return False
    except (UnicodeError, json.JSONDecodeError):
        return False
    except OSError as exc:
        raise ProvisionError(f"Cannot read {path}: {exc}") from exc
    tags = existing.get("Tags") if isinstance(existing, dict) else None
    return isinstance(tags, list) and MARKER in tags


def content_hash(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def state_path(config_dir: Path) -> Path:
    return config_dir / STATE_FILE


def read_saved_hash(config_dir: Path) -> str | None:
    try:
        value = state_path(config_dir).read_text(encoding="ascii").strip()
    except FileNotFoundError:
        return None
    except (OSError, UnicodeError) as exc:
        print(f"[WARN] cannot read {state_path(config_dir)}: {exc}; preserving the current route", file=sys.stderr)
        return None
    return value if re.fullmatch(r"[0-9a-f]{64}", value) else None


def remember_hash(config_dir: Path, content: str) -> None:
    """Record the last generated bytes; failure must never block Zoraxy startup."""
    try:
        write_rule(state_path(config_dir), content_hash(content) + "\n")
    except OSError as exc:
        print(f"[WARN] cannot write {state_path(config_dir)}: {exc}; the current route will be preserved on future starts", file=sys.stderr)


def report_config_version(config_dir: Path) -> None:
    if record_version(config_dir):
        print("[INFO] Zoraxy config version recorded in conf/version")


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
    if path.is_symlink():
        print(f"[WARN] {path} is a symlink: preserving it and its target", file=sys.stderr)
        return False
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
    """Safely create/update the route. Returns written/current/updated/preserved."""
    proxy_dir = config_dir / "conf" / "proxy"
    target = proxy_dir / HOST_FILE
    content = json.dumps(rule(), indent=1, ensure_ascii=False) + "\n"

    # A symlink may intentionally point at configuration managed elsewhere.
    # Never replace the link itself or write through it, including a dangling
    # link that would otherwise look like a missing route.
    if target.is_symlink():
        print(
            f"[WARN] {target} is a symlink: preserving it and its target",
            file=sys.stderr,
        )
        report_config_version(config_dir)
        return "preserved"

    if not target.exists():
        try:
            write_rule(target, content)
        except OSError as exc:
            raise ProvisionError(f"Cannot write {target}: {exc}") from exc
        remember_hash(config_dir, content)
        report_config_version(config_dir)
        return "written"

    try:
        existing_content = target.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise ProvisionError(f"Cannot read {target}: {exc}") from exc

    if existing_content == content:
        # This exact file is already the desired generated route. Establish a
        # baseline if upgrading from a version that did not record one.
        remember_hash(config_dir, content)
        report_config_version(config_dir)
        return "current"

    if not is_ours(target):
        print(
            f"[WARN] {target} is not managed by this stack: preserving it; "
            "no Zoraxy route file was moved or overwritten",
            file=sys.stderr,
        )
        report_config_version(config_dir)
        return "preserved"

    saved_hash = read_saved_hash(config_dir)
    if saved_hash is None:
        # Existing installs predate the state hash. We cannot distinguish an
        # upstream change from edits made in Zoraxy, so preserving is safer.
        print(
            f"[WARN] preserving existing managed route {target}: no prior state hash "
            "is available to prove that it has not been edited",
            file=sys.stderr,
        )
        report_config_version(config_dir)
        return "preserved"

    if content_hash(existing_content) != saved_hash:
        print(
            f"[WARN] {target} was edited after provisioning (likely in Zoraxy): "
            "preserving the user's route settings",
            file=sys.stderr,
        )
        report_config_version(config_dir)
        return "preserved"

    # The file still matches the last bytes generated by this stack, so an
    # upstream/environment update can be applied without discarding user edits.
    try:
        write_rule(target, content)
    except OSError as exc:
        raise ProvisionError(f"Cannot write {target}: {exc}") from exc
    remember_hash(config_dir, content)
    report_config_version(config_dir)
    return "updated"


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
    elif result == "preserved":
        print(f"[INFO] Existing Zoraxy route preserved: {HOST_FILE}")
    else:
        print(f"[INFO] Zoraxy routes {result}: {HOST_FILE}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
