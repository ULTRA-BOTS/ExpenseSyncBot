# expensesyncbot: archived Odroid worktrees

Private recovery snapshots captured on 2026-12-05. Archival refs do not indicate merge, release, or deployment.

Original project: https://github.com/alex-mextner/ExpenseSyncBot

## Restore

Each `sources/<id>/payload/source-NNN.tar.gz` is a standard gzip-compressed POSIX tar. Extract all numbered parts into a new empty directory. `worktree/` contains the exact available noncredential working files, symlinks and modes. `original-gitfiles/` contains inert original Git pointer bytes; do not activate old absolute pointers. `git-metadata/` contains available raw copied worktree metadata. The JSON manifest records all index stages, deletions, source identities and hashes.

Opaque credential/local-data files are excluded from Git and, where applicable, retained separately by same-filesystem atomic rename. Any generated-directory exclusion or originally missing Git metadata is explicit in the source manifest. Original state and index trees are pinned under `refs/wip/odroid-backup-20261205/` as listed in `index.json`.

| Source | Original branch | Original HEAD |
|---|---|---|
| [b82a919fdf26](sources/b82a919fdf26/manifest.json) | `ea1add7273ea205a7afbbbc127b6222dff1771f5` | `ea1add7273ea205a7afbbbc127b6222dff1771f5` |
| [456bdded14b7](sources/456bdded14b7/manifest.json) | `2a1cd196d0e2ccfe46cf44200eb93de8856d302a` | `2a1cd196d0e2ccfe46cf44200eb93de8856d302a` |
| [18533640a28f](sources/18533640a28f/manifest.json) | `dev/-6` | `897241dce037d0e61fced8cba1ea45a4bfab1bae` |
| [a37262b05832](sources/a37262b05832/manifest.json) | `dev/---eg-10-7` | `7966ff9fbb515d5822e12aeffe3584e7cfcd3ef3` |
| [88574d4e0f5f](sources/88574d4e0f5f/manifest.json) | `metadata missing` | `unavailable` |
| [0ef9de06f964](sources/0ef9de06f964/manifest.json) | `f2f0c70c0de5dca120a6cbf2dcc6231d744503e8` | `f2f0c70c0de5dca120a6cbf2dcc6231d744503e8` |
| [1306276a2de7](sources/1306276a2de7/manifest.json) | `c9afcd4416835a3c0c6b02d6b0ae1da70a4d358e` | `c9afcd4416835a3c0c6b02d6b0ae1da70a4d358e` |
| [327e318779ff](sources/327e318779ff/manifest.json) | `19d2a6fed91e336a1167c2491f05c3fe84c6676a` | `19d2a6fed91e336a1167c2491f05c3fe84c6676a` |
| [89d699b745c4](sources/89d699b745c4/manifest.json) | `42fee3bf5fcf8136ce3f648b2ca6a0591a629d8f` | `42fee3bf5fcf8136ce3f648b2ca6a0591a629d8f` |
| [141e9b78d961](sources/141e9b78d961/manifest.json) | `5c74bef12e648136dc6e196709f2cb2b45a615c9` | `5c74bef12e648136dc6e196709f2cb2b45a615c9` |
| [b62904424d07](sources/b62904424d07/manifest.json) | `worktree-fix-ai-error-handling` | `e83dd88c11934c863d1962681367dd6edef10410` |
| [0c6b9342ce98](sources/0c6b9342ce98/manifest.json) | `worktree-fix-currency-input` | `fe6092e0503be1b6cafe9d76cf4a2926098867c7` |
| [c339f189723e](sources/c339f189723e/manifest.json) | `fix/ai-agent-timeout-fallback` | `19d2a6fed91e336a1167c2491f05c3fe84c6676a` |
| [59a4b5bb99d5](sources/59a4b5bb99d5/manifest.json) | `worktree-streaming-receipt-scanner` | `e295126b7f05cbaaab11aa4d868c2dc414a3195e` |
| [6e88e07f3be3](sources/6e88e07f3be3/manifest.json) | `fix/test-runner-118-20260913` | `c9afcd4416835a3c0c6b02d6b0ae1da70a4d358e` |
| [766061c38812](sources/766061c38812/manifest.json) | `fix/miniapp-release-blockers-20261002` | `de2c9855c1347226863608e9bef0c7c2a95e0a22` |
| [d6a34d76634c](sources/d6a34d76634c/manifest.json) | `fix-forgejo-refs` | `8351dd31571acc371fcccb521529e87a368f3d68` |
| [f2ebf25c37a4](sources/f2ebf25c37a4/manifest.json) | `fix/fx-calculator-117-20260913` | `4c1f13823044a8d753efb96afa5c408416dfe280` |
| [e72c6e7e633a](sources/e72c6e7e633a/manifest.json) | `feat/budget-setup-ux-123` | `f1027dfe5d35a9b7ea00600408a40b0d29678fc7` |
| [d9fbbbb2b5a7](sources/d9fbbbb2b5a7/manifest.json) | `fix/ai-providers-106` | `deaaaacd6b939698934bc6d260dc47ae3d02cd6c` |
