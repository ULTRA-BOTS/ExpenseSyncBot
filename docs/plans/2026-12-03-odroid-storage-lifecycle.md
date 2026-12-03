# Odroid Storage Lifecycle Implementation Plan

> For agentic workers: use superpowers:executing-plans for this already delegated implementation.
> Parent review precedes host installation, commits and publication.

**Goal:** Restore SFTP and make disk reappearance independent of kernel disk letters.
**Architecture:** UUID device → native mount → foreground SFTP; metadata admission and
slow bounded restart replace cron directory probes.
**Tech Stack:** systemd 257, Python 3.8-compatible standard library, Bash, Bun test wrapper.
**Spec:** docs/specs/2026-12-03-odroid-storage-lifecycle.md

## Global Constraints

No host reboot, physical detach, fsck, key replacement, outbound notification or current-boot
swap activation. Preserve unrelated config and the installed November 20 service exclusions.
The parent owns live recovery, quarantine, runtime containment and deployment approval.

## Review Focus

- A reappeared UUID must not authorize the old device's still-mounted filesystem.
- An overmount or autofs placeholder must never expose a bare directory through SFTP.
- A rollback must refuse to overwrite configuration changed after this installation.
- Legacy USB swap activation must remain retired without attempting unsafe current swapoff.
- Temporary authentication used for verification must be removed from memory as well as disk.

## Task 1: admission and systemd lifecycle

- [x] Add real failing fixtures for the original stale mount and related unsafe cases.
- [x] Implement root-owned preflight and bounded metadata health mode.
- [x] Add device-bound mount, foreground service and health timer; verify offline syntax.
- [x] Run the focused test file and review actual output.

## Task 2: migration and operations

- [x] Add failing configuration preservation and rollback tests.
- [x] Implement explicit installation with private backup manifest and exact rollback.
- [x] Preserve the installed recovery-helper changes; retire USB swap and prepare WD swap.
- [x] Document current quarantine, deployment and authenticated/restart/mount verification.
- [x] Hand the uncommitted diff to the parent for review; no host application or publication.
