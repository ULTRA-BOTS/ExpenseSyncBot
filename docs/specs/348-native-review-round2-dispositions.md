# Issue 348 — native review dispositions

Native run `88bc594acf57bc5b` completed 12 usable calls, with no failed calls or degraded roles. Its 35 entries are assigned exactly once to 21 invariants below. The ordinary checkpoint is `54b5afed913aa3863486dfb64d2a3667853768cb`. Further metadata and repeat-import requirements came from the actual production-copy shadow.

All listed native invariants are addressed in source with regression coverage and bounded independent source review. **Normal native run f68dd792714d5f1a passed the corrected source with three usable calls and no findings.** The subsequent bounded CI stdout and CodeQL corrections require their own fresh incremental review. An ordinary checkpoint or source review alone does not authorize publication or production enablement. The separate target-shadow repeat gate passed against the exact combined source; its receipt and limitations are documented in the validation report.

| Group | Native entries | Invariant | Correction evidence |
| --- | --- | --- | --- |
| S1 | E01, E03, E05, E06 | Сохранение банковской связи при изменении только валюты в Sheets | Financial `c3cce3ae…`: 161 focused/neighbor tests; sync/reconnect/Sheet-delivery/AI-deletion. |
| S2 | E04 | Ошибки разбора строки не должны доказывать её удаление | Financial `c3cce3ae…`: 161 focused/neighbor tests; sync/reconnect/Sheet-delivery/AI-deletion. |
| S3 | E02 | Rollback сообщает число реально восстановленных и удержанных расходов | Financial `c3cce3ae…`: 161 focused/neighbor tests; sync/reconnect/Sheet-delivery/AI-deletion. |
| S4 | E25 | Атомарная проверка ожидаемой таблицы при конкурирующих заменах | Financial `c3cce3ae…`: 161 focused/neighbor tests; sync/reconnect/Sheet-delivery/AI-deletion. |
| S5 | E09 | Одинаковое сравнение владельца строки и удаления с допуском суммы | Financial `c3cce3ae…`: 161 focused/neighbor tests; sync/reconnect/Sheet-delivery/AI-deletion. |
| D1 | E08, E15, E18, E23 | Согласованная invoice-пара при частичном обновлении и смене валюты счёта | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D2 | E22 | Очистка старой нормализации при смене исходного мерчанта | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D3 | E10 | Bootstrap учитывает полную invoice-пару из raw metadata | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D4 | E11 | Коллизии credit-идентификаторов проверяются для всей партии независимо от порядка | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D5 | E12, E20 | Строгая проверка календарных дат bootstrap | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D6 | E27, E34 | Явная ссылка возврата сохраняется между счетами одного подключения | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D7 | E28, E30 | Сверка существующих расходов по чистой сумме после возврата | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D8 | E31 | Возврат без поддержанной валюты не оставляет исходное списание свободным к записи | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| D9 | E32 | Неопределённый возврат блокирует месячный остаток общего подтверждённого алиаса | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |
| U1 | E07 | Unicode-разделители в частных телефонных данных не обходят фильтр публичного поиска | UI/state `da783a96…`: 11 reproduced failures; 199 focused/neighbor tests. |
| U2 | E13, E17, E24 | Тест отсутствия credentials очищает TOKEN3 и не обращается к сети | UI/state `da783a96…`: 11 reproduced failures; 199 focused/neighbor tests. |
| U3 | E14 | В карточке можно просмотреть все включённые списания перед подтверждением | UI/state `da783a96…`: 11 reproduced failures; 199 focused/neighbor tests. |
| U4 | E16, E21 | Ответ на старое назначение не перезаписывает более новую серию | UI/state `da783a96…`: 11 reproduced failures; 199 focused/neighbor tests. |
| U5 | E19 | Дата feedback сравнивается в согласованном часовом поясе | UI/state `da783a96…`: 11 reproduced failures; 199 focused/neighbor tests. |
| U6 | E33, E35 | Параметры live-карточки не меняются от периода месячного отчёта | UI/state `da783a96…`: 11 reproduced failures; 199 focused/neighbor tests. |
| C1 | E26, E29 | Сборщик конвертаций использует сохранённую банковскую дату | Settlement `2df13c9f…`: real SQLite → service/detector/inspector; 3 RED → 5 passing tests. |
| D10 | Actual target shadow | Реальный bootstrap сохраняет неизвестную invoice-валюту без потери банковских фактов | Input/refund v2 `eb4e1ac6…`: 211 focused/neighbor tests; evidence/bootstrap/refund safety. |

Lane test counts overlap and must not be added. The complete combined suite and data gates are in [348-bank-proposal-validation.md](348-bank-proposal-validation.md).

## Exact patch bindings

- Financial: `c3cce3aebcf99227762da5f41a59dfc47a4fded72e00f5b7fb4eaa7c4e9ad753`.
- Input/refund v2: `eb4e1ac6af44c5923010fd2b5f32b77000ab64086b7b21b788ce98e713edd107`.
- UI/state: `da783a96edc75624f1bb256e60eaee2702da2eefd8cb58c98c71a3f4192dc7db`.
- Runtime settlement date: `2df13c9ffd06d6225042144ece58924c04900ae0352f1891b4681494d8fcf28c`.
- Identical raw snapshot repeat: `b14e0c79f476e2fc938d8ececd6d0374590a40cb9609a192b98bc582038c4e9c`.

- Stable transfer evidence repeat: `6a071aef05422aa0780a5f2b1f771980ddd3ad6c49f9afd41800971a4bb2f6c4`.

The transfer follow-up keeps unchanged classification fields in their original object representation. Existing contrary evidence and conflicting purchase references keep their prior checks. A local replay of all 1,210 canonical rows has zero changed rows on the second import; the actual production-copy shadow also passed with zero repeated source changes, preserved original rows and links, and no live database writes.

## U1–U6 direct regression evidence

| Group | Regression |
| --- | --- |
| U1 | En dash, Unicode minus and middle-dot phone separators are rejected before the public request callback. |
| U2 | All three Claude credentials are isolated; a synthetic third credential reproduces the old failure, and a fetch spy proves no network request occurs on the missing-key path. |
| U3 | Nine sources span two compact pages, including matched charges and refunds; foreign scopes and invalid pages cannot write an expense. |
| U4 | An old recorded purpose answer preserves the full newer series and expense rows while accepting valid feedback. |
| U5 | Both sides of UTC midnight use the group calendar; real SQLite runtime and standalone inspector pass the explicit timezone. |
| U6 | Real SQLite automatic cycle → refresh → first Record keeps one stable payload despite the monthly report period; the prior expense link remains intact. |


## Closing run 9f3396ea6a956e58

The normal closing run completed three usable calls, zero failures and no degraded role. It reported four entries across the three invariants below and created ordinary checkpoint `64d07eae6f62bcbe494042ccfbfc87536b6072e3`; its `passed` result is false. The corrections have direct regressions, bounded independent source review and the 7,112-test combined code gate. Fresh native verification of the final staged content remains a separate release step.

| Native entry | Invariant and correction | Direct evidence |
| --- | --- | --- |
| Correctness P1 and quality P2, `sync.ts:786` | A malformed row cannot let a valid currency-only or changed-EUR row consume the original bank owner. Strong exact matches reserve their owners first; parse errors then block bank-native fallback and fuzzy reassignment for remaining owners. | `5b1fe4fc066110edbbf161111cc795d3765bb9d9ed6f49330f461b38dd368510`: two reproduced failures, 69 focused plus 31 neighboring tests; correction, repeated sync and unrelated valid rows covered. |
| Correctness P2, `proposal-bootstrap.ts:409` | Unsupported invoice metadata cannot conceal a changed effective amount or currency. Preview and apply compare retained valuation and share the raw projection. Partial snapshots cannot borrow old invoice fields; a hold-only refresh preserves an omitted pair. Coherent raw-only metadata is normalized on first import so the repeat stays stable. | `79b6460ef764c0050cec6b1824a86bca6290ef22485ba30a158b506059002b78`, linked projection `0ab12199d58db1c11ab11bfc16723cf66f341d0df06cca487143f8d79c42bcfc`, first/repeat correction `446ed6c5bbdaa70c87de0ba889b7e1a8e3e5ff8ca1c000cea576cd243e03d3e8`: actual SQLite preview/apply and full-row repeat regressions, 87 bootstrap tests plus related storage controls; expense/receipt links, partial fields, safe refresh and true conflicts covered. |
| Consistency P2, `payment-purpose.ts:47`, caller `replay-bank-proposals.ts` | The actual replay parser retains group timezone so feedback around UTC midnight has the same eligibility as runtime. An omitted timezone remains UTC. | `99deecaff109cafe3a873a07eb0c19dfa4040df9790bff6299654d1bf7a5870d`: two actual-CLI failures reproduced, 13 tests / 98 assertions passing; Los Angeles, Tokyo and omitted-UTC current and chronological payloads compared with runtime. |

The raw projection extraction preserves the existing unlinked repository behavior and identical-snapshot fast path. The retained input carries prior coherent metadata before apply; an additional real SQLite control with raw-only prior invoice evidence and null original columns preserved its valuation and link. The final target confirmation performed a fresh merged replay, preserved all originals and the ledger, and changed zero bank rows on repeat. Complete source/data bindings and limitations are in the validation document. Lane counts overlap and must not be added.


## Native run dbf854b4b9469468 — one remaining ownership boundary

All three native calls were usable, without failures or degradation. Sol-correctness reported one P2 at `sync.ts:770`: an unattempted, unpinned pending expense suppressed a distinct valid Sheet row after an unrelated parse error. The other eight entries were explicit CLEAR checks. The fix limits ambiguity to persisted Sheet pins while retaining pending deletion protection. RED: one of two direct SQLite cases failed. GREEN: 70 delivery + 31 adjacent sync tests, 832 assertions, with unchanged bank rows/links and stable repeated import. Full code gates passed 7,113 tests and target confirmation passed on tree `cd933e69719417f212e7a52829f715546ab86537`. Status: addressed, awaiting fresh source-bound native verification. Ordinary checkpoint `daacda89030e65fe349f50518c0c4931542437bd` and failed run dbf854 are not release approval.


## Native run e62ae6d47bb07149 — unresolved native copy

The normal run completed three usable calls with no failures or degradation and one correctness P2 at `sync.ts:770`. A fresh unpinned pending expense and a full native-identical Sheet copy with EUR drift must not become two expenses while another row is malformed. Patch `e9d27afbc5f899eb8ee714bf8687f6e464567de060d2e47b8eae2d9be88c95a6` places this row in the existing ambiguity graph before its early return. An independently reproduced alternate-owner deletion case is covered: the graph retains that ordinary owner while the protected unattempted owner cannot spread ambiguity by a short key.

Direct evidence: three copy/order regressions plus the alternate-owner counterexample reproduced failures before correction; 105 focused/neighbor tests and 987 assertions pass. Distinct-comment import, repeat stability, corrected reads, no redundant append and original bank links remain covered. The combined suite passes 7,117 tests / 281 files. Status: addressed, awaiting fresh source-bound native verification. The failed e62 run and its ordinary checkpoint are not counted as approval.

## Passed run f68dd792714d5f1a and incremental CI correction

The normal auto-selected native run passed with three usable calls, zero failures, no degraded role and no findings. It created ordinary reviewed commit `c52623c992d2e7132809acfa1d66ae55ae55e944`; proof SHA-256 is `dc3b53e3a56c8dc1beae880b5e768a7d2ea27ce15179da10b2033fe584a24ada`. This closes the prior financial invariants, including the native-copy/alternate-owner boundary. Earlier failed runs remain historical evidence and are not counted as approval.

PR 355 CI subsequently found two machine-readable `console.log` calls. The three-line stdout-only correction preserves exact JSON/newline behavior and changes no detector or financial logic. Actual CLI and import-boundary tests, the unchanged trusted-main leftover gate, the 7,117-test full suite and a fresh actual target confirmation all passed. Source/code/data bindings are recorded in the validation document. Status: fresh incremental native verification pending for this CI correction; CI, exact-head Stage QA and production cutover remain separate.

## Incremental CodeQL findings

PR 355's actual self-gate reported three test-only pathname check/read warnings and one credential-correlation false positive. The tests now read metadata and contents through the same open descriptor, with explicit synthetic public-file preconditions and guaranteed close. The merchant lookup uses the already-established random API-key usage fingerprint; an adjacent exact-rule justification records its non-authenticating purpose through the trusted workflow's existing mechanism. No authentication, gate severity or global exclusion changed.

Patch `6bc3cd877c6023dc564505af11520908b96a68b506dfb7d9cf80bc44decea63f` passed bounded independent source review, focused tests, the complete 7,117-test gate and the unchanged trusted-main leftover check. Actual target report `e748f278f435634e671a44aa2812345b264e9d38ebe62e7cb688aa43da63922a` qualifies the current code tree `71d4c166bb917cc0561284bc2d8fd1882edec50c` with fresh full recognition and unchanged conservation/idempotence results. Fresh incremental native review and actual PR CI remain pending for these bounded CI corrections; no earlier native receipt is substituted for that content.
