# Odroid storage SFTP operations

The Toshiba filesystem is identified by UUID `8da3f69e-6c2d-4028-8a0e-c344f0922fbb`.
Linux assigns names such as `/dev/sda` and `/dev/sdd` as devices appear. A USB reconnect can
assign a new name while old kernel references still exist. Configuration uses the UUID and
checks its current major/minor device number instead of assuming a disk letter.

## Lifecycle

The UUID device wants `mnt-storage.mount`; that mount wants `odroid-storage-sftp.service`.
The mount binds to the device, and SFTP binds to and starts after the mount. The service runs
foreground rclone as `anton`, listening only on `127.0.0.1:2224`. Existing authorized keys
and the existing host key remain in `/home/anton/.config/storage-sftp/`; installation never
copies or changes them. The existing Tailscale route continues to forward to this listener.

A root-owned Python preflight reads mountinfo, the UUID block-node identity and its live
sysfs device number. It rejects autofs alone, an old device, read-only or shutdown ext4,
a subtree bind, and an ambiguous or hidden mount. It never lists, stats or opens a path
inside `/mnt/storage`. Readiness checks the actual service process's socket inode in
`/proc`, so an unrelated listener cannot satisfy readiness.

SFTP restarts after both crashes and unexpected clean exits, with delays of 10, 20, 40,
80 and then 160 seconds. An explicit systemctl stop suppresses that immediate restart.
The two-minute metadata timer can start it again when storage is safe; use the maintenance
procedure below when an intentional stop should persist. Each check is a single bounded
oneshot; there are no overlapping directory probes. A live UUID with no mount is retried
on this timer after a failed initial mount job. Existing wrong, shutdown or autofs mounts,
child mounts, and unsafe ancestor mounts are never covered by that retry.

The native mount has a 300-second job deadline and 90-second mount-command deadline.
It is device-driven and `nofail`, so an absent or late disk does not gate boot.
There is no automatic fsck command in this configuration. An ordinary ext4 mount can
perform normal journal recovery and metadata writes. Physical I/O failures can persist
even while mount flags are writable; metadata checks cannot certify disk media or repair
a failing disk, cable, power supply or USB bridge.

## December 3 recovery state

This boot retained a zero-used legacy swap file after the original filesystem entered
forced shutdown. Recovery moved that old mount to:

```text
/run/odroid-storage-quarantine/stale
```

The current `/mnt/storage` uses the reappeared UUID device. The old kernel swap entry and
private quarantine must remain isolated until a later ordinary host boot. No reboot is
required or performed by this change.

The runtime zswap containment and root cgroup writeback restriction belong to the live
recovery procedure. Do not disable them while the old kernel swap entry remains. The
installer never changes zswap, cgroups, the quarantine, active swap, or other service
namespaces.

Persistent USB-storage swap activation is removed and its old unit is masked. The existing
4 GiB WD500 swap file is prepared at priority 4, below zram priority 5. It is wanted by the
WD500 mount and is not started by the installer. A unit condition blocks it while
`/run/odroid-storage-quarantine` exists; the condition clears naturally at a later ordinary
boot when `/run` is recreated.

## Reviewed installation

Run on Odroid as root from a copy of these reviewed scripts. Preview is the default:
it creates only its private diagnostic log in `/tmp`, reads current configuration,
and does not change mounts, services, swap or cron.

```bash
python3 scripts/odroid-storage-install.py install \
  --remove-recovery-masks --replace-recovery-service
```

Before replacement, retain the exact reviewed temporary unit definition at
`/run/systemd/system/odroid-storage-sftp-recovery.service` and reload systemd. Its original
transient definition can be garbage-collected on stop; the installer requires the retained
file and verifies its syntax before interrupting the endpoint.

The explicit install below writes targeted configuration, saves private originals and a
manifest under `/var/lib/odroid-storage-recovery/install-<UTC timestamp>/`, reloads systemd,
verifies the installed units and checks the mount. It then replaces the temporary recovery
service with the permanent service. Startup must produce its own localhost listener within
10 seconds. If activation fails after stopping the temporary endpoint, the installer stops
the permanent units and restarts the temporary endpoint only after a fresh safe-mount check.

```bash
python3 scripts/odroid-storage-install.py install --apply --activate \
  --remove-recovery-masks --replace-recovery-service
```

`--remove-recovery-masks` removes only the two known `/run/systemd/system/mnt-storage.*`
symlinks to `/dev/null`; it refuses any other content at those paths. The old automount
is permanently masked. An unexpected SFTP cron command requires reconciliation rather
than broad deletion. Only the old exact SFTP startup jobs are removed; Tailscale and
diskbench cron entries remain.

Without `--activate`, configuration is installed and systemd reloaded without starting
the new SFTP endpoint or timer. Neither mode starts disk swap. The installer does not run
the general `odroid-disk-recover` helper, whose existing notification path is unrelated
to this installation.

All operational scripts show their private `/tmp/.../run.log` path at start and finish,
record outcomes and preserve exit status. Source and tests contain no credential material.

## Verification after installation

1. Check `systemctl status mnt-storage.mount odroid-storage-sftp.service`, its journal,
   `/proc/self/mountinfo`, and the localhost listener. Confirm UUID identity and a new
   process owned by Anton.
2. Authenticate using the existing Nextcloud key, or a temporary test key added without
   replacing the original key list. Transfer a uniquely named tiny file, download it,
   compare its SHA-256 and delete only that test file. Preserve the host-key fingerprint.
   Rclone loads authorized keys into memory: after removing a temporary key, restart the
   service and prove that key is rejected.
3. Send SIGKILL to only the permanent service's main process. Verify a new main PID and
   successful authenticated access after the configured delay. Repeat with SIGTERM if
   checking unexpected clean termination; `Restart=always` covers both.
4. During maintenance, stop the current healthy `mnt-storage.mount` normally. Confirm
   SFTP and its listener stop first. Start the mount and confirm SFTP returns automatically.
   Never unmount the quarantine or physically unplug a disk for this check.
5. Verify no new kernel I/O errors, no writes or usage growth on the legacy swap, and no
   duplicate cron-started rclone. WD swap must remain inactive during this containment boot.

A logical mount stop/start tests dependency ordering and automatic service return. It is
not proof of a physical USB removal event; report that distinction. A controlled udev
readiness test requires its own reviewed, device-specific procedure.

## Maintenance and rollback

To keep the metadata timer from restarting SFTP during a deliberate maintenance stop:

```bash
touch /run/odroid-storage-maintenance
systemctl stop odroid-storage-health.timer odroid-storage-health.service odroid-storage-sftp.service
```

After the healthy mount is ready, remove only that maintenance marker and start the
permanent service and timer. Do not use this procedure to detach the quarantine.

Rollback restores only the captured files, symlinks and Anton crontab. It checks every
current state against the installed manifest first and refuses to overwrite newer edits.
It stops the new endpoint/timer and reloads systemd, but starts no old service, swap or
watchdog:

```bash
python3 scripts/odroid-storage-install.py rollback --apply \
  --backup /var/lib/odroid-storage-recovery/install-<UTC timestamp>
```

Review the manifest before rollback. It restores the pre-install configuration, which
can include the historical USB-swap entry and paused cron comments. Keep current runtime
containment intact and deliberately choose the safe endpoint to resume; do not infer that
restoring old configuration repairs a filesystem.

## Source verification

The focused tests execute production Python functions against independent mountinfo and
configuration fixtures and validate the real systemd units in an offline root:

```bash
bun test src/tooling/odroid-storage.test.ts
bun test src/tooling/odroid-disk-recover.test.ts
```

Run each bounded file independently on Ubuntu. Full application suites, coverage and other
heavy gates belong in the established CI/RunPod workflow, never on Odroid.
