# REMCOD Agent Playground — local pilot

A runnable, single-owner browser console over the public REMCOD runtime.
This is a test stand, not an internet-facing service or production release.

## Запуск

В корне репозитория (Node.js 24.15.0 и pnpm 11.24.0):

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm playground
```

Открыть http://127.0.0.1:8787. Демо не требует сети, Docker или API-ключа.
Доступны расчёт сметы, обзор вымышленных проектов и черновик задачи.
Режим Demo является детерминированным сценарием, не языковой моделью:
инструменты и события исполняются реальным ядром REMCOD.

## Реальная модель

Указать OPENAI_API_KEY и OPENAI_MODEL в окружении процесса либо в локальном
игнорируемом Git файле .env.playground в корне. Пример имени модели:
`gpt-6.2-astra` (если доступна вашему API-проекту). Можно выбрать другую
совместимую модель Responses API с поддержкой function calling. Ключ не
передаётся браузеру; не храните его в исходниках и не присылайте в чат.
Запросы к API тарифицируются отдельно. Не вводите реальные персональные
или конфиденциальные данные в тестовый стенд.

После изменения окружения перезапустить `pnpm playground`, выбрать OpenAI
и ввести задачу. Адаптер вызывает фиксированный HTTPS endpoint Responses
API с store: false, переносит оригинальные output items в рамках одного
запуска, сопоставляет function call IDs и возвращает tool outputs.
Параллельные вызовы отключены; raw reasoning items не попадают в журнал.
На неподдерживаемый тип ответа, отказ, неправильную схему или ошибку API
агент завершается с контролируемой ошибкой, без скрытых повторов.

Документация API: [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create)
и [function calling](https://developers.openai.com/api/docs/guides/function-calling).

## Что проверить

- Demo: все три сценария и реальные tool.completed / session.completed.
- OpenAI: свободное задание, выбор инструментов, черновик, отмена, ошибка API.
- Журнал: курсоры, аргументы/результаты, токены успешного запуска, экспорт JSON.
- Повторный запуск и обновление страницы: последние 20 запусков в памяти.

## Границы пилота

Сервер слушает только 127.0.0.1; фиксированные маршруты, проверка Host/Origin,
ограничение тела, CSP, экранирование текста и отсутствие CORS. Не публикуйте
этот сервер через reverse proxy, туннель или внешний интерфейс без отдельной
аутентификации. REMCOD_PLAYGROUND_PORT меняет локальный порт.

Все проектные данные синтетические. Инструменты только read/draft, нет shell,
browser, произвольных HTTP-вызовов или реальных операций в REMCOD. Один
активный запуск, жёсткие лимиты model/tool calls и дедлайн 120 секунд.
История и результаты теряются при остановке процесса; durable PostgreSQL
composition, approved writes, multi-agent, scheduler, executable resume и
production deployment не входят в этот первый пилот.

Локальные/CI тесты используют настоящий runtime и подставной API-ответ;
они не требуют ключа и не создают платных запросов.

## Проверка совместимости Eve (R3.1)

После успешного Demo-run нажмите «Экспорт тестового потока Eve». Выгрузка
содержит ограниченный синтетический fixture формата v27: tool calls/results,
usage и терминальный ответ. Это не production trace и не замена Eve endpoint.

`GET /api/runs/<demo-run-id>/eve-replay?startIndex=0` возвращает NDJSON и
`X-REMCOD-Replay-Contract: eve-v27-fixture-1`. Заголовок
`X-Eve-Stream-Tail-Index` содержит количество записей. Каждому native cursor
соответствует одна durable fixture row (включая пустые facts); следующий
startIndex равен числу прочитанных строк. Неподдерживаемые события, ошибки,
live-запуски и незавершённые демо отклоняются. Экспорт не вызывает модель,
инструменты, сеть или бизнес-API. Идентификаторы и время синтетические.

Подробности: [контракт и исследование](../../docs/architecture/eve-compatibility-pilot.md).
