# Odroid storage and SFTP lifecycle

Restore Anton's SFTP storage after a USB disk reconnect without restarting the host.
The filesystem UUID identifies the disk; kernel letters such as sda and sdd are temporary.

## Design

Use a native UUID-bound mount and an anton-owned foreground rclone service. The device starts
the mount; the mount starts SFTP. Device or mount disappearance stops SFTP before unmount.
A root-owned preflight checks only mountinfo, the UUID device-node identity and its live sysfs device number. It rejects
autofs alone, a stale device, read-only mounts and shutdown filesystems without reading storage.
A low-rate metadata health check stops an unsafe endpoint; it never enumerates storage or
repairs a filesystem. An absent mount with a live device and safe ancestors is retried
without covering any existing mount. Service crashes and unexpected clean exits retry
with bounded exponential delay.

The legacy alternative, cron plus ls through autofs, caused overlapping blocked reads and did
not track the reappeared device. Retaining cron with a lock would reduce overlap but would
leave lifecycle and readiness ambiguous. Native unit dependencies are the chosen design.

## Constraints

- No host reboot, physical detach, filesystem repair command, key replacement or outbound message.
- Preserve localhost port 2224 and existing authorized-key and host-key paths.
- Preserve the installed November 20 exclusion of Caddy, PM2 and the old bot runner.
- Retire USB storage swap activation. Prepare the existing WD500 4 GiB swap for future boot at
  priority 4, below zram priority 5; do not activate it during current containment.
- The old zero-used kernel swap and private quarantine mount remain until a later ordinary boot.
  Current zswap memory containment must remain until that kernel entry disappears.
- Source preparation and hermetic tests run on Ubuntu. Heavy suites run only through CI/RunPod.
- Installation is explicit, backed up and reversible; no host changes during source preparation.

## Acceptance

Reject all unsafe mount fixtures; preserve unrelated fstab and cron entries; validate unit
syntax offline. After reviewed installation, authenticate a tiny SFTP put/get/hash/remove;
prove service crash restart and mount stop/start ordering without physical unplug or reboot.
Preserve the original host fingerprint and revoke any temporary smoke-test key after testing.
