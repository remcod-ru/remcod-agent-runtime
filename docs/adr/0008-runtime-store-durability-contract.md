# ADR-0008: Контракт надёжности RuntimeStore

- Status: Proposed
- Date: 2026-11-30
- Related: [ADR-0004](0004-optimistic-concurrency-and-event-cursors.md),
  [ADR-0005](0005-fail-closed-side-effects.md), [R2.1](https://github.com/remcod-ru/remcod-agent-runtime/issues/11)

## Решение

Контракт разделяет уже доступный базовый RuntimeStore и требования к будущему
durable store. Наличие CAS, cursor и idempotency в памяти не означает гарантию
восстановления после рестарта.

### Базовая согласованность

- Create session вместе с первым событием, CAS session вместе со всем batch
  событий и append batch вместе с lastEventCursor — отдельные атомарные
  операции. Ошибка в любом элементе batch, включая нарушение Protocol v1,
  не меняет ни session, ни историю. Конкурирующие записи сериализуются
  логически для каждой session, а не глобально.
- Create начинается с version 0, cursor 1. CAS увеличивает version ровно на
  единицу и cursor на количество событий. Append проверяет ожидаемый cursor
  и не меняет version. SessionUpdate допускает только status и updatedAt.
  Версионные и cursor conflicts типизированы; caller заново читает состояние
  и не перезаписывает победившую запись.
- Cursor назначается хранилищем, непрерывен и начинается с 1. Read page видит
  согласованный срез одного commit: afterCursor exclusive, положительный
  limit, nextCursor — последний возвращённый cursor при наличии ещё событий,
  иначе null. Следующая страница может включать новые committed события;
  межстраничный snapshot isolation не обещан. Отдельные getSession и readEvents
  также не образуют общую транзакцию. Возвращённые объекты не позволяют
  изменять сохранённое состояние.
- Idempotency — атомарное сравнение пары (scope, key) и fingerprint, без
  коллизий кодирования пары. Только один caller получает claimed.
  Same fingerprint возвращает in_flight или completed; другой fingerprint
  возвращает conflict. Completion возможен только из in_flight и с валидным
  JSON (null является результатом). Completed неизменяем; invalid completion
  не освобождает claim.

### Будущий durable contract (R2.2–R2.7)

- Commit success означает persistence до acknowledgement. При неопределённом
  ответе о commit caller сначала заново читает durable state, а не повторяет
  внешнее действие. Ошибка до commit оставляет предыдущий снимок; crash
  после commit до ответа оставляет новый целиком.
- Checkpoint связывает execution continuation, session version, event cursor,
  agent/config revision и budget state. Публикация checkpoint, соответствующих
  событий и session CAS происходит в одной транзакции. Частично записанный
  checkpoint не наблюдаем и не используется для resume.
- Lease на session имеет owner, expiry по authoritative store clock и
  монотонный fencing token. Acquisition при свободной/истёкшей lease выдаёт
  новый token; renew допускается только для текущего owner/token до expiry;
  release не позволяет переиспользовать token. Все защищённые commit проверяют
  текущий token и expiry внутри своей транзакции. Stale worker не может
  сохранять состояние даже после паузы и восстановления соединения.
- Model calls без принятого результата допускают bounded retry согласно
  policy и учёту usage. Принятый durable model response не генерируется заново
  при replay. Read tools могут повторяться только при явной recovery policy
  и подтверждённой read-only семантике. Внешний side effect не запускается
  повторно по одному лишь истечению lease. Completed claim возвращает
  сохранённый результат; неоднозначный in_flight остаётся заблокированным
  до authoritative reconciliation или ручного решения. Fencing не отменяет
  уже начатый внешний вызов и не гарантирует exactly-once во внешней системе.
- Crash/restart, transactional failure injection, fencing races и recovery
  после неизвестного внешнего результата должны проверяться с реальным
  durable backend. Они не считаются пройденными in-memory conformance.

## Проверка

Базовый набор регистрируется функцией registerRuntimeStoreConformance в
`packages/runtime/tests/store-conformance.ts`. Factory создаёт чистый store
для каждого теста; future PostgreSQL integration harness может подставить
собственный backend и выполнять lifecycle cleanup в hooks. Набор проверяет
конкурентные CAS/append, rollback malformed batches, paging, isolation и
idempotency. Negative control намеренно делает partial commit и проверяет,
что probe обнаруживает нарушение. Не добавлять durable capability в public
API до реализации соответствующих acceptance tests.
