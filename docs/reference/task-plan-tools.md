# Process-local task plan tools

This is an opt-in tool-level planning slice for [R4.2 (#25)](https://github.com/remcod-ru/remcod-agent-runtime/issues/25).
It is not the durable Goal/Task Graph, scheduler, task handle, or a worker.
The provider-neutral runtime can expose three tools to a model:

```ts
import { createInMemoryTaskPlanTools } from "@remcod/tools";
import { defineAgent } from "@remcod/core";

const agent = defineAgent({
  id: "planning-agent",
  name: "Planning agent",
  instructions: "Maintain a draft task plan; do not execute external work.",
  model: { providerId: "scripted", model: "fixture" },
  tools: createInMemoryTaskPlanTools({ maxSessions: 4 }),
});
```

The host configures the provider separately. No provider, network, shell,
file, business-system or delegation capability is introduced by these tools.
The `draft` classification covers process-local metadata only; the list tool
is `read`. Task title/note/blocked reason are inert text, not instructions
to the runtime and not proof that work occurred.

## Contract

- `task_plan_create`: `{ tasks: [{ id, title, priority, dependsOn, note? }] }`
  creates one plan for the current trusted session at revision 1. Initial
  tasks are pending. IDs are unique ASCII identifiers (1–64 characters).
  Priority is one of P0, P1, P2, P3.
- `task_plan_list`: `{ expectedRevision?, offset?, limit? }` inspects one
  immutable-in-process snapshot. Initial page defaults to 16 tasks; maximum 32. Subsequent pages require the same expected revision. A stale revision
  returns a conflict rather than silently mixing pages.
- `task_plan_update`: `{ expectedRevision, change }` accepts exactly one
  change: `{ kind: "append", tasks }`, `{ kind: "revise", task }` or
  `{ kind: "transition", taskId, status, reason? }`. Append accepts forward
  references within the newly added group. Revise replaces title, note,
  priority and dependencies on pending/blocked tasks without changing their
  status. Every accepted update advances the revision by one; rejected changes
  leave both revision and graph unchanged. There is no delete/reset command.

Every successful response contains `ok: true`, `revision`, `draftOnly: true`,
`durability: "process-local"`, the current page with per-task `isReady` and
`unmetDependencyIds`, `totalTasks`, the complete bounded ready ID list, and a
nullable `nextOffset`. Tasks and dependencies use ASCII ID ordering; ready
IDs sort first by priority (P0 before P1 etc.) and then by ID. The same
snapshot produces the same ready set independently of input order, locale
or wall-clock time.

Domain failures return `{ ok: false, code, currentRevision }`; a nonexisting
plan gives a null revision. Strict JSON input validation is handled by
`defineTool`. In particular, a model cannot submit a session ID, tenant
identifier, URL, command, executable callback or unknown field.

### Lifecycle and readiness

| Current status | Permitted targets                     |
| -------------- | ------------------------------------- |
| pending        | in_progress, blocked, cancelled       |
| in_progress    | blocked, completed, failed, cancelled |
| blocked        | pending, cancelled                    |
| completed      | none                                  |
| failed         | none                                  |
| cancelled      | none                                  |

Entering blocked or failed requires a nonblank reason (up to 512 characters).
No reason is accepted for other transitions. Starting requires every listed
predecessor to be completed. A completed task cannot be reverted or revised.
Failed/cancelled predecessors never satisfy dependencies. Metadata status is a
draft assertion; an actual worker, durable authority and evidence validation
are not implemented here.

Validation rejects duplicate task IDs, duplicate dependency entries, missing
references and directed cycles before publishing a candidate map. Dependency
validation uses a nonrecursive linear-time traversal of at most 128 nodes and
4,096 edges (32 dependencies per task). Append adds at most 32 tasks in one
update. Title length is at most 160 characters and note length at most 512.
One ready set contains at most 128 IDs.

## Scope, lifetime and concurrency

Instantiate this factory once for each separately trusted runtime scope (not
a process-wide singleton). Its closure indexes by the session ID supplied by
the trusted runtime through `ToolExecutionContext`; it does not trust a model
to identify the owner. This is not a tenant authorization system. Do not share
a factory between runtime scopes that can reuse session IDs; a future durable
adapter must bind tenant, runtime, goal and plan identity explicitly.

The host can retain 1–32 sessions per factory (default 32). Capacity fails
closed, without silently discarding old plans. New factory/process means no
plans. The current snapshot is replaced synchronously after an expected-revision
comparison and validation, with no asynchronous gap; concurrent edits in the
same process cannot both publish against a single revision. Returned page data
does not alias the internal snapshot. There is no cross-process CAS, journal,
historical snapshot lookup, goal cancellation propagation, lease or automatic
restart recovery. Runtime event history is not a substitute for durable graph
storage. Cancellation is checked before publication; an interrupted response
after publication may be ambiguous, so inspect the latest revision instead of
blindly retrying a change.

Full R4.2 still requires #24 Goal ownership/lifecycle, durable plan versions
and causal references, typed non-dependency edge semantics, fenced transactional
storage and recovery tests. R4.3–R4.6 scheduling, human waits, event subscriptions,
and the #32 universal task handle remain separate.
