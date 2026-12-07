# Bank proposal validation and UI review dispositions

This donor resolves validation and card findings from the completed native review of candidate tree `7811ba4af296a40d97347f02b9e73b5b7691cbac`. The full review had 12 usable calls and no degraded roles; its release result was **failed**. These focused results do not replace final integration, the next native review or the real-data rollout gate.

## Finding-by-finding disposition

| Finding | Change | Regression evidence |
| --- | --- | --- |
| Missing positive labels disappeared from the replay denominator. | Bind every label before metrics. Missing positives remain known-positive opportunities and conservative misses. Emit resolved/missing/ambiguous coverage and private unresolved-label detail. | Actual replay CLI: missing label remains known positive, detected 0, missed 1, coverage incomplete. |
| External IDs were treated as globally unique across connections. | Optional connectionId qualifies identity. Resolve only exactly one matching transaction. Legacy labels resolve only if unique in the input; reports explicitly state that identity outside that input remains unknown. No first-match or cross-connection fallback. | Actual replay CLI: ambiguous legacy IDs, qualified correct/incorrect connection, missing qualified connection, unique legacy compatibility. |
| Impossible history dates could enable proposals. | Require finite UTC parsing and exact YYYY-MM-DD round-trip in addition to shape validation; reject before writes. | Actual mode CLI against isolated SQLite: 2020-99-99, 2020-02-30 and 2021-02-29 rejected, proposals remain disabled; real leap date accepted. |
| A correct expense after the first three matches was inaccessible. | Three buttons per page, visible range/count, previous/next match controls, source-preserving versioned callbacks, bounded page validation. Candidate expenses restricted to proposal group. | Traverse seven candidates over three pages; link fourth through actual callback handler without creating an expense; invalid pages/source/message and foreign expenses rejected. |
| Recorded card showed old payload amount/category after an expense edit. | Display current linked same-group expense amount/currency/category. Keep original bank amount and evidence separately labelled. Missing/foreign linked expense yields unavailable status rather than stale saved facts. | Render changed, missing and foreign expense; verify current values/escaping and unchanged payload/category; no foreign facts. |

## RED and GREEN receipts

Private build-host temporary logs, not production evidence:

- Tooling RED: /tmp/finbot-348-validation-ui-red.log — 1 pass / 9 fail / 51 assertions, including actual erroneous settings writes for impossible dates.
- UI RED: /tmp/finbot-348-ui-red.log — 22 pass / 4 fail / 92 assertions.
- Final focused GREEN: /tmp/finbot-348-validation-ui-final-tests.log — 41 pass / 0 fail / 246 assertions across four files.
- TypeScript: /tmp/finbot-348-validation-ui-refactor-typecheck.log — tsc --noEmit, exit 0.
- Biome: six affected src files clean; git diff --check clean. Scripts are outside repository Biome scope.

Functional changes were preserved before refactoring as /tmp/finbot-348-validation-ui-functional.patch, SHA-256 `2d565ce9350b322dea297207b8d47a61287d1d803f9c7dec95e608123e50d1d7`.

## Complexity refactor disposition

The actual global Rig checker reported nine errors across owned callback, card and inspector functions. Helpers now separate callback authorization/navigation/confirmation/choices; card status/evidence/navigation; and inspector parsing/date/source counts.

The same checker, default configuration and thresholds (cognitive 15, cyclomatic 20) reports exit 0, zero errors/warnings/incomplete analyses across:

- scripts/replay-bank-proposals.ts
- scripts/set-bank-proposals-mode.ts
- scripts/operator-finbot-348-preflight.ts
- src/bot/commands/bank/proposal-callbacks.ts
- src/services/bank/proposal-card.ts
- src/tooling/bank-proposal-validation.test.ts

Receipts: /tmp/finbot-348-validation-ui-complexity-before.json and /tmp/finbot-348-validation-ui-complexity-after.json. The non-gating codehygiene model has advisory coverage limitations; gating complexity/file analysis is complete. No threshold, configuration, hook or review stamp was changed.

## Integration requirements

Preserve the other donor's renderBoundCard delivery isolation and import-isolation regression. This lane only adds optional page argument pass-through in proposal-service.ts; it does not replace persistence/delivery semantics.

Immutable private labelled data was not edited. Rerun the hardened replay after all functional changes are integrated. Historical full-suite/replay counts are not evidence for the final tree. No feature push, normal commit, PR, production write, notification or rollout was performed by this donor.
