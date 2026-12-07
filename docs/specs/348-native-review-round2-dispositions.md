# Issue 348 — second native review dispositions

Native run `88bc594acf57bc5b` completed 12 usable calls, with no failed calls or degraded roles. Its 35 entries are assigned exactly once to 21 invariants below. The ordinary checkpoint is `54b5afed913aa3863486dfb64d2a3667853768cb`. Further metadata and repeat-import requirements came from the actual production-copy shadow.

All listed native invariants are addressed in source with regression coverage and bounded independent source review. **Fresh source-bound native verification is pending.** An ordinary checkpoint or source review does not authorize publication or production enablement. The separate target-shadow repeat gate passed against the exact combined source; its receipt and limitations are documented in the validation report.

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
