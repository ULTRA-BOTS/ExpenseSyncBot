# Exercises real storage validation and migration functions using only local fixtures.
import importlib.util
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
UUID = "8da3f69e-6c2d-4028-8a0e-c344f0922fbb"
ROOT_MOUNT = "32 21 179:1 / / rw - ext4 /dev/mmcblk0p1 rw\n"
AUTOMOUNT = ROOT_MOUNT + "62 32 0:40 / /mnt/storage rw,relatime - autofs systemd-1 rw\n"
GOOD = (
    ROOT_MOUNT + "339 32 8:49 / /mnt/storage rw,nosuid,nodev,noexec,noatime - ext4 /dev/sdd1 rw\n"
)
OLD = "339 62 8:1 / /mnt/storage rw,nosuid,nodev,noexec,noatime - ext4 /dev/sda1 rw,shutdown\n"
SCRIPT = "/home/anton/.config/storage-sftp/sftp-start.sh"


def load_module(filename, name):
    path = ROOT / "scripts" / filename
    if not path.exists():
        raise AssertionError("Production implementation is missing: " + str(path))
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class AdmissionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.guard = load_module("odroid-storage-preflight.py", "storage_preflight_tests")

    def test_accepts_the_uuid_device_after_kernel_renumbering(self):
        result = self.guard.validate_mountinfo(GOOD, (8, 49))
        self.assertEqual(result["device"], "8:49")
        self.assertEqual(result["source"], "/dev/sdd1")

    def test_accepts_real_ext4_above_an_automount_during_migration(self):
        self.assertEqual(
            self.guard.validate_mountinfo(
                AUTOMOUNT + GOOD.splitlines()[1].replace("339 32", "339 62") + "\n", (8, 49)
            )["id"],
            339,
        )

    def test_rejects_an_unmounted_directory(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo("", (8, 49))

    def test_rejects_autofs_without_storage(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(AUTOMOUNT, (8, 49))

    def test_rejects_old_device_even_when_it_claims_rw(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD.replace("8:49", "8:1"), (8, 49))

    def test_rejects_forced_shutdown(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD.replace("sdd1 rw", "sdd1 rw,shutdown"), (8, 49))

    def test_rejects_readonly_vfs(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD.replace("rw,nosuid", "ro,nosuid"), (8, 49))

    def test_rejects_readonly_superblock(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD.replace("sdd1 rw", "sdd1 ro"), (8, 49))

    def test_rejects_wrong_filesystem(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD.replace(" - ext4 ", " - xfs "), (8, 49))

    def test_rejects_a_subdirectory_bind_mount(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD.replace("8:49 / ", "8:49 /other "), (8, 49))

    def test_rejects_a_covering_tmpfs(self):
        cover = "440 339 0:55 / /mnt/storage rw - tmpfs tmpfs rw\n"
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD + cover, (8, 49))

    def test_rejects_ambiguous_mounts(self):
        sibling = GOOD.splitlines()[1].replace("339 ", "440 ", 1) + "\n"
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(GOOD + sibling, (8, 49))

    def test_rejects_a_similarly_named_path(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(
                GOOD.replace("/mnt/storage ", "/mnt/storage\\040other "), (8, 49)
            )

    def test_rejects_malformed_mountinfo(self):
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo("339 /mnt/storage rw", (8, 49))

    def test_only_stats_the_device_node_not_storage_paths(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            mountinfo = Path(directory) / "mountinfo"
            mountinfo.write_text(GOOD)
            stat_device = Mock(
                return_value=SimpleNamespace(st_mode=stat.S_IFBLK, st_rdev=os.makedev(8, 49))
            )
            sysfs = Path(directory) / "sysdev"
            (sysfs / "8:49").mkdir(parents=True)
            (sysfs / "8:49/dev").write_text("8:49\n")
            result = self.guard.inspect_storage(
                mountinfo, Path("/dev/disk/by-uuid/" + UUID), stat_device, sysfs
            )
            self.assertEqual(result["device"], "8:49")
            stat_device.assert_called_once_with(Path("/dev/disk/by-uuid/" + UUID))

    def test_rejects_a_regular_file_at_the_device_path(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            mountinfo = Path(directory) / "mountinfo"
            mountinfo.write_text(GOOD)
            stat_device = Mock(return_value=SimpleNamespace(st_mode=stat.S_IFREG, st_rdev=0))
            with self.assertRaises(self.guard.UnsafeStorage):
                self.guard.inspect_storage(mountinfo, Path("/dev/example"), stat_device)

    def test_device_disappearance_fails_closed(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            mountinfo = Path(directory) / "mountinfo"
            mountinfo.write_text(GOOD)
            with self.assertRaises(self.guard.UnsafeStorage):
                self.guard.inspect_storage(
                    mountinfo, Path("/dev/missing"), Mock(side_effect=FileNotFoundError())
                )

    def test_rejects_storage_hidden_by_an_ancestor_overmount(self):
        root = "32 21 179:1 / / rw - ext4 /dev/mmcblk0p1 rw\n"
        storage = GOOD.splitlines()[1] + "\n"
        covering = "440 32 0:55 / /mnt rw - tmpfs tmpfs rw\n"
        with self.assertRaises(self.guard.UnsafeStorage):
            self.guard.validate_mountinfo(root + storage + covering, (8, 49))

    def test_accepts_storage_attached_to_the_visible_ancestor(self):
        root = "32 21 179:1 / / rw - ext4 /dev/mmcblk0p1 rw\n"
        parent = "440 32 0:55 / /mnt rw - tmpfs tmpfs rw\n"
        storage = GOOD.splitlines()[1].replace("339 32", "339 440") + "\n"
        self.assertEqual(
            self.guard.validate_mountinfo(root + parent + storage, (8, 49))["device"], "8:49"
        )

    def test_stale_device_node_without_kernel_device_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            mountinfo = Path(directory) / "mountinfo"
            mountinfo.write_text(GOOD)
            stat_device = Mock(
                return_value=SimpleNamespace(st_mode=stat.S_IFBLK, st_rdev=os.makedev(8, 49))
            )
            with self.assertRaises(self.guard.UnsafeStorage):
                self.guard.inspect_storage(
                    mountinfo, Path("/dev/example"), stat_device, Path(directory) / "missing-sysfs"
                )

    def test_listener_must_belong_to_the_expected_service_process(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            proc = Path(directory)
            fds = proc / "42/fd"
            net = proc / "42/net"
            fds.mkdir(parents=True)
            net.mkdir(parents=True)
            (net / "tcp").write_text(
                "header\n 0: 0100007F:08B0 00000000:0000 0A 00000000:00000000 "
                "00:00000000 00000000 1002 0 4242\n"
            )
            (fds / "3").symlink_to("socket:[9999]")
            self.assertFalse(self.guard.listener_owned_by(42, proc))
            (fds / "3").unlink()
            (fds / "3").symlink_to("socket:[4242]")
            self.assertTrue(self.guard.listener_owned_by(42, proc))

    def run_watch_with(self, mount_text, device_present=True):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            root = Path(directory)
            mountinfo = root / "mountinfo"
            mountinfo.write_text(mount_text)
            sysfs = root / "sysdev"
            (sysfs / "8:49").mkdir(parents=True)
            (sysfs / "8:49/dev").write_text("8:49\n")
            stat_device = Mock(
                return_value=SimpleNamespace(st_mode=stat.S_IFBLK, st_rdev=os.makedev(8, 49))
            )
            if not device_present:
                stat_device.side_effect = FileNotFoundError()
            inspect = self.guard.inspect_storage
            with patch.object(
                self.guard,
                "inspect_storage",
                side_effect=lambda: inspect(mountinfo, Path("/dev/example"), stat_device, sysfs),
            ), patch.object(self.guard, "MAINTENANCE", root / "maintenance"), patch.object(
                self.guard, "RunLog", return_value=Mock()
            ), patch.object(self.guard, "service_action") as action:
                self.assertEqual(self.guard.main(["--watch"]), 0)
                return [call.args for call in action.call_args_list]

    def test_watch_retries_an_absent_mount_when_the_uuid_device_is_live(self):
        actions = self.run_watch_with(ROOT_MOUNT)
        self.assertEqual([args[0] for args in actions], ["stop", "start"])
        self.assertEqual(actions[1][2], "mnt-storage.mount")

    def test_watch_waits_for_a_missing_device_without_mounting(self):
        actions = self.run_watch_with(ROOT_MOUNT, device_present=False)
        self.assertEqual([args[0] for args in actions], ["stop"])

    def test_watch_never_overmounts_a_shutdown_or_wrong_or_autofs_mount(self):
        for mounted in (AUTOMOUNT + OLD, GOOD.replace("8:49", "8:1"), AUTOMOUNT):
            with self.subTest(mount=mounted):
                actions = self.run_watch_with(mounted)
                self.assertEqual([args[0] for args in actions], ["stop"])

    def test_watch_does_not_mount_over_existing_submounts_or_unsafe_ancestors(self):
        descendant = ROOT_MOUNT + "44 32 0:55 / /mnt/storage/child rw - tmpfs tmpfs rw\n"
        readonly = ROOT_MOUNT.replace("/ / rw", "/ / ro")
        for mounted in (descendant, readonly):
            with self.subTest(mount=mounted):
                self.assertEqual([args[0] for args in self.run_watch_with(mounted)], ["stop"])


class MigrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.installer = load_module("odroid-storage-install.py", "storage_install_tests")

    def test_retires_only_storage_mount_and_swap_and_prepares_wd_swap(self):
        source = (
            "# keep this history\n"
            "UUID=root / ext4 defaults 0 1\n"
            "UUID=" + UUID + " /mnt/storage ext4 defaults,x-systemd.automount 0 2\n"
            "/mnt/storage/odroid-rt/swapfile none swap sw,pri=1,noauto 0 0\n"
            "UUID=other /mnt/other ext4 defaults 0 2\n"
            "/swapfile none swap defaults 0 0\n"
        )
        result = self.installer.update_fstab(source)
        self.assertIn("UUID=root / ext4 defaults 0 1\n", result)
        self.assertIn("UUID=other /mnt/other ext4 defaults 0 2\n", result)
        self.assertIn("/swapfile none swap defaults 0 0\n", result)
        active = [
            line.split()
            for line in result.splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        self.assertFalse(any(row[1] == "/mnt/storage" for row in active))
        self.assertFalse(any(row[0] == "/mnt/storage/odroid-rt/swapfile" for row in active))
        wd = [row for row in active if row[0] == "/mnt/wd500/odroid-rt/swapfile"]
        self.assertEqual(len(wd), 1)
        self.assertEqual(
            wd[0][3], "sw,pri=4,nofail,noauto,x-systemd.requires-mounts-for=/mnt/wd500"
        )

    def test_fstab_migration_is_idempotent(self):
        first = self.installer.update_fstab("UUID=root / ext4 defaults 0 1\n")
        self.assertEqual(self.installer.update_fstab(first), first)

    def test_removes_old_reboot_and_periodic_sftp_jobs_only(self):
        source = (
            "*/20 * * * * /home/anton/diskbench/collect.sh\n"
            "@reboot /home/anton/.local/state/ts-owner/start.sh\n"
            "@reboot sleep 30; " + SCRIPT + "\n"
            "*/2 * * * * " + SCRIPT + "\n"
            "# old note " + SCRIPT + "\n"
        )
        result = self.installer.update_crontab(source)
        self.assertIn("/home/anton/diskbench/collect.sh", result)
        self.assertIn("/home/anton/.local/state/ts-owner/start.sh", result)
        self.assertIn("# old note " + SCRIPT, result)
        self.assertNotIn("*/2 * * * * " + SCRIPT, result)
        self.assertNotIn("@reboot sleep 30; " + SCRIPT, result)

    def test_cron_migration_is_idempotent(self):
        source = "*/20 * * * * /home/anton/diskbench/collect.sh\n"
        self.assertEqual(self.installer.update_crontab(source), source)

    def test_unexpected_sftp_cron_arguments_require_reconciliation(self):
        with self.assertRaises(ValueError):
            self.installer.update_crontab("*/2 * * * * " + SCRIPT + " --custom\n")

    def test_snapshot_restores_content_mode_and_absence(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            root = Path(directory)
            path = root / "config"
            path.write_text("original\n")
            path.chmod(0o640)
            before = self.installer.snapshot(path)
            path.write_text("changed\n")
            path.chmod(0o600)
            self.installer.restore(path, before)
            self.assertEqual(path.read_text(), "original\n")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o640)
            missing = root / "missing"
            empty = self.installer.snapshot(missing)
            missing.write_text("new")
            self.installer.restore(missing, empty)
            self.assertFalse(missing.exists())

    def test_snapshot_preserves_symlink_without_following_it(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            path = Path(directory) / "masked"
            path.symlink_to("/dev/null")
            before = self.installer.snapshot(path)
            path.unlink()
            self.installer.restore(path, before)
            self.assertTrue(path.is_symlink())
            self.assertEqual(os.readlink(path), "/dev/null")

    def test_helper_retires_usb_swap_and_migrated_bot_units_without_losing_custom_units(self):
        source = (
            "WD500_UNITS=(\n"
            "  mnt-wd500.mount\n  caddy.service\n  pm2-www-data.service\n"
            "  actions.runner.alex-mextner-ExpenseSyncBot.odroid.service\n"
            "  docker.service\n  custom-local.service\n)\n"
            "STORAGE_UNITS=(\n  mnt-storage.mount\n"
            "  'mnt-storage-odroid\\x2drt-swapfile.swap'\n)\n"
        )
        result = self.installer.update_recovery_helper(source)
        self.assertIn("custom-local.service", result)
        self.assertIn("docker.service", result)
        self.assertIn("'mnt-wd500-odroid\\x2drt-swapfile.swap'", result)
        self.assertIn("'odroid-storage-sftp.service'", result)
        self.assertNotIn("pm2-www-data.service", result)
        self.assertNotIn("caddy.service", result)
        self.assertNotIn("actions.runner.alex-mextner-ExpenseSyncBot.odroid.service", result)
        self.assertNotIn("'mnt-storage-odroid\\x2drt-swapfile.swap'", result)
        self.assertEqual(self.installer.update_recovery_helper(result), result)

    def test_activation_keeps_a_transient_recovery_endpoint_until_its_definition_is_retained(self):
        runner = Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
        with patch.object(self.installer, "command", runner), patch.object(
            self.installer, "Path", return_value=SimpleNamespace(is_file=lambda: False)
        ), self.assertRaises(ValueError):
            self.installer.activate(Mock(), True)
        self.assertFalse(
            any(call.args[0][:2] == ["systemctl", "stop"] for call in runner.call_args_list)
        )

    def test_partial_install_rollback_restores_files_when_units_do_not_exist(self):
        with tempfile.TemporaryDirectory(prefix="odroid-storage-test-", dir="/tmp") as directory:
            root = Path(directory)
            config = root / "mnt-storage.mount"
            config.write_text("original\n")
            before = self.installer.snapshot(config)
            config.write_text("partial replacement\n")
            after = self.installer.snapshot(config)
            manifest = root / "manifest.json"
            manifest.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "host": "odroidn2",
                        "cron_before": "old cron\n",
                        "cron_after": "old cron\n",
                        "files": {str(config): {"before": before, "after": after}},
                    }
                )
            )
            manifest.chmod(0o600)

            class RootOwnedManifestPath(type(Path())):
                def stat(self, *args, **kwargs):
                    info = super().stat(*args, **kwargs)
                    if self.name == "manifest.json":
                        return SimpleNamespace(st_uid=0, st_mode=info.st_mode)
                    return info

            def fake_command(args, log, input_text=None, allowed=(0,)):
                if args[:2] == ["systemctl", "stop"]:
                    raise RuntimeError("Stopping a missing unit is an error")
                output = "not-found\n" if args[:2] == ["systemctl", "show"] else ""
                return SimpleNamespace(returncode=0, stdout=output, stderr="")

            with patch.object(self.installer, "Path", RootOwnedManifestPath), patch.object(
                self.installer, "ALLOWED", {str(config)}
            ), patch.object(
                self.installer, "read_crontab", return_value="old cron\n"
            ), patch.object(self.installer, "command", side_effect=fake_command):
                self.installer.rollback(SimpleNamespace(backup=directory), Mock())
            self.assertEqual(config.read_text(), "original\n")


class UnitSyntaxTests(unittest.TestCase):
    def test_systemd_accepts_the_real_units_with_offline_dependencies(self):
        import shutil
        import subprocess

        if shutil.which("systemd-analyze") is None:
            self.skipTest("systemd-analyze is unavailable on this CI platform")
        with tempfile.TemporaryDirectory(
            prefix="odroid-storage-unit-test-", dir="/tmp"
        ) as directory:
            fixture = Path(directory)
            units = fixture / "etc/systemd/system"
            units.mkdir(parents=True)
            names = [
                "mnt-storage.mount",
                "odroid-storage-sftp.service",
                "odroid-storage-health.service",
                "odroid-storage-health.timer",
            ]
            for name in names:
                shutil.copyfile(ROOT / "scripts" / name, units / name)
            for name in [
                "sysinit.target",
                "basic.target",
                "timers.target",
                "shutdown.target",
                "local-fs.target",
                "umount.target",
            ]:
                (units / name).write_text("[Unit]\nDescription=Offline verification dependency\n")
            (units / "systemd-journald.socket").write_text(
                "[Socket]\nListenDatagram=/run/systemd/journal/socket\n"
            )
            for name in ["usr/bin/python3", "home/anton/bin/rclone"]:
                path = fixture / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("#!/bin/sh\nexit 0\n")
                path.chmod(0o755)
            result = subprocess.run(
                ["systemd-analyze", "--root=" + str(fixture), "--man=no", "verify"] + names,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
