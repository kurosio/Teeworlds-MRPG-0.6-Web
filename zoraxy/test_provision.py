#!/usr/bin/env python3
"""Offline tests for the Zoraxy route provisioner (standard library only)."""

from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("zoraxy_provision", Path(__file__).with_name("provision.py"))
assert SPEC and SPEC.loader
provision = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(provision)

ROUTE_FILE = Path(provision.HOST_FILE)


class CleanEnv(unittest.TestCase):
    def setUp(self) -> None:
        self.saved = dict(os.environ)
        for name in ("STUDIO_UPSTREAM", "TRANSLATIONS_UPSTREAM", "SKINS_UPSTREAM"):
            os.environ.pop(name, None)
        self.addCleanup(self.restore)

    def restore(self) -> None:
        os.environ.clear()
        os.environ.update(self.saved)


class RuleTests(CleanEnv):
    def test_rule_shape(self) -> None:
        rule = provision.rule()
        self.assertEqual(rule["ProxyType"], 1)
        self.assertEqual(rule["MatchingDomainAlias"], ["*"])
        self.assertEqual(rule["ListeningPorts"], [":80"])
        self.assertTrue(rule["BypassGlobalTLS"], "plain HTTP on :80 needs BypassGlobalTLS")
        self.assertEqual(rule["ActiveOrigins"][0]["OriginIpOrDomain"], provision.STATIC_UPSTREAM)
        self.assertEqual(rule["Tags"], [provision.MARKER])
        self.assertEqual(
            [(item["MatchingPath"], item["Domain"]) for item in rule["VirtualDirectories"]],
            [
                ("/skins-api/", "skins-api:8000"),
                ("/studio/", "editor-studio:80"),
                ("/translations/", "web-translate-editor:3001"),
                ("/phpmyadmin/", "phpmyadmin:80"),
            ],
        )

    def test_upstreams_come_from_the_environment(self) -> None:
        os.environ["STUDIO_UPSTREAM"] = "studio.internal:8088"
        os.environ["SKINS_UPSTREAM"] = "127.0.0.1:8100"
        rule = provision.rule()
        domains = {item["MatchingPath"]: item["Domain"] for item in rule["VirtualDirectories"]}
        self.assertEqual(domains["/studio/"], "studio.internal:8088")
        self.assertEqual(domains["/skins-api/"], "127.0.0.1:8100")

    def test_invalid_upstreams_are_rejected(self) -> None:
        for value in ("", "host", "host:0", "http://host:80", "host/path:80", "host:abc", "host:80:90"):
            with self.subTest(value=value), self.assertRaises(provision.ProvisionError):
                provision.clean_upstream(value, "TEST_UPSTREAM")

    def test_valid_upstreams(self) -> None:
        for value in ("editor-studio:80", "host.docker.internal:8000", "127.0.0.1:80", "[::1]:80", "host:443/"):
            with self.subTest(value=value):
                self.assertTrue(provision.clean_upstream(value, "TEST_UPSTREAM"))


class ProvisionTests(CleanEnv):
    def setUp(self) -> None:
        super().setUp()
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.config = Path(self.temporary.name) / "config"
        self.target = self.config / "conf" / "proxy" / ROUTE_FILE

    def test_writes_then_is_idempotent(self) -> None:
        self.assertEqual(provision.provision(self.config), "written")
        self.assertTrue(self.target.is_file())
        self.assertEqual(json.loads(self.target.read_text())["ProxyType"], 1)
        self.assertEqual(provision.provision(self.config), "current")

    def test_root_config_is_never_touched(self) -> None:
        root = self.target.with_name("root.config")
        root.parent.mkdir(parents=True)
        root.write_text('{"ProxyType": 0, "RootOrMatchingDomain": "/"}')
        provision.provision(self.config)
        self.assertEqual(json.loads(root.read_text())["RootOrMatchingDomain"], "/")

    def test_config_version_is_recorded_once(self) -> None:
        version = self.config / "conf" / "version"
        saved = provision.zoraxy_version
        provision.zoraxy_version = lambda: "335"
        self.addCleanup(setattr, provision, "zoraxy_version", saved)

        provision.provision(self.config)
        self.assertEqual(version.read_text().strip(), "335")
        version.write_text("334")
        provision.provision(self.config)
        self.assertEqual(version.read_text().strip(), "334", "an existing version file is never overwritten")

    def test_upstream_changes_update_only_an_untouched_stack_route(self) -> None:
        provision.provision(self.config)
        os.environ["STUDIO_UPSTREAM"] = "other-studio:8080"

        self.assertEqual(provision.provision(self.config), "updated")
        route = json.loads(self.target.read_text(encoding="utf-8"))
        domains = {item["MatchingPath"]: item["Domain"] for item in route["VirtualDirectories"]}
        self.assertEqual(domains["/studio/"], "other-studio:8080")

    def test_user_edits_to_stack_route_are_preserved(self) -> None:
        provision.provision(self.config)
        route = json.loads(self.target.read_text(encoding="utf-8"))
        route["UserCertificateSetting"] = "keep-me"
        self.target.write_text(json.dumps(route), encoding="utf-8")
        before = self.target.read_text(encoding="utf-8")
        os.environ["STUDIO_UPSTREAM"] = "other-studio:8080"

        self.assertEqual(provision.provision(self.config), "preserved")
        self.assertEqual(self.target.read_text(encoding="utf-8"), before)

    def test_unwritable_route_directory_is_reported_cleanly(self) -> None:
        provision.provision(self.config)  # the route and state hash exist
        directory = self.target.parent
        self.addCleanup(os.chmod, directory, 0o755)
        os.chmod(directory, 0o555)  # conf/proxy that cannot be written
        os.environ["STUDIO_UPSTREAM"] = "other-studio:8080"  # the route must change
        with self.assertRaises(provision.ProvisionError) as caught:
            provision.provision(self.config)
        self.assertIn("Cannot write", str(caught.exception))

    def test_unknown_zoraxy_version_leaves_no_marker(self) -> None:
        saved = provision.zoraxy_version
        provision.zoraxy_version = lambda: None
        self.addCleanup(setattr, provision, "zoraxy_version", saved)

        provision.provision(self.config)
        self.assertFalse((self.config / "conf" / "version").exists())
        self.assertTrue(self.target.is_file(), "the route is written even without the marker")

    def test_foreign_rule_is_preserved_without_backup_or_replacement(self) -> None:
        self.target.parent.mkdir(parents=True)
        original = '{"ProxyType": 1, "RootOrMatchingDomain": "user.example.com", "Tags": []}'
        self.target.write_text(original, encoding="utf-8")

        self.assertEqual(provision.provision(self.config), "preserved")
        self.assertEqual(self.target.read_text(encoding="utf-8"), original)
        self.assertFalse(list(self.target.parent.glob(f"{provision.HOST_FILE}.backup-*")))

    def test_legacy_managed_rule_without_hash_is_preserved_if_different(self) -> None:
        legacy_rule = provision.rule()
        legacy_rule["UserCertificateSetting"] = "keep-me"
        self.target.parent.mkdir(parents=True)
        self.target.write_text(json.dumps(legacy_rule), encoding="utf-8")
        os.environ["STUDIO_UPSTREAM"] = "other-studio:8080"
        before = self.target.read_text(encoding="utf-8")

        self.assertEqual(provision.provision(self.config), "preserved")
        self.assertEqual(self.target.read_text(encoding="utf-8"), before)

    def test_symlink_route_and_target_are_preserved_on_update(self) -> None:
        provision.provision(self.config)
        target = self.target.with_name("user-route.config")
        target.write_text(self.target.read_text(encoding="utf-8"), encoding="utf-8")
        self.target.unlink()
        self.target.symlink_to(target)
        before = target.read_text(encoding="utf-8")
        os.environ["STUDIO_UPSTREAM"] = "other-studio:8080"

        self.assertEqual(provision.provision(self.config), "preserved")
        self.assertTrue(self.target.is_symlink())
        self.assertEqual(target.read_text(encoding="utf-8"), before)

    def test_dangling_symlink_is_not_replaced_by_default_route(self) -> None:
        self.target.parent.mkdir(parents=True)
        self.target.symlink_to(self.target.with_name("external-route.config"))

        self.assertEqual(provision.provision(self.config), "preserved")
        self.assertTrue(self.target.is_symlink())
        self.assertFalse(self.target.with_name("external-route.config").exists())

    def test_dangling_version_symlink_is_not_written_through(self) -> None:
        version = self.config / "conf" / "version"
        external = self.config / "external-version"
        version.parent.mkdir(parents=True)
        version.symlink_to(external)
        saved = provision.zoraxy_version
        provision.zoraxy_version = lambda: "335"
        self.addCleanup(setattr, provision, "zoraxy_version", saved)

        provision.provision(self.config)
        self.assertTrue(version.is_symlink())
        self.assertFalse(external.exists())


if __name__ == "__main__":
    unittest.main()
