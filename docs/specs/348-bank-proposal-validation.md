# Issue 348 — subscription and month-end validation

Source-freeze record (2026-12-07): **all known financial findings passed ordinary native review in run f68dd792714d5f1a and were published in PR 355. CI then identified two intentional JSON stdout calls, three test-only pathname check/read pairs and a credential-correlation false positive. The bounded corrections passed 7,117 isolated tests, required gates and a new actual production-copy confirmation.** Fresh native review of those incremental corrections, green CI, exact-head Stage QA and the separate production cutover remain release gates. No live enablement occurred during validation. This document contains aggregate findings only; private financial evidence stays outside the repository.

## What was checked

The original read-only bank history request covered the selected window 2026-09-01 through 2026-12-04 for 12 accounts. Its 696 normalized bank transactions expanded into 1,050 movement legs; 1,039 legs belonged to the known accounts and 11 external counterpart legs were excluded. A transfer can have two legs, so the larger number does not represent extra purchases.

The independent evaluation labels cover 2026-11-01 through 2026-12-03. The earlier September and October history is available to the detector, but proposals in that earlier period do not have complete independent labels and are not counted as correct. There are 101 reviewed labels, including 17 subscription charges supported by receipts or user-authored ledger entries and 42 ordinary purchases supported by independent receipts or ledger evidence. Other labels remain usage bills, plausible patterns or unresolved cases.

The earlier 15-positive report grew to 17 only after an existing user-authored subscription entry was found for two previously pattern-only renewals. This is a change in evidence certainty, not a new bank-history fetch.

A separate read-only request then added 2026-06-01 through 2026-08-31, extending the selected bank-history window to June–December. The target cohort, existing transaction identities, labels, reviewed seeds and thresholds were kept unchanged. Neither selected window establishes a bank retention limit or proves that all available history was examined. The metadata counts below describe the original September–December snapshot.

## Frozen original-window benchmark

The following table records the original v4 benchmark on the same November–December labelled cohort for every mode. The paired replay after the generic corrections reproduces the three-cycle and assisted rows, including their cohort proposal payloads. The two-cycle row remains an exploratory baseline, not the default acceptance mode.

| Mode | Proposals in labelled period | Known subscription charges identified | Known ordinary purchases proposed as subscriptions | Proposals still unresolved |
| --- | ---: | ---: | ---: | ---: |
| Two observed cycles, plus explicit descriptor evidence | 17 | 11 / 17 | 0 / 42 | 6 |
| Three observed cycles, plus explicit descriptor evidence | 11 | 8 / 17 | 0 / 42 | 3 |
| Three cycles plus independently reviewed prior evidence | 16 | 13 / 17 | 0 / 42 | 3 |

Across the original v4 September–December history, the corresponding proposal counts were 31, 14 and 19. The additional 14, 3 and 3 proposals precede the independently labelled period. They must not be counted as successful predictions.

Zero observed errors on the 42 known ordinary purchases is not a precision guarantee. Unresolved proposals remain unresolved. Rules were refined using this same dataset; there is no independent holdout measurement.

## Paired earlier-history experiment and generic corrections

Adding the earlier history exposed a causal detector defect: a cold monthly chain could be interrupted by an older singleton carrying an unsupported longer-period hypothesis. The correction recognizes independently observed fixed-price calendar evidence while withholding the subscription identity. It does not choose the first competing stream, merge contracts, lower occurrence thresholds or relabel the cohort.

All identification counts in this paired table refer to the fixed 2026-11-01–2026-12-03 labelled cohort. Zero newly unresolved proposals is a statement about that cohort, not every historical candidate.

| Mode on the same extended input | Known subscription charges before correction | After correction | Known ordinary purchases proposed after correction | New unresolved proposals in the labelled cohort |
| --- | ---: | ---: | ---: | ---: |
| Three observed cycles plus explicit descriptor evidence | 5 / 17 | 8 / 17 | 0 / 42 | 0 |
| Three cycles plus independently reviewed prior evidence | 12 / 17 | 13 / 17 | 0 / 42 | 0 |

There were no newly lost known positives in the labelled cohort. Outside that cohort, the correction produced three additional calendar candidates. They remain unlabelled and are not counted as successful identification. In the exploratory two-cycle diagnostic, one earlier candidate was added and one withdrawn; neither change is a verified success.

The original-window three-cycle and assisted cohort results and payloads remained unchanged. The four assisted identification gaps below remain unresolved. The paired outputs use the same input, label and seed files for each before/after comparison; the final detector implementation hash is `08a17ad8c916c351e095b097243597419e3dd0aa6a59a5db640e55ae4d9e52bf`.

Synthetic controls also exposed a separate primary-path defect: dense daily same-price purchases could form accidental monthly chains. The generic correction requires an informative quiet calendar phase for unconfirmed learned evidence, using the existing calendar tolerance. It applies to established-series context and off-cycle feedback as well as direct detection. The focused controls reject daily and weekly purchase sequences and later extra debits, preserve separate monthly phases on the third and seventeenth, and keep explicit bank descriptions and direct confirmed renewals as independent evidence. An off-cycle hypothesis does not become confirmed history merely because the detector emitted it.

This is a conservative heuristic, not proof of a subscription contract. Busy or overlapping same-price activity can remain unclassified. Calendar evidence can support a recurring-charge proposal while its relationship to a specific subscription stays unknown; recording that expense must not bind it to an arbitrary known series. Month-end residual accounting remains independent of subscription classification.

### Meaning of the evidence-assisted mode

Nine explicit seeds represent user-authored subscription history, paid subscription receipts or advance renewal notices that existed before the later decision. Each seed carries an observation date. The engine cannot use a seed before that date or use it to classify its own source debit.

This is a separate scenario with reviewed evidence. It does not measure automatic mailbox parsing and must not be described as bank-only performance. The implementation accepts validated persisted evidence; importing an owner's existing history requires a separately validated, explicit bootstrap. No runtime mailbox integration is implied by this experiment.

### Remaining identification gaps

The four remaining assisted misses are:

- Too few product-specific observations behind a shared app-store descriptor.
- A plan change charged under a generic processor/provider descriptor.
- A known service whose bank descriptor changed.
- A subscription product first identified within the examined window, hidden behind a shared app-store descriptor; this is not a claim about its first-ever purchase.

The bank fields do not safely distinguish all of these from one-off purchases at the first occurrence. Broad provider matching would also mix usage credits and unrelated app purchases. These are unresolved identification gaps, not accepted exceptions hidden from the gate.

## Identification is separate from notification need

The identification replay deliberately removes final expense links and does not pass current expenses to the detector. It measures whether the charge could be recognized as recurring, independently of whether the user had already recorded it.

It cannot establish the recall of necessary expense prompts. The history is a final settled snapshot, not a timestamped log of bank arrival, hold transitions and user actions. Some labelled charges were recorded manually, and a later reconciliation repaired the ledger. The experiment cannot reconstruct whether a prompt would still have been needed at each actual arrival time. The four identification misses must therefore not be described as four definitely missed notifications.

A separate current-state check uses the final supplied ledger and source links. It found nine merchant cards requiring reconciliation, zero immediately recordable cards and no already-linked transaction IDs included in residual amounts. Those monthly results were deeply equal across the four paired three-cycle/assisted runs on the original and extended inputs. Nineteen reviewed ambiguity hints make the uncertain sources reviewable. Without those known hints, the same leftovers could look like new spending; the result is not evidence that arbitrary manual aggregates can already be reconciled automatically.

## Metadata observed in the original snapshot

| Observed metadata | Coverage / interpretation |
| --- | --- |
| Explicit normalized hold state | 696 / 696 transactions; one authorization remained on hold |
| Merchant object | 314 / 696 |
| MCC | 313 / 696 |
| Original invoice amount/currency | 221 / 1,050 movement legs |
| Exact purchase reference on a currency conversion | 275 references |
| Raw bank records | 1,185 records across account history responses |
| Raw repeat-payment and automatic-transfer action fields | Present but null in every raw record; not recurring authorization proof |
| Recurring agreement ID, card-network MIT subtype or RRN | Not exposed by the observed normalized feed |

The data path must preserve hold state and original invoice currency. A generic UI status such as pending or confirmed is not bank settlement evidence. A confirmed row without a valid expense or receipt link requires reconciliation.

Card-network recurring and merchant-initiated classifications documented for merchants are not automatically available in a consumer bank export. MCC describes merchant business activity and cannot establish a subscription product or personal spending category on its own.

## Implemented financial and detection safeguards

- Separate payment streams per connection, account, raw service descriptor, original currency and calendar anchor; multiple streams from one provider remain possible. Approved display aliases can group month-end totals without merging API credits into subscription evidence.
- Calendar continuation can vary in price when the history is unambiguous. New variable-price phases among frequent unrelated purchases require stronger evidence.
- Calendar month ends and small booking delays preserve the intended anchor. Monthly, quarterly, six-month and annual intervals are supported in synthetic scenarios. The real experiment uses selected September–December and June–December histories with a fixed November–December labelled cohort; it does not validate every longer billing period in real data.
- Explicit whole-word subscription descriptions can produce a first-charge candidate without inventing a billing period. Weak substrings do not turn unrelated merchant names into subscription evidence.
- Overlapping exact series matches retain an unknown relationship. A reviewed seed and a learned history merge only through the same series key or explicit shared source identity. Independent calendar evidence does not mutate those streams or invent a series key, anchor, baseline amount or billing period.
- Changed amounts and off-cycle payments use factual wording. They do not assert an upgrade, downgrade or relationship to an arbitrarily selected existing series.
- Source identity deduplication, real expense/receipt links, explicit refunds, holds and own-account transfers are handled before monetary aggregation. Explicit refund references work without a merchant description; an unresolvable currency relationship blocks the affected debit.
- An ambiguous refund affects possible earlier debit sources, not all future renewals. It cannot silently erase later calendar evidence.
- Month-end totals use one merchant/topic aggregate across accounts. A common original currency is retained; mixed currencies aggregate into EUR only with dated conversion evidence.
- Already matched sources are marked and excluded from the amount. Recognizing a subscription alone does not prove a prompt was delivered or an expense was recorded.
- The monthly threshold is strictly above USD 10 for the merchant total. Unknown FX leaves a blocked review with native amounts and a nullable aggregate rather than a guessed sum.
- Actual linked bank settlement amounts take precedence over general quotes. Purchase and refund settlements are valued separately, so a refund at a different exchange rate cannot be approximated by prorating the original debit. Historical quotes must be dated on or before each cash movement, at most four calendar days earlier, and unambiguous.
- The monthly key includes each residual source as a connection-qualified external identity, so identical external IDs from different connections cannot collide and late-booked debits can produce a new residual after a previous aggregate was recorded.
- Possible existing manual expenses are checked in original invoice currency, actual bank settlement currency and unambiguous linked settlement representations. They remain reviewable and cannot be recorded again until resolved. An explicit new-expense resolution never overrides a real existing source link.
- Original invoice fields are selected as complete pairs from one metadata level. Native monetary precision is preserved, including three-decimal currencies; USD and EUR totals retain cent precision. Gross subscription price remains separate from the expense residual after refunds.

## Verification and rollout decision

The focused detector checks passed **75 tests / 126 assertions** across the original 45-case suite, 15 financial representation regressions and 15 continuity/density regressions. The private report writer passed **3 tests / 11 assertions**, including replacement of an existing 0644 file and rejection of a destination symlink. Total focused detector/writer verification: **78 tests / 137 assertions**. These bounded files are not a full repository suite.

The integrated source passed the approved non-test TypeScript and Biome checks; Biome checked 555 files without warnings or changes. Knip 6.51.1 reported the same 15 findings as the verified base, with zero introduced findings; its exit code 1 is retained, not described as a clean Knip run. Separately, the integrated Sheet sync/delivery file passed 55 tests / 531 assertions, including reversed and transitive row-order cases. At this earlier checkpoint, the full suite was blocked by the observed RunPod HTTP 402 and unavailable funding. The owner subsequently authorized clvm/home and CI; the completed full-suite result is recorded in the December 5 appendix below.

Keep live enablement disabled. The independent sample still contains identifiable misses and unresolved products, and necessary-notification recall is not reconstructible from the available snapshot. The implementation and reviewed bootstrap contract can proceed through code review while the live gate remains held.

## Reproducing the offline analysis

Use a private input and a private output path outside the repository:

```sh
bun scripts/replay-bank-proposals.ts \
  --input /private/bank-input.json \
  --labels /private/subscription-labels.json \
  --seeds /private/subscription-evidence-seeds.json \
  --output /private/replay-report.json
```

The script does not access a database, a bank or Telegram. It emits aggregate counts to stdout and writes the detailed private report through a newly created 0600 temporary file and atomic replacement. An existing destination symlink is rejected, and replacement never writes through a final symlink target. Input, label, seed, detector implementation and replay-evaluator hashes are included. Every label remains in its cohort denominator; missing or ambiguous transaction identities are reported as incomplete coverage. Connection-qualified labels resolve only to that exact connection. Legacy unqualified labels resolve only when unique within the supplied input, with that limited scope stated explicitly. Do not commit the private fixtures or report.


## 2026-12-05 owner feedback and revised detection

The owner clarified that uncertainty belongs in the bot card; the owner can classify a
source as subscription, manual top-up, one-off or unknown. Classification alone must
not write expenses. A manual top-up is tracked without inferring a fixed billing date.
Feedback is scoped to the bank connection, account, exact merchant descriptor and
original currency. An explicit new subscription can supply evidence before its
interval has been established. The owner also confirmed manual, irregular replenishment
for the relevant telecom merchant. This confirmation is not retroactively counted
as information available in the earlier historical replay.

The revised detector allows one missing monthly cycle under a bounded fixed-price
history and treats weak digital-service subscription suffixes, plausible provider
description changes and new prices among established product streams as questions,
not certain subscription contracts. Generic provider names cannot borrow the price
range of unrelated API credit purchases.

The same immutable 1,802-row input and 101 labelled examples were evaluated again.
The cohort remains November 1 through December 3; these are candidate-identification
counts (including questions), not proven successful notifications.

| Mode | Known subscriptions reached | Ordinary purchases proposed | Known usage charges proposed | Other/uncertain candidates |
| --- | ---: | ---: | ---: | ---: |
| Bank history only | 15 / 17 | 0 / 42 | 0 / 5 | 4 |
| With 9 previously reviewed series seeds | 17 / 17 | 0 / 42 | 0 / 5 | 4 |

The same four remaining candidates comprise one usage-based recurring service bill,
two plausible subscriptions and a manual replenishment clarified by the owner.
Unlabelled earlier candidates have not been independently established as correct.
The full-history counts are 70 bank-only proposals and 72 evidence-assisted proposals;
those counts are not precision denominators. This is still a development dataset,
not an untouched holdout. The current monthly snapshot has nine review-required
cards, zero directly actionable cards and zero leakage of already linked IDs.

Replay implementation hash: 7bfd7200be3ccc114fdae7c47f26ccf68322ca1a9603c44bedfe634769644cd4.
The replay hash now includes the payment-purpose helper as well as the original
detector/data/types files. Known usage charges are reported separately.

Full isolated test suite on owner-approved clvm:
`TEST_CONCURRENCY=6 nice -n 10 bun run test` — 276 files, 6,871 passed, 0 failed (60.75 seconds; completed December 5 at 22:06 UTC).
TypeScript and Biome checks completed successfully. Review reproduced offset-timestamp ordering and annual-source reuse defects; both were corrected and covered with three additional regression tests. The subsequent replay retains the same cohort counts. The test gate uses CI or the
approved server runner; RunPod is no longer required. The three initial full-suite
failures were inaccurate Google Sheets test responses and an outdated credential
allowlist expectation; the actual response validation remains enabled.

Production's read-only inventory contained only 420 bank rows at inspection, versus
1,802 movement legs in the historical research input. The historical projection uses
bank-local days; the runtime normalizer can use UTC dates, so transplanting the
pseudonymized projection without checking real identities and date normalization
would not be safe. The private bootstrap now supports scoped owner feedback,
including manual top-up decisions, and checks source identity before import.
Neither this report nor passing offline tests proves that the actual target database
has received the reviewed evidence. Keep live mode disabled until the real target
preflight, import, post-import read-only reconciliation and release gates succeed.

## 2026-12-06 integration and operator handoff

The feature was integrated onto current main `5d0d5d577a70e16eeae9a88c33671879686c808a`
without reverting the third Claude credential from PR 350. The original working tree
and its native checkpoint remain preserved separately.

Purpose and subscription-relation decisions now validate the current bank source before
writing feedback or changing a subscription series. Failed relation saves leave no partial
feedback or series change. That validation also applies after the owner has answered the
purpose question; a later bank correction cannot make a stale card authoritative.

The December 6 frozen candidate, before subsequent native-review corrections, passed the isolated full suite on clvm:
`TEST_CONCURRENCY=6 nice -n 10 bun run test` — **277 files, 6,891 tests, zero failures**,
exit 0, 64.71 seconds. `bun run type-check` completed with exit 0 after correcting an
optional-property test fixture. `bun run lint` checked 558 files without changes or
warnings; the changed test fixture was also checked after its correction.

For that historical candidate, Knip 6.51.1 was run with both root and Mini App dependencies against the integration and
an independent clean worktree at the actual main commit above. Each run exited 1 with
the same 15 existing findings; no findings were introduced or removed. Neither run had
a configuration-loader error. This is a baseline comparison, not a claim of clean Knip.

The operator handoff supplies a read-only inspector for the actual stored production
rows. Its execution is pinned to a clean reviewed commit and bundled-code digest; it
exports aggregate diagnostics and hashes, never bank rows or merchant/account identifiers.
The inspector and shell launcher were checked with five offline tests / twenty assertions,
shell syntax validation, successful code-only preparation, and rejection of dirty or
mismatched source before production contact. The public handoff contains no owner-specific
merchant label.

The native staged review of tree `7811ba4af296a40d97347f02b9e73b5b7691cbac` completed all **12 calls** (four roles over three diff passes), with no degraded roles. Its result was **failed**, with genuine financial, delivery, validation and card defects. A completed review is not release approval. The subsequent ordinary checkpoint commit was rejected by a separate global Rig complexity gate with **44 errors**. That gate is distinct from the passing Biome result above; no hook or threshold was bypassed.

The full-suite, TypeScript, Biome and Knip results above are historical receipts for that candidate, not for the corrected integration.

A separate donor corrected manual-payment feedback precedence: inherited manual top-up classification must not override a more specific confirmed subscription series from the same provider. Seven synthetic regressions passed. Replay on the same immutable input retained 15/17 bank-only and 17/17 evidence-assisted identification, 0/42 ordinary purchases, 0/5 usage charges, four unresolved candidates, and monthly 9 review-required / 0 actionable / 0 matched-source leakage. This is donor evidence, not a fresh evaluation of the final combined tree.

Production inspection, evidence/feedback bootstrap, corrected native staged review, CI and stage QA remain separate gates. Neither passing source tests nor a successful read-only inspection authorizes live mode. Historical candidate recall and limitations remain as reported above; corrections do not create new ground truth.

## 2026-12-07 corrected integration baseline

The financial, validation/UI, provider/enrichment, repository and normalization corrections were combined on main `5d0d5d577a70e16eeae9a88c33671879686c808a`. The exact staged tree `9cd3f5db4dcffa8cb79ff081deff267e33e86976` is preserved in the private native checkpoint `961cf088066ab647c966d9f00b951adb9e48d287`. This checkpoint is not a normal reviewed release commit.

This combined baseline passed the required isolated suite: **279 files / 6,955 tests / zero failures**, 66.22 seconds, using `TEST_CONCURRENCY=6 nice -n 10 bun run test`. TypeScript exited 0; Biome checked 561 files cleanly. The actual global Rig index check exited 0 with zero error-level findings and no incomplete gating analysis; four file-length warnings remain. No limits or configuration were changed. The staged diff secret scan found no leaks. Fresh Knip 6.51.1 runs on the combined baseline and a separate clean worktree at the same main commit each exited 1 with the same 15 findings and zero introduced findings.

The hardened replay used unchanged input, 101 labels and nine reviewed seeds. All **101 labels resolve uniquely within that supplied input**, with zero missing or ambiguous labels. All labels use the legacy unqualified form, so this does not establish uniqueness outside the supplied input. The new evaluator retains unresolved labels in denominators rather than silently excluding them.

All historical candidate payloads and the complete current-state result are deeply equal to the preceding core-refactor baseline. The labelled cohort remains **15/17** subscriptions reached from bank history, **17/17** with the reviewed seeds, **0/42** ordinary purchases proposed, **0/5** known usage charges proposed and **four unresolved candidates**. Month-end remains nine review-required cards, zero actionable cards and zero already-linked source IDs in residual totals.

- Detector implementation SHA-256: `f4aa0cc5f2c81d78e14d0e01678d503a843493ed72e27929242d8dfd729560f7`.
- Replay evaluator SHA-256: `050ad120fd94e71180533df8ea75d3d0682efc174cc1f658725362a0579aad26`.
- Private report SHA-256: `45b206882be16056195f24ed4ff3408baa7e22e950bafaa3f6bbaf4eec95b2a0`.

A subsequent requirement audit found one remaining bot interaction gap: when several existing subscription series are plausible, the person needs a bounded picker for the specific existing series, in addition to new/unknown choices. That follow-up is isolated from this preserved baseline. A separate bootstrap follow-up validates linked-row conflicts during dry run as well as apply and checks the legacy notification switch. The inspector now exposes that switch alongside proposal notifications; its ordinary and compiled isolated regression tests pass without database changes or app credentials. All follow-ups require final combined gates before the next native staged review. Production remains disabled; none of these development measurements proves zero future false prompts or arrival-time notification recall.

## 2026-12-07 final bounded follow-ups

The concrete existing-series picker, off-cycle price preservation, bootstrap preview/apply parity and inspector switch diagnostics are integrated. The picker retains New/Unknown/Back and reaches every existing series through bounded pages. Choosing Same outside the selected series' calendar preserves its regular price; an explicit scheduled amount-change answer can update the gross baseline. Bootstrap validates current bank facts in both preview and apply, retains coherent invoice pairs, rejects active notification paths and cannot replace newer runtime facts with conflicting archive rows.

The original native findings are mapped by transcript part, role and original location to current functions and regression evidence in [348-native-review-dispositions.md](348-native-review-dispositions.md). Their status is addressed in source, awaiting closing native verification.

Frozen patch SHA-256 receipts:

- Existing-series picker: `e6718c6e68a0e91298af3d578342eacee431ab475b41bc50fd989c941edd347e`.
- Off-cycle price delta: `ad5d31944f4a7d7877b4b1c34ce8821d463e17c560017e31efcfa0a7f8dc7ad1`.
- Bootstrap parity: `ef7c0fd27096c7926fbd7fcac4374cc1c8ab444db791bbbe5d55bf90fd937efd`.
- Inspector legacy-switch diagnostics: `e0eb45b17363ed5d4987e097e0242a630dfe77261807d10b06d0669b76eea023`.

The preceding combined source at staged tree `ee19105c2c0064b3b80d854d883bbe18160245c4` passed the isolated project runner on clvm: **280 files / 7,017 tests / zero failures**, 65.78 seconds, using `TEST_CONCURRENCY=6 nice -n 10 bun run test`. Type-check exited 0. Project Biome checked **562 files** cleanly. An additional optional scripts-only Biome invocation processed zero files because the existing repository configuration excludes scripts; this is not counted as a passing check and no configuration was changed.

The actual global staged Rig gate exited 0: zero errors, four file-length warnings, zero incomplete gating analyses. Its separate non-gating code-hygiene advisory has partial coverage. Complexity limits remain cognitive 15 / cyclomatic 20. Knip 6.51.1 on this final source reports the same 15 findings as the separately provisioned clean main baseline, with zero introduced or removed findings; both exit 1. The staged diff secret scan exited 0 with no leaks. Private engineering receipts are under `/tmp/finbot-348-final-gates-20261207-2zyi4tr4/` on clvm.

The final hardened replay ran the actual CLI against the immutable 1,802-row input, 101 labels and nine seeds. The complete report equals the hardened baseline after excluding only the implementation hash and new `relatedSeriesOptions` metadata. Monetary values, source identities, classifications, coverage and all remaining payload fields are unchanged. Label coverage is 101/101 uniquely resolved in the supplied input, zero missing/ambiguous; all labels remain legacy-unqualified, so broader identity coverage is not implied. The labelled cohort remains **15/17 bank-only**, **17/17 evidence-assisted**, **0/42 ordinary purchases**, **0/5 usage charges**, and **four unresolved candidates**. Monthly results remain nine review-required cards, zero actionable cards and zero matched-source leakage.

- Detector implementation for that snapshot SHA-256: `7d3c6c2e038ec85999cd546c8a892c7b0ab412cdc89c5328c7147d0055d42278`.
- Evaluator SHA-256: `050ad120fd94e71180533df8ea75d3d0682efc174cc1f658725362a0579aad26`.
- Private report for that snapshot SHA-256: `9366dfcff47e9141e3df2894eb238893288c051232290b69ed9f4723c3edb8b0`.

A real launcher `--prepare` run built the current standalone inspector and verified its bundle without contacting production. Its manifest identifies the same detector implementation, explicitly reports the development checkout as dirty, and cannot authorize `--run`. The concrete execution command must pin the eventual clean ordinary reviewed commit.

At that checkpoint, only documentation was updated after those combined source gates. The final staged snapshot still requires its own native review and normal commit hooks. Production enablement remains blocked on the distinct runtime-identity/data validation and release gates.

## 2026-12-07 stale-calendar follow-up

A targeted closing check found that a persisted January confirmation could outrank a more recent observed February regular charge when resolving a scheduled March amount change. The detector now carries the actual prior regular observation, the repository gives that current evidence precedence over a stale stored seed, and a unique Same callback reanalyses inside its transaction. The frozen four-file delta has SHA-256 `dcfd81ba39fbc83b3c975dedb0975e83874ff95830a241322576dd23bc722797`. Regression coverage includes unique and picker flows. The integrated calendar correction passed the isolated full suite at staged tree `d31e79d17bb534cd5187f4f891e9e754a5f48e52`: **280 files / 7,020 tests / zero failures**, 65.30 seconds. Type-check exited 0; Biome checked 562 files cleanly. The actual global staged Rig gate exited 0 with zero errors, four file-length warnings and zero incomplete gating analyses; the separate non-gating code-hygiene advisory remains partially covered. Knip 6.51.1 retains the same 15 baseline findings with no delta. The exact staged diff secret scan found no leaks. Receipts are under `/tmp/finbot-348-final-gates-20261207-qvh17bki/` on clvm.

The final actual-CLI replay completed successfully against the unchanged input, labels and seeds. All report fields remain identical to the hardened baseline except the implementation hash and explicit existing-series option metadata. The same 15/17 bank-only, 17/17 evidence-assisted, 0/42 ordinary, 0/5 usage, four unresolved and monthly 9/0/0 results remain; label coverage is still 101/101 unique within the supplied input.

- Current detector implementation SHA-256: `e019896f34d27250caa8b0730970e8a6e59e243b4cbc3eb5e1d9ddff0b89f644`.
- Evaluator SHA-256: `050ad120fd94e71180533df8ea75d3d0682efc174cc1f658725362a0579aad26`.
- Current private report SHA-256: `f73982d9eaca67e4ed09a846d040cf00a85818bdb82a094814d0b70328634cf0`.

Only these documentation receipts were updated after the final source gates. The closing native review must bind the resulting exact staged snapshot. The ordinary reviewed commit and runtime-data release validation remain distinct prerequisites.

## 2026-12-07 own-transfer and archived-credit safeguards

The bootstrap now uses the runtime own-transfer path for canonical transfers, preserving quiet skipped semantics instead of creating pending expense evidence. It validates both transfer legs and their account scope. Before removing a current unlinked credit counterpart, preview and apply compare the archived amount, currency and runtime-aware date with the current bank row; the write transaction checks again immediately before cleanup. A concurrently changed counterpart rolls the entire operation back. Existing matched credit expenses remain preserved.

The two bounded deltas are `ab20439e22b04ccde8ee3e8b5b61b272961a4d33843d746b49bef1c3196823b6` and `e9745c5371a88277dc44781325c7d6470ff9c360fe369dcb446a47d6d3675127`. Their combined source at tree `ecdab8df4c9a7906c16ea01d497d27d3cf7e386c` passed **280 files / 7,033 tests / zero failures** in 66.62 seconds. Type-check and project Biome passed. The actual global staged Rig gate has zero errors, four file-length warnings and zero incomplete gating analyses; configuration and limits are unchanged. Knip retains the same 15 baseline findings and the exact staged diff secret scan found no leaks. Engineering receipts are under `/tmp/finbot-348-final-gates-20261207-x89_1z0m/` on clvm.

A fresh actual-CLI replay after both bootstrap changes completed in 8.97 seconds. The original input, 101 labels and nine reviewed seeds remained byte-identical. The full report SHA-256 is still `f73982d9eaca67e4ed09a846d040cf00a85818bdb82a094814d0b70328634cf0`; detector and evaluator hashes are unchanged from the preceding section. The same 15/17 bank-only, 17/17 evidence-assisted, 0/42 ordinary, 0/5 usage, four unresolved and monthly 9/0/0 results remain. These are cohort recognition and current-state results, not proof of arrival-time notification accuracy or an independent holdout.

This section is a documentation-only change after those source gates. Native closing review is still pending: the normal automatic plan has no available required UX seat. An explicitly approved exception may preserve one ordinary checkpoint with review pending; such a checkpoint is not a clean native review, publication permission, production inspection or release approval. Runtime bootstrap reconciliation and live notification enablement remain separately gated.

## 2026-12-07 canonical runtime replay and final calendar correction

The canonical runtime projection contains 1,210 rows: 592 own transfers and 618 ordinary transactions. It preserves the same 101 reviewed labels and 17 positive charges, including the original cohort's boundary charge whose runtime date is October 31. The earlier 1,802-row research projection is retained for comparison; its movement rows and date conventions must not be copied directly into runtime storage.

A canonical replay exposed a real calendar defect: a booking rollover could make the fallback for a missing cycle compare raw month numbers instead of the expected anchored calendar dates. The generic correction uses the same anchored calendar semantics as regular-cycle matching. The frozen two-file delta is `f48b18cbcd16cc8dcf3d694d008317ac039c2872ce7494c380d0b85b7370995d`. Its canonical comparison adds exactly the previously missed known renewal, removes no proposal, changes no existing proposal and leaves monthly results unchanged.

The combined source at tree `bf3659173a5fd4aabc3e5aeed4de37bb0a0364cb` passed **280 files / 7,040 tests / zero failures**, 64.42 seconds. Type-check and project Biome passed. The actual global staged Rig gate has zero errors, four file-length warnings and zero incomplete gating analyses; limits and configuration were not changed. Knip remains exactly equal to the 15-finding main baseline. The staged secret scan passed. Receipts are under `/tmp/finbot-348-final-gates-20261207-2o_cgn7k/`.

The actual CLI was then rerun from the combined source on unchanged canonical input, labels and nine original evidence anchors. Its entire report equals the frozen donor result: **15/17 bank-only**, **17/17 with independently supported prior evidence**, **0/42 ordinary purchases**, **0/5 usage bills**, and **four unresolved candidates**. All 101 connection-qualified labels resolve uniquely in the supplied input, with zero missing or ambiguous labels. The nine-anchor scenario is supported by existing receipt, subscription and billing-period provenance; an eight-seed variant aligned only to bank source days is an ablation, not the primary result. The historical nine-seed filename still contains “diagnostic” and does not define the evidence status. These measured scenarios do not establish an independent holdout or zero future false prompts.

- Current detector implementation SHA-256: `dbed939fd8ca2a6bab153cac11bcc077c65be50573c44da1e0968c64da0fa83c`.
- Canonical report SHA-256: `6995f2105a9deef55c704f52e693f2497aea8c6233984f948f87df1fe1973ac2`.
- Evaluator SHA-256: `050ad120fd94e71180533df8ea75d3d0682efc174cc1f658725362a0579aad26`.
- The repeated original research replay also retains its payloads and counts; only the implementation hash changed. Its new report SHA-256 is `06eec92672a8d973ab58fba9389c6f92d3700be3266bf34b331fa17a5acd186e`.

A separate actual production inspection opened the database in read-only, query-only transaction mode and reported zero database changes. It observed 426 stored bank rows, 273 overlapping candidate rows and 937 missing candidate rows. There are 126 date-only divergences and no amount, currency, sign, account or invoice divergence; 85 same-group expense links are valid and none is dangling. Both notification paths are quiet, and migrations 060/061 are absent. A runtime bootstrap must preserve current rows and links, prepare only the missing rows, and pass target-bound validation. No import, migration, enablement or deployment has been performed by this inspection.

Only this documentation receipt was changed after the combined source gates. The final snapshot still needs its own native closing review or an explicitly approved local checkpoint with review pending. Read-only reconciliation and benchmark success do not authorize rollout.

## 2026-12-07 second native review and bounded corrections

The normal native review `88bc594acf57bc5b` completed twelve usable calls over four roles and three passes, with zero failed calls or degraded roles. Its result was failed: 35 finding entries map to 21 distinct invariants. The normal `--commit` path created ordinary checkpoint `54b5afed913aa3863486dfb64d2a3667853768cb`, whose parent is main `5d0d5d577a70e16eeae9a88c33671879686c808a`. This checkpoint preserves a completed review with open findings; it is not release approval. No hatch, push, PR or deployment was used to preserve it.

The corrections cover financial ownership during Sheet edits/deletions, truthful rollback counts, atomic expected-table checks, coherent invoice metadata, strict bootstrap dates and transfer identities, linked/refunded residual matching, public merchant privacy, accessible source pagination, late purpose answers, local-calendar feedback and stable live-card confirmation. The runtime and standalone inspector now collect settlement evidence using the stored bank calendar date. A separate real-data compatibility case preserves unsupported invoice currency strings as metadata while keeping monetary calculations gated by supported currencies. The source changes and regression evidence were independently read before integration. Their status remains addressed in source, awaiting a fresh closing native review.

The combined source at tree `8f7c8ee4d81cefca32f13b6b79acb933d673ca26` passed **281 isolated test files / 7,093 tests / zero failures**, in 61.71 seconds, with `TEST_CONCURRENCY=6 nice -n 10 bun run test`. TypeScript and project Biome exited 0. The actual staged Rig gate exited 0 with zero errors, two existing file-length warnings in changed files, and zero incomplete gating analyses. Advisory code-hygiene coverage is reported separately and is not represented as a complete pass. Limits and configuration are unchanged. Knip 6.51.1 is exactly equal to the previously verified main baseline with 15 existing issues; both exit 1. The staged secret scan exited 0. The source snapshot was identical before and after the gates; receipts are under `/tmp/finbot-348-final-gates-20261207-2l1zbcw1/` on clvm.

A production-copy shadow also exposed byte-level repeat-import drift: JSON merge-patch removed nullable bank metadata even when the incoming snapshot was unchanged. The bounded `b14e0c79f476e2fc938d8ececd6d0374590a40cb9609a192b98bc582038c4e9c` correction preserves identical raw snapshots while retaining invoice-reset logic for changed observations. The full bootstrap regression compares every stored source column after preview and repeated apply. A second bounded guard, `6a071aef05422aa0780a5f2b1f771980ddd3ad6c49f9afd41800971a4bb2f6c4`, preserves unchanged transfer classification metadata without rebuilding its property order. Contrary evidence and conflicting purchase references retain their existing checks. All 1,210 canonical rows are unchanged on repeat in the local bootstrap check. The 7,093-test run above includes both corrections.

The actual hardened CLI replay used the same immutable canonical input, 101 connection-qualified labels and nine independently supported prior anchors. Cohort results remain **15/17 bank-only**, **17/17 evidence-assisted**, **0/42 ordinary purchases**, **0/5 usage bills**, and **four unresolved candidates**. All labels resolve uniquely, with none missing or ambiguous. All candidate payloads, monetary values, source identities, classifications and coverage are identical to the preceding canonical result. Diagnostic ordering changed with the corrected refund-processing order; the complete diagnostic multiset is unchanged. The only other report difference is the implementation hash.

- Detector implementation SHA-256: `d454e28b7dda4bc00a0e54d17df20a410414d3ad86d558b2485f11638289943e`.
- Canonical report SHA-256: `4a4c7ad77f27d17f0f26226adcc1c17da1be4193253e0b701b03c6c3d53d8dfb`.
- Evaluator SHA-256: `050ad120fd94e71180533df8ea75d3d0682efc174cc1f658725362a0579aad26`.

The canonical recognition input contains no current expense ledger. Its separate current-state diagnostic output is therefore 52 review-required cards, zero actionable cards and zero matched-source leakage, unchanged from the preceding canonical replay. The earlier nine-card result belongs to a different research snapshot containing its supplied ledger and reconciliation hints. Neither number is a substitute for a production-bound reconciliation shadow. All classification results remain a reused labelled cohort rather than an independent holdout or a measurement of arrival-time notification recall.

The repeated final CLI replay after the idempotence correction is byte-identical to the preceding combined report; its private receipts are under `canonical-runtime-20261207-pkXgX4/round2-final-sfr5147r/`.

The four detector source files and replay evaluator are byte-identical to those used by the final actual CLI after the last repository-only transfer correction; its report remains the applicable detector measurement. This source binding is recorded separately from the final full-suite receipt.

### Actual production-copy validation

The final target-local shadow completed successfully against source tree `8f7c8ee4d81cefca32f13b6b79acb933d673ca26`. It opened production read-only and applied the reviewed migrations and import only to a private disposable copy. It preserved all **426 original bank rows**, including **273 overlapping canonical sources** and **85 existing expense links**, and preserved the complete expense ledger. It inserted **937 missing sources** in the copy. A repeat inserted zero sources and changed zero stored source rows. The **460 newly imported own-transfer rows** remained quiet. Both notification switches stayed disabled, production database changes were zero, and the full copy was removed after validation.

On this actual merged history, the known cohort is **14/17 bank-only** and **17/17 with all nine verified prior anchors**, with **0/42 ordinary purchases**, **0/5 usage bills** and **four unresolved proposals**. All 101 labels resolve uniquely. This result is distinct from the canonical archive's 15/17 bank-only result: existing runtime rows and their historical dates were preserved instead of being overwritten to improve the benchmark. The merged current-state monthly result is **nine review-required cards, zero actionable cards and zero matched-source leakage**. All 439 collected settlement references carry valid bank-calendar dates. The one exact owner-supported manual top-up answer and a synthetic future top-up check pass without creating an expense.

The target-local aggregate receipt is `/tmp/finbot-348-shadow-Yw5TpV/report.json`. Its successful shadow validates the current import and reconciliation contract. It does not migrate the live database, enable notifications, establish independent holdout accuracy or replace the fresh native source review, CI and stage release gates. Full-round native findings and regressions are mapped in [348-native-review-round2-dispositions.md](348-native-review-round2-dispositions.md).


## 2026-12-07 — closing native findings and final source-freeze evidence

Normal native run `9f3396ea6a956e58` completed **3 / 3 usable calls**, with zero failed calls and no degraded role. Its four entries covered three invariants: a malformed Sheet row combined with a valid bank near-match; effective invoice valuation behind unsupported metadata; and timezone preservation through the replay CLI. It correctly returned findings rather than approval. The ordinary checkpoint `64d07eae6f62bcbe494042ccfbfc87536b6072e3` created by native `--commit` is not a clean-review result.

The corrections reserve strong exact Sheet matches before blocking non-exact bank ownership when parse errors exist. Bootstrap compares the actual retained monetary representation and shares its raw invoice projection with persistence: partial snapshots cannot borrow an old counterpart field, hold-only refreshes preserve an omitted pair, and coherent raw-only invoice metadata is normalized on the first import so the repeat does not change rows. The replay parser preserves an explicit group timezone and uses UTC only when omitted. The [review dispositions](348-native-review-round2-dispositions.md) bind every entry to direct regression evidence.

### Final engineering gates

Code tree `32b40dca343dffacad93779c8afd9e788286aa20` passed **7,112 tests across 281 isolated files**, with no failures. The exact full-suite command was `TEST_CONCURRENCY=6 nice -n 10 bun run test`, exit 0. TypeScript, project Biome, actual staged native lint and secret scanning also exited 0. Native lint reported zero errors, two inherited long-file warnings and zero incomplete gating analyses. Knip 6.51.1 exited 1 with JSON exactly equal to the previously verified 15-issue baseline; no threshold or configuration was relaxed. Source and index stayed unchanged through the gates. The private receipt is `/tmp/finbot-348-final-gates-20261207-jwmpxq2m/receipt.json`.

### Actual canonical replay after preserving timezone

The actual CLI reran on the same immutable canonical input, 101 connection-qualified labels and nine independently verified prior records. Its complete report was deeply equal to the previous qualified report except for the evaluator fingerprint. Bank-only recognition remains **15 / 17**, evidence-assisted recognition **17 / 17**, observed ordinary false proposals **0 / 42**, usage proposals **0 / 5**, and unresolved proposals **4**. All 101 label identities resolved uniquely. Input, label and seed bytes were unchanged.

The detector implementation remains `d454e28b7dda4bc00a0e54d17df20a410414d3ad86d558b2485f11638289943e`. The evaluator is `e69d6563df1c71c62f9c0ab8a6e48b2bf8b0e777ea03e07a97095f3c7531cb87`; the private report hash is `81f7ef21eb48ef86da4d1c59f79bce8f2c97deb5979bcfc583601c0404ce0eee`, under `round3-cli-qv17sp2z/` in the canonical private directory. Only bootstrap code and its tests changed after that CLI execution; the kernel and evaluator were rechecked byte-for-byte in the final code tree.

This archive-only input has no current expenses and yields 52 monthly review cards, zero actionable cards and zero leaked matched sources. It is distinct from the production-copy ledger scenario below; the two monthly counts must not be conflated.

### Final actual production-copy confirmation

The final target-local confirmation ran against checkpoint `71286d7af8ab3dd3e593d67344ab95897638b910`, code tree `32b40dca343dffacad93779c8afd9e788286aa20`, and the same private bootstrap candidate. It completed with exit 0 in 181.81 seconds; the report is `/tmp/finbot-348-confirm-6O7uif/report.json` on the target.

All 426 original bank rows, 85 existing expense links, 126 stored-date differences, expenses and receipts were preserved. The isolated copy received 937 missing sources; a repeated import added zero sources and changed zero bank rows. The 460 imported own-account transfers stayed quiet. The live database was opened read-only and had zero changes; no production enablement occurred.

The relevant merged-input digest differed from the earlier shadow, so the runner correctly declined reuse and performed a **new actual merged replay**. Bank-only recognition was **14 / 17**, while nine verified prior records produced **17 / 17**. Ordinary false proposals remained **0 / 42**, usage proposals **0 / 5**, unresolved proposals **4**, and qualified label coverage **101 / 101**. Monthly output remained **9 review cards, zero actionable cards and zero leaked matched sources**. The confirmed manual top-up evidence kept its original observation timestamp.

These are source-freeze observations on the labelled cohort, not a guarantee for unseen merchants or a reconstruction of live bank-arrival timing. A fresh normal native result bound to the final staged content, normal CI and exact-head Stage QA remain separate release gates. Production bootstrap and notification enablement require their own target-local receipts after deployment.


## 2026-12-07 — final pending-ownership correction

Native run `dbf854b4b9469468` completed 3/3 usable calls, with no failures or degradation. Its sole P2 concerned a fresh pending proposal without a Sheet pin: an unrelated parse error suppressed a distinct valid row. Parse-error ambiguity now uses persisted Sheet pins; pending local expenses keep deletion protection. The real SQLite regression checks the initial separate import, repeat stability, original expense/link/bank preservation and untouched pending state. The 101 focused/adjacent tests passed (832 assertions).

Final code tree `cd933e69719417f212e7a52829f715546ab86537` passed **7,113 tests / 281 files**, TypeScript, project Biome, actual staged Rig and gitleaks. Knip exactly matches the 15-issue baseline. Rig has zero errors/incomplete gating analyses, two inherited long-file warnings and a timed-out non-gating codehygiene advisory. Receipt: `/tmp/finbot-348-final-gates-20261207-nue872l7/receipt.json`.

The existing target confirmation performed a new actual full replay on this exact source: **14/17 bank-only; 17/17 with nine verified priors; 0/42 ordinary; 0/5 usage; four unresolved**. Monthly results remain 9 review/0 actionable/0 matched leaks. All 426 original rows, 85 links, 126 stored date differences and the ledger were preserved; the copy added 937 sources, repeated with zero new/changed rows, and kept 460 transfers quiet. Live changes were zero and the copy was removed. Report `/tmp/finbot-348-confirm-tTdnBV/report.json` has SHA-256 `08af79384ed706c47e28e50eced14de1f447ecbc8663f66776bc9adbbc39c287`; full source-input SHA is `a817a7a3b7ad4ce87c3a6f00a1004ce94af7022a4a68df92a15bb2a23b49c1b3`. Previous receipts remain unchanged. `rolloutGate` remains `not_evaluated`; fresh native review and normal release gates are still required.


## 2026-12-07 — native-identical pending copies and alternate owners

Native run `e62ae6d47bb07149` completed **3/3 usable calls**, zero failed calls and no degraded role. Its sole P2 showed that an unpinned pending expense can already have a manually copied Sheet row with identical native identity but a different EUR valuation. With an unrelated malformed row, importing that copy created a duplicate. This failed review produced ordinary checkpoint `e3975cf063f5d202894e7a8b7ae91f55c06d37b6`; it is not release approval.

The correction seeds the existing ambiguity graph from the unresolved full native-identity copy. It holds the copy, protects eligible alternate owners from deletion, and keeps the protected unattempted expense from propagating ambiguity by a short key. Distinct-comment rows still import once. Actual SQLite regressions cover the copy alone, either order with a distinct row, repeated malformed reads, later correction, delivery without append, and an ordinary alternate owner. The 105 focused/neighbor tests passed with 987 assertions.

Code tree `d381e200070b84b0a64270c283cc073219de6b91` passed **7,117 tests across 281 isolated files**, TypeScript, project Biome, actual staged Rig lint and secret scanning. Knip 6.51.1 remains exactly equal to the 15-issue baseline. The source/index stayed fixed; receipt `/tmp/finbot-348-final-gates-20261207-aerv7xbe/receipt.json` has SHA-256 `f8c470fe5abff29954b267a623380294d956a3a4f72d426dfde35af1b5908ac1`. A fresh source-bound normal native review remains required after the target confirmation.

Actual target confirmation on the exact corrected source passed: `/tmp/finbot-348-confirm-WELQ8w/report.json`, SHA-256 `a0bd22c310feed166ef2d87d92eb5f187aba3af905b6d71657c8fc5b18dd7737`, full source-input SHA `75de5310579b85fca9ad5a3022bc4803bdfe520d7b71a018a93551d6fc0267bd`. The strict input binding declined reuse and performed a fresh full merged replay: **14/17 bank-only, 17/17 with nine verified priors, 0/42 ordinary, 0/5 usage, four unresolved**, with all 101 labels resolved. Monthly output is nine review cards, zero actionable cards and zero matched-source leakage. All 426 original bank rows, 85 links, 126 stored-date differences, expenses and receipts were preserved; the copy added 937 sources and repeated with zero new or changed rows. The 460 imported transfers stayed quiet. Live writes were zero and the full copy was removed. Old proofs remain preserved and `rolloutGate` remains `not_evaluated`; this successful shadow does not claim deployment or enablement.

## 2026-12-07 — passed native review and CI stdout correction

Normal native run `f68dd792714d5f1a` completed **3/3 usable calls**, zero failures, no degradation and no findings. Its actual reviewed ordinary commit is `c52623c992d2e7132809acfa1d66ae55ae55e944` (tree `2f98df7873a3cde89419ee36b22aab2cbb21d589`). The native proof has SHA-256 `dc3b53e3a56c8dc1beae880b5e768a7d2ea27ce15179da10b2033fe584a24ada`. PR 355 was then opened through the normal publication path.

CI run `47771334847` rejected two intentional machine-readable `console.log` calls under the repository's leftover policy. Patch `ae6a67df5fb962c6743efd62440e1d396ad27d4a59b49eb2c0a431bbc8a31e2c` replaces only those output calls with explicit stdout writes, preserving the JSON bytes and final newline. The actual replay CLI suite passed 13 tests / 98 assertions; the isolated built/import boundary passed 2 tests / 22 assertions. The unchanged trusted-main leftover gate passed against the exact corrected code, without exclusions or policy overrides.

Code tree `3970e8761bdf64f43e7400afe0c217faf09536e2` passed **7,117 tests across 281 isolated files**, TypeScript, project Biome, actual staged Rig lint and secret scanning. Knip 6.51.1 exactly matches the existing 15-issue baseline. Required-gate receipt `/tmp/finbot-348-final-gates-20261207-9xeflaqd/receipt.json` has SHA-256 `a9c8bb7edd27d5df5bfecefdd5bb68e1f2c9f3cd43fd17c7c0a74e33f3efb433`; the source and index remained unchanged during execution.

A new actual target confirmation on the same code completed successfully at `/tmp/finbot-348-confirm-Yu8z6K/report.json`, SHA-256 `c4670249defc1efc1ea20e872115141f09c63f74cea78c25df2c8cd5f33ccab5`. Its full source-input SHA is `7906b11d940cf0000e83ab3aabe939e696053be71e75e4ce85e48426be8d469d`, and evaluator-file SHA is `93b60b21377d59eb8217b0eff0db007052953eccd45aacbe726f70ed2907fe17`. The output-only edit changes the evaluator file fingerprint; the extracted replay kernel, detector and settlement kernel remain byte-identical. The runner declined reuse and performed a fresh full merged replay.

Observed recognition remains **14/17 bank-only, 17/17 with nine independently verified priors, 0/42 ordinary proposals, 0/5 usage proposals and four unresolved candidates**, with all 101 labels resolved. Monthly output remains nine review cards, zero actionable cards and zero matched-source leaks. All 426 original bank rows, 85 expense links, 126 stored-date differences and the ledger were preserved. The isolated copy added 937 sources, repeated with zero new or changed rows, and kept 460 transfers quiet. Live writes were zero and the copy was removed. No production enablement is claimed; `rolloutGate` remains `not_evaluated`. Fresh incremental native verification and the normal release gates still apply.

## 2026-12-07 — final CodeQL qualification

The actual JavaScript CodeQL self-gate on PR 355 reported four gated warnings: three test-only pathname check/read sequences and the SHA-256 credential-attribution fingerprint in merchant lookup. Patch `6bc3cd877c6023dc564505af11520908b96a68b506dfb7d9cf80bc44decea63f` binds each test's metadata and bytes to one open descriptor, closing it in a finally block. Synthetic public-mode fixtures explicitly set their intended permission on their descriptor, so restrictive process umasks do not invalidate the test precondition. The output privacy, isolated inspector and adjacent merchant suites passed 3, 2 and 11 tests respectively.

The fingerprint is a non-authenticating correlation ID of a random high-entropy API key, not a password verifier. Its narrowly scoped source annotation matches the same existing attribution operation in `claude-native-stream.ts` and uses the exact-rule adjacent-comment mechanism already implemented by the trusted CodeQL workflow. No hashing algorithm, authentication behavior, workflow policy or severity threshold changed. The new CI CodeQL run must still pass normally after publication.

Final code tree `71d4c166bb917cc0561284bc2d8fd1882edec50c` passed **7,117 tests / 281 files**, TypeScript, project Biome, actual staged Rig and secret scanning. Knip remains exactly equal to the existing 15-issue baseline. Required-gate receipt `/tmp/finbot-348-final-gates-20261207-dkb3jzl8/receipt.json` has SHA-256 `0cd67cdb82fa8835a6254cc5f0a088a783b9f6ea63d41873acb860f227d7040f`. The unchanged trusted-main leftover gate passed on exact checkpoint `3c5ff8695e5389762f17037277471afdaeed7ed8`, with zero blocking findings or warnings, receipt SHA-256 `9fcc21f4e62254de8c39de1b02698fc4169ba4933f266ed7a7ad21fdabca912b`.

The final actual target confirmation is `/tmp/finbot-348-confirm-i1OQ3f/report.json`, SHA-256 `e748f278f435634e671a44aa2812345b264e9d38ebe62e7cb688aa43da63922a`. Full source-input SHA is `5f302b1b49e5f0ad1d3e575d3dff887946ac15cade68bd59f9ca4726ff19898e`; evaluator-file SHA remains `93b60b21377d59eb8217b0eff0db007052953eccd45aacbe726f70ed2907fe17`. The runner performed a fresh full merged replay, with reuse false. Recognition remains **14/17 bank-only, 17/17 with nine verified priors, 0/42 ordinary, 0/5 usage and four unresolved candidates**, with all 101 label identities resolved. Monthly output remains 9 review / 0 actionable / 0 matched-source leaks. All 426 original bank rows, 85 links, stored date differences and the ledger were preserved; the isolated copy added 937 sources and repeated with zero new or changed rows. The 460 imported transfers stayed quiet. Live writes were zero and the copy was removed. This binds the current code; it does not authorize production activation or change `rolloutGate: not_evaluated`.
