#!/usr/bin/env python3
# Install the reviewed storage lifecycle with private backups and guarded targeted rollback.
import argparse
import base64
import hashlib
import json
import os
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

SOURCE = Path(__file__).resolve().parent
UUID = "8da3f69e-6c2d-4028-8a0e-c344f0922fbb"
DEVICE_UNIT = r"dev-disk-by\x2duuid-8da3f69e\x2d6c2d\x2d4028\x2d8a0e\x2dc344f0922fbb.device"
OLD_SWAP = r"mnt-storage-odroid\x2drt-swapfile.swap"
WD_SWAP = r"mnt-wd500-odroid\x2drt-swapfile.swap"
SFTP = "odroid-storage-sftp.service"
CRON_SCRIPT = "/home/anton/.config/storage-sftp/sftp-start.sh"
FSTAB_MARKER = "# odroid-storage lifecycle: WD swap starts on the next WD mount, not this install."
WD_ROW = (
    "/mnt/wd500/odroid-rt/swapfile none swap "
    "sw,pri=4,nofail,noauto,x-systemd.requires-mounts-for=/mnt/wd500 0 0"
)
UNITS = (
    "mnt-storage.mount",
    SFTP,
    "odroid-storage-health.service",
    "odroid-storage-health.timer",
)
FILES = {"/etc/systemd/system/" + name: name for name in UNITS}
FILES["/usr/local/libexec/odroid-storage-preflight.py"] = "odroid-storage-preflight.py"
FILES["/etc/systemd/system/" + WD_SWAP + ".d/10-quarantine.conf"] = "odroid-wd-swap-quarantine.conf"
LINKS = {
    "/etc/systemd/system/"
    + DEVICE_UNIT
    + ".wants/mnt-storage.mount": "/etc/systemd/system/mnt-storage.mount",
    "/etc/systemd/system/mnt-storage.mount.wants/" + SFTP: "/etc/systemd/system/" + SFTP,
    "/etc/systemd/system/timers.target.wants/odroid-storage-health.timer": "/etc/systemd/system/odroid-storage-health.timer",
    "/etc/systemd/system/mnt-wd500.mount.wants/" + WD_SWAP: "/run/systemd/generator/" + WD_SWAP,
    "/etc/systemd/system/" + OLD_SWAP: "/dev/null",
    "/etc/systemd/system/mnt-storage.automount": "/dev/null",
}
OLD_LINK = "/etc/systemd/system/" + DEVICE_UNIT + ".wants/" + OLD_SWAP
RUNTIME_MASKS = (
    "/run/systemd/system/mnt-storage.mount",
    "/run/systemd/system/mnt-storage.automount",
)
ALLOWED = (
    set(FILES)
    | set(LINKS)
    | set(RUNTIME_MASKS)
    | {
        "/etc/fstab",
        "/usr/local/sbin/odroid-disk-recover",
        OLD_LINK,
    }
)


def update_fstab(text):
    kept = []
    for line in text.splitlines():
        row = line.split()
        if line == FSTAB_MARKER:
            continue
        if (
            len(row) >= 2
            and not line.lstrip().startswith("#")
            and (
                row[1] == "/mnt/storage"
                or row[0] in {"/mnt/storage/odroid-rt/swapfile", "/mnt/wd500/odroid-rt/swapfile"}
            )
        ):
            continue
        kept.append(line)
    return "\n".join(kept).rstrip("\n") + "\n" + FSTAB_MARKER + "\n" + WD_ROW + "\n"


def update_crontab(text):
    kept = []
    for line in text.splitlines(keepends=True):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            kept.append(line)
            continue
        fields = stripped.split(None, 1 if stripped.startswith("@") else 5)
        command = fields[-1] if len(fields) in (2, 6) else ""
        if command in {CRON_SCRIPT, "sleep 30; " + CRON_SCRIPT}:
            continue
        if CRON_SCRIPT in command:
            raise ValueError("Unexpected SFTP cron command; reconcile it explicitly")
        kept.append(line)
    return "".join(kept)


RECOVERY_LOG_HEADER = '# >>> odroid-storage private run log >>>\ncase "${TMPDIR:-/tmp}" in\n  /tmp|/tmp/*) odroid_log_parent="${TMPDIR:-/tmp}" ;;\n  *) odroid_log_parent=/tmp ;;\nesac\nodroid_log_dir=$(mktemp -d "$odroid_log_parent/odroid-disk-recover.XXXXXXXX") || exit 1\nodroid_log_file="$odroid_log_dir/run.log"\n(umask 077; : > "$odroid_log_file") || exit 1\nexec > >(tee -a "$odroid_log_file") 2> >(tee -a "$odroid_log_file" >&2)\nodroid_log_started=$SECONDS\n# shellcheck disable=SC2329 # Invoked indirectly by the EXIT trap below.\nodroid_log_finish() {\n  local odroid_log_status=$?\n  printf \'%s complete exit=%s elapsed=%ss log=%s\\n\' "$(date -Is)" "$odroid_log_status" "$((SECONDS - odroid_log_started))" "$odroid_log_file"\n  return "$odroid_log_status"\n}\nprintf \'%s start log=%s\\n\' "$(date -Is)" "$odroid_log_file"\ntrap \'odroid_log_finish\' EXIT\n# <<< odroid-storage private run log <<<\n'


def update_recovery_helper(text):
    exclusions = {
        "caddy.service",
        "pm2-www-data.service",
        "actions.runner.alex-mextner-ExpenseSyncBot.odroid.service",
        OLD_SWAP,
    }

    def change_array(name, addition):
        nonlocal text
        pattern = r"(?ms)^" + name + r"=\(\n(.*?)^\)"
        match = re.search(pattern, text)
        if not match:
            raise ValueError("Recovery helper lacks " + name)
        lines = [
            line
            for line in match.group(1).splitlines()
            if line.strip().strip("'\"") not in exclusions
        ]
        if addition not in {line.strip().strip("'\"") for line in lines}:
            lines.append("  '" + addition + "'")
        text = text[: match.start(1)] + "\n".join(lines) + "\n" + text[match.end(1) :]

    change_array("WD500_UNITS", WD_SWAP)
    change_array("STORAGE_UNITS", SFTP)
    if "# >>> odroid-storage private run log >>>" not in text and "set -uo pipefail\n" in text:
        text = text.replace("set -uo pipefail\n", "set -uo pipefail\n\n" + RECOVERY_LOG_HEADER, 1)
    return text


def snapshot(path):
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return {"kind": "absent"}
    common = {
        "mode": stat.S_IMODE(metadata.st_mode),
        "uid": metadata.st_uid,
        "gid": metadata.st_gid,
    }
    if stat.S_ISLNK(metadata.st_mode):
        return dict(common, kind="symlink", target=os.readlink(path))
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > 1024 * 1024:
        raise ValueError("Refusing unsupported configuration file: " + str(path))
    return dict(common, kind="file", data=base64.b64encode(path.read_bytes()).decode("ascii"))


def restore(path, state):
    if path.exists() and path.is_dir() and not path.is_symlink():
        raise ValueError("Refusing to replace directory: " + str(path))
    if state["kind"] == "absent":
        if path.is_symlink() or path.exists():
            path.unlink()
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(prefix=".odroid-storage-", dir=str(path.parent))
    temporary = Path(temporary_name)
    try:
        if state["kind"] == "symlink":
            os.close(descriptor)
            temporary.unlink()
            temporary.symlink_to(state["target"])
            if os.geteuid() == 0:
                os.lchown(str(temporary), state["uid"], state["gid"])
        else:
            with os.fdopen(descriptor, "wb") as output:
                output.write(base64.b64decode(state["data"]))
                output.flush()
                os.fsync(output.fileno())
                os.fchmod(output.fileno(), state["mode"])
                if os.geteuid() == 0:
                    os.fchown(output.fileno(), state["uid"], state["gid"])
        os.replace(str(temporary), str(path))
    finally:
        if temporary.is_symlink() or temporary.exists():
            temporary.unlink()


def file_state(data, mode=0o644):
    return {
        "kind": "file",
        "mode": mode,
        "uid": 0,
        "gid": 0,
        "data": base64.b64encode(data).decode("ascii"),
    }


def link_state(target):
    return {"kind": "symlink", "mode": 0o777, "uid": 0, "gid": 0, "target": target}


def digest(state):
    return hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()


class RunLog:
    def __init__(self):
        directory = Path(tempfile.mkdtemp(prefix="odroid-storage-install-", dir="/tmp"))
        self.path = directory / "run.log"
        descriptor = os.open(str(self.path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        self.output = os.fdopen(descriptor, "w")
        self.started = time.monotonic()
        self.write(f"start log={self.path}")

    def write(self, message):
        line = f"{datetime.now(timezone.utc).isoformat()} {message}"
        print(line, file=sys.stderr, flush=True)
        self.output.write(line + "\n")
        self.output.flush()

    def finish(self, status):
        self.write(
            f"complete exit={status} elapsed={time.monotonic() - self.started:.3f}s log={self.path}"
        )
        self.output.close()


def command(args, log, input_text=None, allowed=(0,)):
    result = subprocess.run(
        args, input=input_text, capture_output=True, text=True, timeout=35, check=False
    )
    log.write("{} exit={}".format(" ".join(args), result.returncode))
    if result.returncode not in allowed:
        raise RuntimeError("Command failed: " + " ".join(args))
    return result


def read_crontab(log):
    result = command(["crontab", "-u", "anton", "-l"], log, allowed=(0, 1))
    if result.returncode == 1 and "no crontab" not in result.stderr.lower():
        raise RuntimeError("Could not read Anton's crontab")
    return result.stdout


def write_manifest(path, manifest):
    content = json.dumps(manifest, indent=2).encode() + b"\n"
    temporary = path.with_suffix(".pending")
    restore(temporary, file_state(content, 0o600))
    os.replace(str(temporary), str(path))


def planned_changes(remove_runtime_masks):
    changes = {
        path: file_state((SOURCE / name).read_bytes(), 0o755 if path.endswith(".py") else 0o644)
        for path, name in FILES.items()
    }
    changes.update({path: link_state(target) for path, target in LINKS.items()})
    changes[OLD_LINK] = {"kind": "absent"}
    changes["/etc/fstab"] = file_state(update_fstab(Path("/etc/fstab").read_text()).encode())
    helper = Path("/usr/local/sbin/odroid-disk-recover")
    changes[str(helper)] = file_state(update_recovery_helper(helper.read_text()).encode(), 0o755)
    if remove_runtime_masks:
        for name in RUNTIME_MASKS:
            path = Path(name)
            previous = snapshot(path)
            if previous["kind"] not in {"absent", "symlink"} or (
                previous["kind"] == "symlink" and previous["target"] != "/dev/null"
            ):
                raise ValueError("Recovery mask differs from the known /dev/null symlink: " + name)
            changes[name] = {"kind": "absent"}
    return changes


def activate(log, replace_recovery):
    command(
        ["systemd-analyze", "--man=no", "verify"]
        + ["/etc/systemd/system/" + name for name in UNITS],
        log,
    )
    preflight = ["/usr/bin/python3", "/usr/local/libexec/odroid-storage-preflight.py"]
    command(preflight, log)
    recovery = (
        command(
            ["systemctl", "is-active", "--quiet", "odroid-storage-sftp-recovery.service"],
            log,
            allowed=(0, 3, 4),
        ).returncode
        == 0
    )
    if recovery and not replace_recovery:
        raise ValueError(
            "The temporary recovery endpoint is active; use --replace-recovery-service"
        )
    if recovery:
        retained = Path("/run/systemd/system/odroid-storage-sftp-recovery.service")
        if not retained.is_file():
            raise ValueError(
                "Retain the reviewed recovery unit at "
                + str(retained)
                + " before replacing a transient endpoint"
            )
        command(["systemd-analyze", "--man=no", "verify", str(retained)], log)
        command(["systemctl", "stop", "odroid-storage-sftp-recovery.service"], log)
    try:
        command(["systemctl", "start", SFTP, "odroid-storage-health.timer"], log)
        command(["systemctl", "is-active", SFTP], log)
    except (RuntimeError, subprocess.TimeoutExpired):
        command(
            [
                "systemctl",
                "stop",
                "odroid-storage-health.timer",
                "odroid-storage-health.service",
                SFTP,
            ],
            log,
        )
        if recovery:
            command(preflight, log)
            command(["systemctl", "start", "odroid-storage-sftp-recovery.service"], log)
            log.write("Permanent activation failed; temporary endpoint restarted on a safe mount")
        raise


def install(args, log):
    changes = planned_changes(args.remove_recovery_masks)
    cron_before = read_crontab(log)
    cron_after = update_crontab(cron_before)
    for path, target in changes.items():
        log.write(f"plan {path} change={snapshot(Path(path)) != target}")
    log.write(f"plan Anton crontab change={cron_before != cron_after}")
    log.write("WD swap is configured only; no swapon, swapoff, fsck, unmount or reboot is executed")
    if not args.apply:
        return
    backup = (
        Path(args.backup)
        if args.backup
        else Path("/var/lib/odroid-storage-recovery")
        / ("install-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    )
    backup.mkdir(mode=0o700, parents=True, exist_ok=False)
    manifest_path = backup / "manifest.json"
    manifest = {
        "version": 1,
        "host": "odroidn2",
        "cron_before": cron_before,
        "cron_after": cron_before,
        "files": {
            path: {"before": snapshot(Path(path)), "after": snapshot(Path(path))}
            for path in changes
        },
    }
    write_manifest(manifest_path, manifest)
    log.write(f"backup={manifest_path}")
    for path, target in changes.items():
        restore(Path(path), target)
        manifest["files"][path]["after"] = snapshot(Path(path))
        write_manifest(manifest_path, manifest)
        log.write("installed " + path)
    if cron_before != cron_after:
        command(["crontab", "-u", "anton", "-"], log, cron_after)
        manifest["cron_after"] = cron_after
        write_manifest(manifest_path, manifest)
    command(["systemctl", "daemon-reload"], log)
    if args.activate:
        activate(log, args.replace_recovery_service)
    log.write("configuration installed; no other service or active swap was changed")


def stop_loaded_units(names, log):
    loaded = []
    for name in names:
        result = command(
            ["systemctl", "show", "--property=LoadState", "--value", name], log, allowed=(0, 4)
        )
        state = result.stdout.strip()
        if state == "not-found":
            continue
        if not state or result.returncode:
            raise RuntimeError("Cannot determine unit load state: " + name)
        loaded.append(name)
    if loaded:
        command(["systemctl", "stop"] + loaded, log)


def rollback(args, log):
    manifest_path = Path(args.backup) / "manifest.json"
    metadata = manifest_path.stat()
    if metadata.st_uid != 0 or stat.S_IMODE(metadata.st_mode) & 0o077:
        raise ValueError("Rollback manifest must be root-owned and private")
    manifest = json.loads(manifest_path.read_text())
    if manifest.get("version") != 1 or manifest.get("host") != "odroidn2":
        raise ValueError("Unexpected rollback manifest identity")
    if not set(manifest["files"]).issubset(ALLOWED):
        raise ValueError("Rollback manifest contains unmanaged paths")
    conflicts = [
        path
        for path, record in manifest["files"].items()
        if digest(snapshot(Path(path))) != digest(record["after"])
    ]
    if read_crontab(log) != manifest["cron_after"]:
        conflicts.append("Anton crontab")
    if conflicts:
        raise ValueError("Newer changes require reconciliation: " + ", ".join(conflicts))
    stop_loaded_units(["odroid-storage-health.timer", "odroid-storage-health.service", SFTP], log)
    for path, record in manifest["files"].items():
        restore(Path(path), record["before"])
        log.write("restored " + path)
    command(["crontab", "-u", "anton", "-"], log, manifest["cron_before"])
    command(["systemctl", "daemon-reload"], log)
    log.write("rollback restored configuration only; no swap, old watchdog or service was started")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "rollback"))
    parser.add_argument("--apply", action="store_true", help="Write reviewed configuration")
    parser.add_argument(
        "--activate", action="store_true", help="Activate permanent SFTP after preflight"
    )
    parser.add_argument(
        "--backup", help="New private backup directory, or rollback backup directory"
    )
    parser.add_argument("--remove-recovery-masks", action="store_true")
    parser.add_argument("--replace-recovery-service", action="store_true")
    args = parser.parse_args(argv)
    log = RunLog()
    status = 1
    try:
        if os.geteuid() != 0 or socket.gethostname() != "odroidn2":
            raise ValueError("Run this host installer as root on odroidn2")
        if args.activate and not args.apply:
            raise ValueError("--activate requires --apply")
        if args.action == "rollback":
            if not args.backup or not args.apply:
                raise ValueError("Rollback requires --backup and --apply")
            rollback(args, log)
        else:
            install(args, log)
        status = 0
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        log.write(f"failed {type(error).__name__}: {error}")
    finally:
        log.finish(status)
    return status


if __name__ == "__main__":
    sys.exit(main())
