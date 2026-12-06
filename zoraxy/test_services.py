#!/usr/bin/env python3
"""Offline tests for optional service management (standard library only)."""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ZORAXY_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(ZORAXY_DIR))
SPEC = importlib.util.spec_from_file_location("zoraxy_services", ZORAXY_DIR / "services.py")
assert SPEC and SPEC.loader
services = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(services)


class ServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.catalog = self.root / "services.json"
        self.compose = self.root / "docker-compose.services.yml"

    def write(self, items: list[dict]) -> None:
        with patch.object(services, "write_public_catalog"):
            services.write_outputs(self.catalog, self.compose, items)
        services.validate_catalog(items)

    def test_add_remove_and_private_network(self) -> None:
        self.assertEqual(services.load_catalog(self.catalog), [])
        item = {
            "name": "my-app", "image": "ghcr.io/example/app:latest",
            "port": 8080, "path": "/my-app/", "volumes": ["data:/data"],
            "environment": {"MODE": "production"},
        }
        self.write([item])
        document = json.loads(self.compose.read_text())
        service = document["services"]["my-app"]
        self.assertNotIn("ports", service)
        self.assertEqual(service["expose"], ["8080"])
        self.assertEqual(service["networks"], ["tools-net"])
        self.assertNotIn("zoraxy", document["services"])
        self.assertEqual(document["volumes"], {"data": {}})
        self.assertEqual(services.load_catalog(self.catalog), [item])
        # Removing a service keeps its named volume in the existing catalog
        # output only while used; Docker never deletes the volume itself.
        self.write([])
        self.assertEqual(json.loads(self.compose.read_text()), {"services": {}})
        self.assertEqual(
            services.main(["--catalog", str(self.catalog), "--output", str(self.compose), "remove", "missing"]),
            1,
        )

    def test_rejects_overlap_duplicates_and_reserved_names(self) -> None:
        base = {"name": "one-app", "image": "nginx:alpine", "port": 80, "path": "/one/"}
        for other in (
            {**base, "name": "two-app", "path": "/one/two/"},
            {**base, "name": "two-app", "path": "/studio/"},
            {**base, "name": "two-app", "path": "/one/"},
            {**base, "name": "two-app", "path": "/two/", "image": "--privileged"},
            {**base, "name": "two-app", "path": "/two/", "volumes": ["/var/run:/run"]},
            {**base, "name": "two-app", "path": "/two/", "volumes": ["discord-state:/state"]},
        ):
            with self.subTest(other=other), self.assertRaises(services.ServiceError):
                services.validate_catalog([base, other])
        with self.assertRaises(services.ServiceError):
            services.validate_service({**base, "name": "zoraxy"})

    def test_invalid_catalog_is_not_rewritten(self) -> None:
        self.catalog.write_text("not json")
        with self.assertRaises(services.ServiceError):
            services.load_catalog(self.catalog)
        self.assertFalse(self.compose.exists())

    def test_public_catalog_contains_no_configuration(self) -> None:
        item = {
            "name": "my-app", "image": "private/image:tag", "port": 8080,
            "path": "/my-app/", "environment": {"TOKEN": "secret"},
        }
        with patch.object(services, "atomic_write_json") as writer:
            services.write_public_catalog([item])
        self.assertEqual(writer.call_args.args[0].name, "services.json")
        self.assertEqual(writer.call_args.args[0].parent.name, "html")
        self.assertEqual(writer.call_args.args[1], [{"name": "my-app", "path": "/my-app/"}])


if __name__ == "__main__":
    unittest.main()
