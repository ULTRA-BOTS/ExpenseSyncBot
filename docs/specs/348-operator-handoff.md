# Issue 348: operator preflight for stored bank data

## Purpose and execution

This handoff reads the actual production rows without copying the financial database to another
host. It builds the pure proposal analyser on clvm and, with `--run`, sends only the bundled
program to production. SQLite opens with `readonly: true` and `PRAGMA query_only=ON`. All report
queries share one read transaction.

Run the supplied launcher on ubuntu-pc to prepare code without contacting production:

```bash
bash /run/media/ultra/backups/home-ultra/work/finbot-348-handoff/operator-finbot-348-preflight.sh --prepare \
  --source-dir /home/ultra/work/sr/finbot-subscriptions-20261204/.worktrees/subscriptions-final-20261207
```

The execution handoff is generated after the ordinary reviewed commit exists. It contains one
ready-to-run command with that exact full commit SHA and the verified clean source checkout.
The command and automatic private log locations are delivered alongside the launcher; no
placeholder SHA is a valid execution instruction. `--run` requires an explicit
`--expected-commit` matching the source HEAD. A successful preparation alone does not authorize
production execution or rollout.

`--prepare` (also the default) builds and verifies the bundle without contacting production.
The source checkout needs Bun and its installed dependencies. SSH uses existing keys with
`BatchMode=yes`. No credential arguments or environment files are copied.

The production inspector runs with `nice -n 19` and a 60-second timeout, reading only the existing
`/var/www/ExpenseSyncBot/data/expenses.db`. It does not migrate the database, create expenses or
proposals, write feedback, enable notifications, call JEV/Claude/Telegram/Sheets, restart or deploy.
The database singleton and application entry point are not imported.

## Logs and machine-readable results

Each launcher invocation creates `/tmp/finbot-348-operator.*`, mode 0700, with a 0600 log. Its
exact path is printed at startup and completion/failure. Production creates a separate private
`/tmp/finbot-348-preflight-*` directory with a 0600 log and JSON report. No manual tee is needed.
Exit status survives SSH and the logging pipeline. Temporary production code is removed; reports
remain for the agent to inspect.

Only counts, date bounds, diagnostic counts and source hashes leave production. Merchant names,
account IDs, bank external IDs, expense comments, credentials, prompts and raw metadata are omitted.

The manifest binds the executable bundle SHA-256 and the SHA-256 over the four detector source
files used by historical replay. baseHead/baseTree identify the checkout base; sourceClean is explicit.
For --run the checkout must be clean and HEAD must equal the supplied reviewed commit; the bundle digest identifies the exact executed code. The builder compares the detector
hash and HEAD before/after compilation and rejects a changing source. For --run it also checks
that the complete working tree stayed clean. The launcher verifies the
bundle digest before sending code.

## Interpretation and remaining gates

The analyser receives actual stored IDs/dates, active non-excluded accounts, same-group expense
and receipt links, and already stored series, payment-purpose feedback, reconciliation hints and
dated FX. It matches the runtime reader's 100,000-expense limit and reports truncation. Before
migration 060, absent feature tables mean absent evidence and disabled settings.

Each group aggregate reports both `proposalsEnabled` and `legacyCardsEnabled`; these are separate runtime notification switches.

Counts cover valid/dangling links, ineligible accounts, holds/unknown settlement, metadata errors,
raw versus stored ID/account/date differences, candidate kinds, purpose questions, monthly review
cards and matched sources incorrectly included in monthly totals. Date comparison uses
Asia/Tbilisi (the earlier research projection's bank timezone), only for timestamp strings with
an explicit timezone. It is diagnostic: stored dates never change.

The report always says `rolloutGate: "not_evaluated"`. Exit zero means inspection completed.
This is not an arrival-time replay or a labelled precision/recall benchmark.

Before enablement, compare the actual stored-row report with historical evaluation; resolve
source-ID and calendar projection differences; bind reviewed evidence and the owner-confirmed manual
top-up instruction to real sources; complete normal review, CI and stage QA. Re-run against the
resulting code/data when those facts change. Do not label uncertain historical payments as
confirmed solely to improve measured recall. The bot asks about ambiguous future charges itself.

Bootstrap and mode changes remain separate deliberate operations. This handoff never constructs
a passing report, invents source matches or bypasses the existing gates.

## Reviewed bootstrap prerequisites

The research projection is not a runtime bootstrap. A prepared version-1 baseline bound to the
actual connection, accounts, source transaction IDs and reviewed expense/receipt links is still
a data prerequisite. Do not apply the pseudonymized research input or infer a runtime match
from an amount/date resemblance.

Bootstrap preview validates one read-only SQLite snapshot. For every existing source transaction,
a mismatch in account, amount, currency, date or debit/credit/reversal sign blocks both preview
and apply with the same conflict, whether or not the row is linked to an expense or receipt.
An archive has no trustworthy per-row version that would let it replace newer runtime facts.
A complete runtime invoice pair is retained when the archive pair is absent or partial;
contradictory complete pairs are conflicts. Matching evidence may still enrich a missing pair,
and feedback validation uses the invoice currency that import will retain.
Apply obtains its write transaction
before repeating all state checks against the current snapshot, and checks each source again
immediately before importing it. A successful earlier preview does not authorize conflicting
later data.

Both notification paths must be disabled: `bank_proposal_settings.enabled` and
`groups.bank_cards_enabled`. Preview and apply reject an enabled path and never toggle it.
Own-transfer metadata that enables `notify` or `notice_eligible` is also rejected: that legacy
notice path is independent of both settings and eligibility can re-arm a later notification.
The importer does not silently rewrite these flags. Resolve the input's historical notification
provenance before retrying. These prerequisites do not constitute a rollout or precision/recall
pass; enablement remains a separate reviewed operation.
