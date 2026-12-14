# Eve compatibility pilot and agent-framework study

Status: proposed / source-derived test fixture, 2026-12-14.

## Product decision

Keep the existing product chat, work dashboard, authorization, ActionDraft,
memory, task/schedule and business API as the authoritative product surface.
The independent REMCOD Agent Runtime owns execution, durable events,
checkpoints, future fencing and provider-neutral capabilities. Playground is
an engineering console, not a second customer-facing agent.

Do not switch the existing Eve origin to Playground: it has no compatible
session create/continue/stream/cancel or authenticated tenant contract.
Existing app integration must stay on the current Eve path until an isolated
read-only adapter and independent acceptance are ready.

## Source and provenance

The product source was inspected at revision c34f21efe (declared eve 0.91.0,
AI SDK 7.0.158). Observations are source-level, not a production probe or
captured production data. The existing consumer recognizes v27 facts/progress
and transport rows, older flat events, tool call/result, model usage, reply
parts, interaction requests, pause, turn settlement and session end.

Native Protocol v1 uses a contiguous 1-based event cursor and a terminal
single turn/session. Eve's consumer uses a 0-based next stored-row index;
completed turns may leave an Eve session reusable. This is a material gap,
not a reason to synthesize a waiting boundary for a terminal native session.

No product source was copied into this repository; all generated examples
contain only fixed fictional sandbox inputs. Actual sanitized golden traces
from a controlled product fixture are still required by R3.1 (#18).

## Executable first slice

The Playground projection exports only completed deterministic demo runs.
Every validated native event maps to one synthetic stored fact row; facts
include call.requested, call.settled, usage.recorded, content.completed,
session.ended. Invisible lifecycle events occupy an empty facts row.
The last record has the final reply and terminal session outcome. Stable
synthetic call IDs and a fixed fixture timestamp make repeated exports
deterministic. A suffix starts at an exclusive stored-row index; the exact
tail count is returned, and a request beyond it fails.

Unsupported: failed/cancelled runs (different reusable-turn semantics),
interaction/approval, retries, compaction, live/real-data traces, resumable
execution, attachments, legacy session API, and transport-level replay of
progress/position/heartbeat. The projection deliberately rejects unsupported
native events and successful null tool outputs (legacy consumer loses null).
This is a fixture generator, not a claim of full wire compatibility.

## Framework study (official documentation reviewed 2026-12-14)

- Vercel eve: 1.0 GA announced 2026-11-17; release listing shows 1.11.0
  on 2026-12-10. It combines durable workflows, dynamic capabilities,
  subagents, approvals, channels, memory, sandbox and tracing. Its current
  consumer is our migration target, not a dependency of core.
  https://vercel.com/blog/eve-is-now-generally-available
  https://github.com/vercel/eve/releases
- Vercel AI SDK 7: reusable model/tool loop, WorkflowAgent, approvals,
  providers and UI streaming. Keep these capabilities in optional model/UI
  adapters, not a second orchestration authority.
  https://vercel.com/blog/ai-sdk-7
  https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent
- OpenAI Agents SDK: manager/handoff patterns, tools, guardrails, session
  state, sandbox and tracing. Use as reference and optional provider-facing
  adapter; a delegated agent must receive no more authority or budget than
  its parent.
  https://openai.github.io/openai-agents-js/
- LangGraph: thread checkpoints, cross-thread stores, graph execution and
  interruptions. Its interrupt documentation warns that resumed nodes
  restart; idempotency is required for effects before interruption. Adopt
  explicit transition/continuation invariants, not a second graph engine.
  https://docs.langchain.com/oss/javascript/langgraph/persistence
  https://docs.langchain.com/oss/javascript/langgraph/interrupts
- Mastra: agent tools, memory, workflows, supervisors and Studio. Useful
  reference for run inspection, evaluation and debugging UX.
  https://mastra.ai/docs/agents/overview
  https://mastra.ai/docs/studio/overview
- Temporal: durable workflow and activity execution reference. Compare
  retry, timers, event history and failure recovery before deciding whether
  an optional workflow adapter is justified.
  https://docs.temporal.io/

Decision: no blind package upgrade, no vendor framework copied, no new
external dependencies. Use tested interfaces, exact version pins, dependency
review and evidence of compatibility. Existing product Eve upgrades belong
to a separate reviewed migration, without replacing product identity.

## Next acceptance gates (existing backlog)

1. R3.1 #18: capture actual source-versioned, sanitized controlled traces;
   replay via existing product parser and record coverage/gaps. Include
   message-only, one/multi-tool, error, cancel, reconnect and human input.
2. R2.5 #15: leases/fencing and effect reconciliation; R2.4 #14 executable
   continuation remains disabled until safe.
3. R3.2 #19, R3.3 #20: separate, default-off server-only compatibility adapter;
   exact trusted principal binding and session namespace, cursor negotiation,
   interruption and error tests. Never forward a bearer to the model.
4. R3.4 #21, R3.5 #22: allowlisted read/draft bridge to product backend,
   existing RBAC/approval semantics; no direct business database access.
5. R3.6 #23: controlled read-only shadow, compare response/trace, no double
   side effects and no customer-visible shadow answer, then scoped canary
   with rollback. No production cutover before acceptance.
6. R4/R5 (#4/#5), R6 (#6), R8 (#8), R9 (#9): durable wake/schedules,
   supervisor/worker delegation with quotas, approval policy, isolated memory,
   tool isolation and eval/trace observability. Reuse existing product
   capabilities; do not build a parallel task dashboard or scheduler.

## Reproduce

Run the Playground with no model key, complete each of the three demo
scenarios, export its Eve fixture, check terminal content/tool results and
read the suffix at every possible index. Use only a disposable product test
environment to pass the fixture to the existing Eve stream consumer.
The runtime repo tests verify fixture invariants and HTTP contract; execution
of the actual product parser, real captures, authentication and UI acceptance
are independent outstanding gates. No network, model spend, or real mutations
occur during fixture export.
