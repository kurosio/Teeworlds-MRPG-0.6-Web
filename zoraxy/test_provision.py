#!/usr/bin/env python3
"""Offline tests for the Zoraxy route-file provisioner (standard library only)."""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("zoraxy_provision", Path(__file__).with_name("provision.py"))
assert SPEC and SPEC.loader
provision = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(provision)


class ProvisionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.config = Path(self.temporary.name) / "config"
        self.proxy_dir = self.config / "conf" / "proxy"

    def test_routes_and_prefix_order(self) -> None:
        root, host = provision.build_rules({})
        self.assertEqual(root["ProxyType"], 0)
        self.assertEqual(root["RootOrMatchingDomain"], "/")
        self.assertEqual(root["ActiveOrigins"][0]["OriginIpOrDomain"], provision.STATIC_UPSTREAM)
        self.assertEqual(host["ProxyType"], 1)
        self.assertEqual(host["RootOrMatchingDomain"], provision.HOSTNAME)
        self.assertEqual(host["MatchingDomainAlias"], ["*"])
        self.assertEqual(host["ListeningPorts"], [":80"])
        self.assertEqual(host["ActiveOrigins"][0]["OriginIpOrDomain"], provision.STATIC_UPSTREAM)
        for rule in (root, host):
            self.assertEqual(
                [item["MatchingPath"] for item in rule["VirtualDirectories"]],
                ["/skins-api/", "/studio/", "/translations/"],
            )
            self.assertEqual(
                [item["Domain"] for item in rule["VirtualDirectories"]],
                ["skins-api:8000", "editor-studio:80", "web-translate-editor:3001"],
            )
        self.assertEqual(host["Tags"], [provision.MARKER])

    def test_idempotent_and_custom_upstreams(self) -> None:
        env = {
            "STUDIO_UPSTREAM": "studio.internal:8088",
            "TRANSLATIONS_UPSTREAM": "translations.internal:3100",
            "SKINS_UPSTREAM": "skins.internal:8100",
        }
        first = provision.provision(self.config, env)
        self.assertEqual(first, (True, True))
        second = provision.provision(self.config, env)
        self.assertEqual(second, (False, False))
        root = json.loads((self.proxy_dir / provision.ROOT_FILE).read_text())
        studio = next(item for item in root["VirtualDirectories"] if item["MatchingPath"] == "/studio/")
        self.assertEqual(studio["Domain"], "studio.internal:8088")

    def test_refuses_unmanaged_rules(self) -> None:
        self.proxy_dir.mkdir(parents=True)
        (self.proxy_dir / provision.ROOT_FILE).write_text(json.dumps({
            "ProxyType": 0,
            "RootOrMatchingDomain": "/",
            "ActiveOrigins": [{"OriginIpOrDomain": "some-other-app:80"}],
            "Tags": [],
        }))
        with self.assertRaisesRegex(provision.ProvisionError, "Refusing to overwrite"):
            provision.provision(self.config, {})
        self.assertFalse((self.proxy_dir / provision.HOST_FILE).exists())

    def test_tagged_rule_with_wrong_identity_is_not_overwritten(self) -> None:
        self.proxy_dir.mkdir(parents=True)
        (self.proxy_dir / provision.HOST_FILE).write_text(json.dumps({
            "ProxyType": 1,
            "RootOrMatchingDomain": "user.example.com",
            "ActiveOrigins": [{"OriginIpOrDomain": "editor-studio:80"}],
            "Tags": [provision.MARKER],
        }))
        with self.assertRaisesRegex(provision.ProvisionError, "Refusing to overwrite"):
            provision.provision(self.config, {})

    def test_invalid_upstreams(self) -> None:
        invalid = [
            "", "host", "host:0", "host:65536", "http://host:80",
            "host/path:80", "user:password@host:80", "host:80?query=1",
            "host:80#fragment", "bad_host:80", "host name:80", "-host:80",
            "https://host:80/", "host:80/path", "host:80/..", "host:-1",
            "user@host:80", "host:abc", "[not-an-ip]:80", "host:80:90",
        ]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(provision.ProvisionError):
                provision.validate_upstream(value, "TEST_UPSTREAM")

    def test_valid_upstreams(self) -> None:
        valid = {
            "editor-studio:80": "editor-studio:80",
            "host.docker.internal:8000": "host.docker.internal:8000",
            "127.0.0.1:80": "127.0.0.1:80",
            "[::1]:80": "[::1]:80",
            "service.internal.:8080": "service.internal.:8080",
            "host:443/": "host:443",
            "[2001:db8::1]:8443": "[2001:db8::1]:8443",
        }
        for value, expected in valid.items():
            with self.subTest(value=value):
                self.assertEqual(provision.validate_upstream(value, "TEST_UPSTREAM"), expected)

    def test_environment_overrides_an_empty_env_value(self) -> None:
        from unittest.mock import patch

        with patch.dict(provision.os.environ, {"STUDIO_UPSTREAM": "env-studio:8080"}):
            root, _ = provision.build_rules({"STUDIO_UPSTREAM": ""})
        studio = next(item for item in root["VirtualDirectories"] if item["MatchingPath"] == "/studio/")
        self.assertEqual(studio["Domain"], "env-studio:8080")

    def test_managed_rule_with_wrong_type_is_not_overwritten(self) -> None:
        self.proxy_dir.mkdir(parents=True)
        (self.proxy_dir / provision.ROOT_FILE).write_text(json.dumps({
            "ProxyType": 1,
            "RootOrMatchingDomain": "/",
            "Tags": [provision.MARKER],
        }))
        with self.assertRaisesRegex(provision.ProvisionError, "Refusing to overwrite"):
            provision.provision(self.config, {})
        self.assertFalse((self.proxy_dir / provision.HOST_FILE).exists())

    def test_custom_service_routes_and_invalid_catalog(self) -> None:
        catalog = self.config / "services.json"
        self.config.mkdir(parents=True)
        catalog.write_text(json.dumps([
            {"name": "my-app", "port": 8080, "path": "/my-app/"},
            {"name": "nested-app", "port": 9000, "path": "/my-app/nested/"},
        ]))
        # Overlapping prefixes are rejected even when Zoraxy could match them.
        with self.assertRaisesRegex(provision.ProvisionError, "Overlapping"):
            provision.build_rules({}, catalog)
        catalog.write_text(json.dumps([
            {"name": "my-app", "port": 8080, "path": "/my-app/"},
        ]))
        root, host = provision.build_rules({}, catalog)
        for rule in (root, host):
            route = rule["VirtualDirectories"][-1]
            self.assertEqual(route["MatchingPath"], "/my-app/")
            self.assertEqual(route["Domain"], "my-app:8080")

    def test_reads_env_comments_and_quotes(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / ".env"
            env_file.write_text(
                "# comment\nSTUDIO_UPSTREAM = studio:8080 # note\n"
                "SKINS_UPSTREAM='skins:8000'\nEMPTY=\n"
            )
            self.assertEqual(
                provision.read_env(env_file),
                {"STUDIO_UPSTREAM": "studio:8080", "SKINS_UPSTREAM": "skins:8000", "EMPTY": ""},
            )


if __name__ == "__main__":
    unittest.main()
