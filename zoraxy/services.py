#!/usr/bin/env python3
"""Manage optional Compose web services and their managed Zoraxy routes.

The catalog is a small JSON file. No shell snippets or arbitrary Compose YAML
are accepted: every generated service stays on the private tools network and
only exposes its container port to Zoraxy.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from provision import ProvisionError, atomic_write_json, validate_upstream

NAME_RE = re.compile(r"[a-z][a-z0-9-]{1,30}")
PATH_RE = re.compile(r"/[a-z0-9][a-z0-9-]{0,30}(?:/[a-z0-9][a-z0-9-]{0,30})*/")
IMAGE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/:@-]*")
ENV_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
VOLUME_RE = re.compile(r"([a-z][a-z0-9-]{0,30}):(/[A-Za-z0-9._/-]+)(?::(ro))?")
RESERVED_NAMES = {
    "zoraxy", "zoraxy-provisioner", "editor-studio", "skins-api",
    "web-translate-editor", "discord-bridge",
}
RESERVED_VOLUMES = {"discord-state"}
RESERVED_PATHS = ("/studio/", "/skins-api/", "/translations/")


class ServiceError(RuntimeError):
    pass


def load_catalog(path: Path) -> list[dict]:
    if not path.exists():
        return []
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ServiceError(f"Cannot read {path}: {exc}") from exc
    if not isinstance(value, list):
        raise ServiceError(f"{path} must contain a JSON list")
    validate_catalog(value)
    return value


def validate_service(item: dict) -> None:
    if not isinstance(item, dict):
        raise ServiceError("Each service must be a JSON object")
    name = item.get("name")
    if not isinstance(name, str) or not NAME_RE.fullmatch(name):
        raise ServiceError("Service name must be 2-31 lowercase letters, digits or hyphens")
    if name in RESERVED_NAMES:
        raise ServiceError(f"Service name {name!r} is reserved")
    if not isinstance(item.get("image"), str) or not IMAGE_RE.fullmatch(item["image"]):
        raise ServiceError("Image must be a Docker image reference without whitespace")
    port = item.get("port")
    if type(port) is not int or not 1 <= port <= 65535:
        raise ServiceError("Container port must be an integer between 1 and 65535")
    path = item.get("path")
    if not isinstance(path, str) or not PATH_RE.fullmatch(path) or "//" in path:
        raise ServiceError("Path must be a lowercase URL prefix such as /my-app/")
    if any(path == reserved or path.startswith(reserved) or reserved.startswith(path)
           for reserved in RESERVED_PATHS):
        raise ServiceError(f"Path {path!r} overlaps a built-in route")
    volumes = item.get("volumes", [])
    if not isinstance(volumes, list):
        raise ServiceError("Volumes must be a list")
    for volume in volumes:
        if not isinstance(volume, str) or not VOLUME_RE.fullmatch(volume):
            raise ServiceError("Use named volumes only, for example data:/data or assets:/assets:ro")
        source = volume.split(":", 1)[0]
        if source == name:
            raise ServiceError("A service cannot mount its own automatically created data volume")
        if source in RESERVED_VOLUMES:
            raise ServiceError(f"Volume name {source!r} is reserved")
    environment = item.get("environment", {})
    if not isinstance(environment, dict) or any(
        not isinstance(key, str) or not ENV_RE.fullmatch(key) or not isinstance(value, str)
        for key, value in environment.items()
    ):
        raise ServiceError("Environment must be an object with string keys and values")
    validate_upstream(f"{name}:{port}", f"Service {name} upstream")


def validate_catalog(items: list[dict]) -> None:
    for item in items:
        validate_service(item)
    names = [item["name"] for item in items]
    paths = [item["path"] for item in items]
    if len(names) != len(set(names)):
        raise ServiceError("Duplicate service name")
    if len(paths) != len(set(paths)):
        raise ServiceError("Duplicate public path")
    for path in paths:
        for other in paths:
            if path != other and (path.startswith(other) or other.startswith(path)):
                raise ServiceError(f"Public paths {path} and {other} overlap; use separate prefixes")


def write_outputs(catalog_path: Path, compose_path: Path, items: list[dict]) -> None:
    services = {}
    volumes = {}
    for item in items:
        name = item["name"]
        service = {
            "image": item["image"],
            "init": True,
            "restart": "unless-stopped",
            "expose": [str(item["port"])],
            "networks": ["tools-net"],
            "labels": {"teeworlds.managed-service": name},
        }
        if item.get("environment"):
            service["environment"] = item["environment"]
        if item.get("volumes"):
            service["volumes"] = item["volumes"]
            for volume in item["volumes"]:
                source = volume.split(":", 1)[0]
                volumes[source] = {}
        services[name] = service
    document = {"services": services}
    if volumes:
        document["volumes"] = volumes
    atomic_write_json(catalog_path, items)
    atomic_write_json(compose_path, document)
    # Environment values may contain credentials; only the public link list
    # is world-readable.
    catalog_path.chmod(0o600)
    compose_path.chmod(0o600)
    write_public_catalog(items)


def write_public_catalog(items: list[dict]) -> None:
    # Only public names and paths cross into Zoraxy's read-only web root.
    public = [{"name": item["name"], "path": item["path"]} for item in items]
    atomic_write_json(Path(__file__).resolve().parent / "www" / "html" / "services.json", public)


def service_commands(args: argparse.Namespace) -> int:
    catalog_path = args.catalog.resolve()
    compose_path = args.output.resolve()
    if args.command == "list":
        for item in load_catalog(catalog_path):
            print(f"{item['name']}\t{item['path']}\t{item['image']}\t:{item['port']}")
        return 0
    items = load_catalog(catalog_path)
    if args.command == "add":
        item = {
            "name": args.name,
            "image": args.image,
            "port": args.port,
            "path": args.path,
            "environment": dict(args.env or []),
            "volumes": args.volume or [],
        }
        validate_service(item)
        items = [existing for existing in items if existing["name"] != args.name]
        items.append(item)
        validate_catalog(items)
        write_outputs(catalog_path, compose_path, sorted(items, key=lambda entry: entry["name"]))
        print(f"[INFO] Added {args.name} at {args.path}; run './tools.sh start' to apply it")
    elif args.command == "remove":
        remaining = [item for item in items if item["name"] != args.name]
        if len(remaining) == len(items):
            raise ServiceError(f"Service {args.name!r} is not managed by this catalog")
        write_outputs(catalog_path, compose_path, remaining)
        print(f"[INFO] Removed {args.name}; named volumes are kept")
    elif args.command == "sync":
        validate_catalog(items)
        write_outputs(catalog_path, compose_path, items)
        print("[INFO] Service Compose file synchronized")
    return 0


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=Path(__file__).with_name("services.json"))
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent.parent / "docker-compose.services.yml")
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("list")
    subparsers.add_parser("sync")
    remove = subparsers.add_parser("remove")
    remove.add_argument("name")
    add = subparsers.add_parser("add")
    add.add_argument("name")
    add.add_argument("--image", required=True)
    add.add_argument("--port", required=True, type=int)
    add.add_argument("--path", required=True)
    add.add_argument("--env", action="append", help="KEY=VALUE (repeatable)")
    add.add_argument("--volume", action="append", help="named-volume:/container/path[:ro] (repeatable)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.command == "add":
            args.env = [entry.split("=", 1) for entry in args.env or []]
            if any(len(entry) != 2 for entry in args.env):
                raise ServiceError("Environment entries must use KEY=VALUE")
        return service_commands(args)
    except (ServiceError, ProvisionError, OSError) as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
