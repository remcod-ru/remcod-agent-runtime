# Agent capability benchmarks — REMCOD Engine

Status: 2026-12-14 / architecture decision and implementation backlog.
References are reviewed product documentation, not claims of feature parity.

## Reference capabilities and existing issue ownership

| Reference                                                                          | Capability                                                                                     | REMCOD owner / acceptance                                                                                                   |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/)                    | Agent-as-tool, handoff, tool guardrails, sandbox, sessions, tracing                            | #30–35, #37–44, #45–50, #57–63; prove parent authority and budget ceilings, explicit cancellation and sandbox isolation     |
| [OpenAI Dots](https://openai.com/business/dots/)                                   | Ongoing responsibility, personalized context, connected apps, own computer, approvals          | #24–29, #40–43, #45–56; durable goals, wake conditions, user-visible progress, permission recheck and pause                 |
| [Claude Platform](https://platform.claude.com/docs/en/build-with-claude/overview)  | Cloud sandbox, subagents/workflows, memory stores, event deltas, agent builder                 | #30–35, #45–56, #58–61; constrained execution, retained artifacts, model-independent inspector                              |
| [Meta Muse](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/) | Dedicated VM, separate safety checks, credential invisibility, user approvals, editable memory | #37–44, #45–56; separate deterministic policy boundary, revocable scope, opaque secret handles and user review              |
| [OpenMuse](https://github.com/OpenMuseAgent/OpenMuse)                              | Goals, event triggers, skills, MCP, user-editable memory                                       | #24–29, #43, #51–56; scoped recurring work and reviewed routines                                                            |
| [OpenDot](https://github.com/thinkwee/OpenDot)                                     | Self-hosted personal agent team, connected apps and review controls                            | #24–35, #37–44, #64–77; provider-neutral self-hosting and permissions                                                       |
| [OpenDots](https://github.com/CopilotKit/OpenDots)                                 | Specialist agents, spaces, background work, browser and task UI                                | #24–35, #45–50, #58–61; use current product task and chat surfaces                                                          |
| [CopilotKit](https://github.com/CopilotKit/CopilotKit)                             | AG-UI, typed frontend tools, generative UI, shared state and interrupts                        | #19–23, #39, #58–61; optional versioned adapter, confirmed actions, replay tests and existing REMCOD Generative UI renderer |

OpenDot and CopilotKit OpenDots are distinct projects. External product names
are references, not integrated dependencies or an endorsement. Review licenses,
current versions and threat models before adopting third-party implementation.

## Implementation order

1. R2 #11–17: finish fenced runner, heartbeat, recovery, causal budget and chaos
   tests. Never repeat an ambiguous effect on lease expiry.
2. R3 #18–23: controlled golden traces, authenticated session bridge and
   default-off read-only shadow in the existing product. No second chat,
   identity store, RBAC system, business data store or scheduler.
3. R4/R5 #24–36: persistent goals, task graph, wake scheduler, delegation,
   supervisor and worker leases, child budget ceilings, cancellation tree.
4. R6/R7 #37–50: capability gateway, explicit approvals, human inbox, brokered
   secrets, isolated browser/computer workspace and egress/SSRF policy.
5. R8 #51–56: scoped editable memory, provenance, validity and reviewed
   routine promotion. Untrusted instructions cannot broaden authority.
6. R9 #57–63: inspector, bounded safe replay, evals, comparisons, watchdog,
   causal costs and long-horizon testing. Testable slices may run in parallel
   with storage work, but never claim production execution from read-only UI.
7. R10 #64–77: versioned SDK/CLI, provider adapters, plugin lifecycle,
   conformance kit, reviewed compatibility, provenance and release gates.

## Приёмка SDK до релиза / SDK acceptance before release

`pnpm build && pnpm smoke:packed-sdk` проверяет основной пример вне workspace.
Временный проект устанавливает только публичную точку входа `@remcod/sdk`
из локальных архивов с точными версиями зависимостей. Zod копируется из
уже установленного дерева. Проверяем компиляцию TypeScript, ответ инструмента
`add` во втором запросе модели, завершение сессии, вывод `{"answer":42}` и
запрет глубокого импорта. Затем добавляем необязательный пакет
`@remcod/store-postgres`, сверяем комплект SQL-миграций и проверяем отказ при
пустом манифесте до подключения к БД. Архивы не публикуются, пакеты остаются
приватными.

Отдельный шаг после этих двух сценариев устанавливает все проверяемые архивы.
Для каждого пакета сверяем имя, версию, флаг `private`, лицензию и каталог
репозитория, а также содержимое `LICENSE`, `NOTICE` и README. При изменении
корневого `NOTICE` обновить его копии в каталогах пакетов. Проверка сверяет
файлы с исходниками, но не заменяет проверку лицензий и авторства перед релизом.

Не ждать публикации для всей задачи #76:

1. **До #71** на точном RC после #72–75 проверить создание плагина через
   SDK, conformance, установку из доверенного локального реестра, запуск,
   аудит и происхождение. Обычный пример с инструментом не заменяет этот
   сценарий, независимых разработчиков и проверку durable quickstart.
2. **После публикации в #71** повторить сценарий #76 с опубликованными
   архивами, сверить состав и контрольные суммы с проверенным RC.

Run `pnpm build && pnpm smoke:packed-sdk` to compile and run the basic
read-only tool example outside the workspace using private local tarballs.
It then installs the optional PostgreSQL adapter, compares its SQL migrations
to the source set and checks rejection of an empty manifest without a database.
Only then does a separate install expose all packages for comparison of
name, version, private flag, license, repository directory and exact
LICENSE, NOTICE and README contents. Keep package NOTICE copies in sync
with the root NOTICE. This checks consistency, not legal clearance.
No registry or API key is needed after frozen install. This is a prerequisite,
not plugin conformance. Run the independent #76 plugin scenario on the exact RC
**before** #71 publishes. Only the public registry install, contents and hash
comparison require the published artifacts. Neither step waives the other.

## Present test slice

The existing Playground run inspector is a dependency-free read-only client
projection. Native journal metadata is shown separately from raw payloads.
Counters and time are observed measurements, not inferred hidden reasoning,
authoritative billing or promises of resumed execution. The user can filter
events and export metadata explicitly. Existing `/api/runs` and Eve replay
fixture routes remain separate; this is not a second execution engine.

Do not deploy the local loopback console to the public internet. The product
Eve interface remains the user-facing experience; Playground is a development
tool. Complete live provider and browser acceptance before claiming parity.
