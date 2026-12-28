import type { SessionId } from "@remcod/protocol";
import { z } from "zod";

import { defineTool, type ToolDefinition } from "./index.js";

const MAX_TASKS = 128;
const MAX_DEPENDENCIES = 32;
const MAX_APPEND_TASKS = 32;
const MAX_SESSIONS = 32;
const DEFAULT_PAGE = 16;
const MAX_PAGE = 32;

const taskIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const titleSchema = z.string().min(1).max(160).regex(/\S/u);
const reasonSchema = z.string().min(1).max(512).regex(/\S/u);
const prioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
const statusSchema = z.enum([
  "pending",
  "in_progress",
  "blocked",
  "completed",
  "failed",
  "cancelled",
]);
const revisionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const newTaskSchema = z
  .object({
    id: taskIdSchema,
    title: titleSchema,
    priority: prioritySchema,
    dependsOn: z.array(taskIdSchema).max(MAX_DEPENDENCIES),
    note: z.string().max(512).optional(),
  })
  .strict();
const taskSchema = newTaskSchema.extend({
  status: statusSchema,
  reason: reasonSchema.nullable(),
});
const listedTaskSchema = taskSchema.extend({
  isReady: z.boolean(),
  unmetDependencyIds: z.array(taskIdSchema).max(MAX_DEPENDENCIES),
});
const createSchema = z
  .object({ tasks: z.array(newTaskSchema).min(1).max(MAX_TASKS) })
  .strict();
const listSchema = z
  .object({
    expectedRevision: revisionSchema.optional(),
    offset: z.number().int().min(0).max(MAX_TASKS).optional(),
    limit: z.number().int().min(1).max(MAX_PAGE).optional(),
  })
  .strict();
const changeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("append"),
      tasks: z.array(newTaskSchema).min(1).max(MAX_APPEND_TASKS),
    })
    .strict(),
  z.object({ kind: z.literal("revise"), task: newTaskSchema }).strict(),
  z
    .object({
      kind: z.literal("transition"),
      taskId: taskIdSchema,
      status: statusSchema,
      reason: reasonSchema.optional(),
    })
    .strict(),
]);
const updateSchema = z
  .object({ expectedRevision: revisionSchema, change: changeSchema })
  .strict();
const errorCodeSchema = z.enum([
  "PLAN_NOT_FOUND",
  "PLAN_EXISTS",
  "REVISION_CONFLICT",
  "CAPACITY_EXCEEDED",
  "DUPLICATE_TASK",
  "DUPLICATE_DEPENDENCY",
  "DANGLING_DEPENDENCY",
  "CYCLE",
  "UNKNOWN_TASK",
  "INVALID_TRANSITION",
  "DEPENDENCIES_UNSATISFIED",
  "PAGE_REVISION_REQUIRED",
  "INVALID_PAGE",
]);
const resultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      revision: revisionSchema,
      draftOnly: z.literal(true),
      durability: z.literal("process-local"),
      tasks: z.array(listedTaskSchema).max(MAX_PAGE),
      totalTasks: z.number().int().min(1).max(MAX_TASKS),
      readyTaskIds: z.array(taskIdSchema).max(MAX_TASKS),
      nextOffset: z.number().int().min(1).max(MAX_TASKS).nullable(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: errorCodeSchema,
      currentRevision: revisionSchema.nullable(),
    })
    .strict(),
]);

export type NewPlanTask = z.infer<typeof newTaskSchema>;
export type CreateTaskPlanInput = z.infer<typeof createSchema>;
export type ListTaskPlanInput = z.infer<typeof listSchema>;
export type UpdateTaskPlanInput = z.infer<typeof updateSchema>;
export type TaskPlanResult = z.infer<typeof resultSchema>;
type PlanTask = z.infer<typeof taskSchema>;
type TaskStatus = PlanTask["status"];
type ErrorCode = z.infer<typeof errorCodeSchema>;
type PlanFailure = Extract<TaskPlanResult, { ok: false }>;

interface PlanSnapshot {
  readonly revision: number;
  readonly tasks: ReadonlyMap<string, PlanTask>;
}

const transitions: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ["in_progress", "blocked", "cancelled"],
  in_progress: ["blocked", "completed", "failed", "cancelled"],
  blocked: ["pending", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function failure(code: ErrorCode, currentRevision: number | null): PlanFailure {
  return { ok: false, code, currentRevision };
}

function newTask(task: NewPlanTask): PlanTask {
  return {
    id: task.id,
    title: task.title,
    priority: task.priority,
    dependsOn: [...task.dependsOn].sort(compare),
    ...(task.note === undefined ? {} : { note: task.note }),
    status: "pending",
    reason: null,
  };
}

function appendTasks(
  target: Map<string, PlanTask>,
  tasks: readonly NewPlanTask[],
): ErrorCode | undefined {
  if (target.size + tasks.length > MAX_TASKS) return "CAPACITY_EXCEEDED";
  for (const task of tasks) {
    if (target.has(task.id)) return "DUPLICATE_TASK";
    target.set(task.id, newTask(task));
  }
}

/** Linear-time Kahn validation over bounded nodes and dependency edges. */
function validateGraph(
  tasks: ReadonlyMap<string, PlanTask>,
): ErrorCode | undefined {
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const queue: string[] = [];
  for (const [id, task] of tasks) {
    const seen = new Set<string>();
    for (const parent of task.dependsOn) {
      if (seen.has(parent)) return "DUPLICATE_DEPENDENCY";
      if (!tasks.has(parent)) return "DANGLING_DEPENDENCY";
      seen.add(parent);
      const children = dependents.get(parent) ?? [];
      children.push(id);
      dependents.set(parent, children);
    }
    indegree.set(id, seen.size);
    if (seen.size === 0) queue.push(id);
  }

  for (let cursor = 0; cursor < queue.length; cursor++) {
    for (const id of dependents.get(queue[cursor]!) ?? []) {
      const remaining = indegree.get(id)! - 1;
      indegree.set(id, remaining);
      if (remaining === 0) queue.push(id);
    }
  }
  if (queue.length !== tasks.size) return "CYCLE";
}

function unmet(task: PlanTask, tasks: ReadonlyMap<string, PlanTask>): string[] {
  return task.dependsOn.filter((id) => tasks.get(id)?.status !== "completed");
}

function page(
  snapshot: PlanSnapshot,
  offset = 0,
  limit = DEFAULT_PAGE,
): TaskPlanResult {
  const tasks = [...snapshot.tasks.values()]
    .sort((a, b) => compare(a.id, b.id))
    .map((task) => {
      const unmetDependencyIds = unmet(task, snapshot.tasks);
      return {
        ...task,
        dependsOn: [...task.dependsOn],
        unmetDependencyIds,
        isReady: task.status === "pending" && unmetDependencyIds.length === 0,
      };
    });
  const readyTaskIds = tasks
    .filter((task) => task.isReady)
    .sort((a, b) => compare(a.priority, b.priority) || compare(a.id, b.id))
    .map((task) => task.id);
  if (offset > tasks.length) return failure("INVALID_PAGE", snapshot.revision);
  return {
    ok: true,
    revision: snapshot.revision,
    draftOnly: true,
    durability: "process-local",
    tasks: tasks.slice(offset, offset + limit),
    totalTasks: tasks.length,
    readyTaskIds,
    nextOffset: offset + limit < tasks.length ? offset + limit : null,
  };
}

function applyChange(
  tasks: Map<string, PlanTask>,
  change: UpdateTaskPlanInput["change"],
): ErrorCode | undefined {
  if (change.kind === "append") return appendTasks(tasks, change.tasks);
  const id = change.kind === "revise" ? change.task.id : change.taskId;
  const task = tasks.get(id);
  if (task === undefined) return "UNKNOWN_TASK";

  if (change.kind === "revise") {
    if (task.status !== "pending" && task.status !== "blocked") {
      return "INVALID_TRANSITION";
    }
    tasks.set(id, {
      ...newTask(change.task),
      status: task.status,
      reason: task.reason,
    });
    return;
  }

  const requiresReason =
    change.status === "blocked" || change.status === "failed";
  if (
    !transitions[task.status].includes(change.status) ||
    requiresReason !== (change.reason !== undefined)
  ) {
    return "INVALID_TRANSITION";
  }
  if (change.status === "in_progress" && unmet(task, tasks).length !== 0) {
    return "DEPENDENCIES_UNSATISFIED";
  }
  tasks.set(id, {
    ...task,
    status: change.status,
    reason: change.reason ?? null,
  });
}

export interface InMemoryTaskPlanOptions {
  /** Capacity is fail-closed; no silent eviction or session reuse. */
  readonly maxSessions?: number;
}

export type TaskPlanTools = readonly [
  ToolDefinition<CreateTaskPlanInput, TaskPlanResult>,
  ToolDefinition<ListTaskPlanInput, TaskPlanResult>,
  ToolDefinition<UpdateTaskPlanInput, TaskPlanResult>,
];

/**
 * Opt-in planning tools for one trusted runtime scope. Use a fresh factory
 * per runtime. Model input never selects a session or executes task content.
 */
export function createInMemoryTaskPlanTools(
  options: InMemoryTaskPlanOptions = {},
): TaskPlanTools {
  const maxSessions = options.maxSessions ?? MAX_SESSIONS;
  if (
    !Number.isSafeInteger(maxSessions) ||
    maxSessions < 1 ||
    maxSessions > MAX_SESSIONS
  ) {
    throw new RangeError("maxSessions must be an integer from 1 to 32");
  }
  const plans = new Map<SessionId, PlanSnapshot>();

  const create = defineTool({
    name: "task_plan_create",
    description:
      "Create a draft task plan for this session with bounded dependencies. Does not execute work or persist across restart.",
    inputSchema: createSchema,
    outputSchema: resultSchema,
    risk: "draft",
    timeoutMs: 1000,
    async execute(input, context) {
      const existing = plans.get(context.sessionId);
      if (existing) return failure("PLAN_EXISTS", existing.revision);
      if (plans.size >= maxSessions) return failure("CAPACITY_EXCEEDED", null);
      const tasks = new Map<string, PlanTask>();
      const error = appendTasks(tasks, input.tasks) ?? validateGraph(tasks);
      if (error) return failure(error, null);
      const next = { revision: 1, tasks };
      context.signal.throwIfAborted();
      plans.set(context.sessionId, next);
      return page(next);
    },
  });

  const list = defineTool({
    name: "task_plan_list",
    description:
      "Read a bounded page of the session draft plan and its deterministic ready IDs. Use expectedRevision for subsequent pages.",
    inputSchema: listSchema,
    outputSchema: resultSchema,
    risk: "read",
    timeoutMs: 1000,
    async execute(input, context) {
      const snapshot = plans.get(context.sessionId);
      if (!snapshot) return failure("PLAN_NOT_FOUND", null);
      if (
        input.expectedRevision !== undefined &&
        input.expectedRevision !== snapshot.revision
      ) {
        return failure("REVISION_CONFLICT", snapshot.revision);
      }
      if ((input.offset ?? 0) > 0 && input.expectedRevision === undefined) {
        return failure("PAGE_REVISION_REQUIRED", snapshot.revision);
      }
      return page(snapshot, input.offset, input.limit);
    },
  });

  const update = defineTool({
    name: "task_plan_update",
    description:
      "Compare-and-swap a draft task plan: append, revise pending/blocked tasks, or transition one task. Never executes task content.",
    inputSchema: updateSchema,
    outputSchema: resultSchema,
    risk: "draft",
    timeoutMs: 1000,
    async execute(input, context) {
      const snapshot = plans.get(context.sessionId);
      if (!snapshot) return failure("PLAN_NOT_FOUND", null);
      if (input.expectedRevision !== snapshot.revision) {
        return failure("REVISION_CONFLICT", snapshot.revision);
      }
      if (snapshot.revision === Number.MAX_SAFE_INTEGER) {
        return failure("CAPACITY_EXCEEDED", snapshot.revision);
      }

      // No await from reading the revision to replacing the snapshot: competing
      // calls in this process cannot both publish against the same revision.
      const tasks = new Map(snapshot.tasks);
      const error = applyChange(tasks, input.change) ?? validateGraph(tasks);
      if (error) return failure(error, snapshot.revision);
      const next = { revision: snapshot.revision + 1, tasks };
      context.signal.throwIfAborted();
      plans.set(context.sessionId, next);
      return page(next);
    },
  });

  return Object.freeze([create, list, update] as const);
}
