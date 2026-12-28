import { createId } from "@remcod/protocol";
import { describe, expect, it } from "vitest";

import {
  createInMemoryTaskPlanTools,
  ToolInputValidationError,
  type ToolExecutionContext,
  type TaskPlanResult,
  type NewPlanTask,
  type UpdateTaskPlanInput,
} from "./index.js";

const context = (
  session = "session-a",
  signal = new AbortController().signal,
) =>
  ({
    signal,
    sessionId: createId("SessionId", session),
    turnId: createId("TurnId", "turn"),
    stepId: createId("StepId", "step"),
    toolCallId: createId("ToolCallId", "call"),
    idempotencyKey: "fixture",
  }) satisfies ToolExecutionContext;

const task = (
  id: string,
  dependsOn: string[] = [],
  priority: NewPlanTask["priority"] = "P1",
): NewPlanTask => ({ id, title: id, priority, dependsOn });

function success(result: TaskPlanResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.code);
  return result;
}

describe("process-local task plan tools", () => {
  it("calculates a deterministic ready set and honors all required join dependencies", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools();
    const ctx = context();
    const initial = success(
      await create.execute(
        {
          tasks: [
            task("join", ["a", "b"], "P0"),
            task("b", [], "P0"),
            task("a"),
            task("c"),
          ],
        },
        ctx,
      ),
    );
    expect(initial).toMatchObject({
      revision: 1,
      durability: "process-local",
      draftOnly: true,
      readyTaskIds: ["b", "a", "c"],
    });
    expect(initial.tasks.map(({ id }) => id)).toEqual(["a", "b", "c", "join"]);
    expect(initial.tasks.find(({ id }) => id === "join")).toMatchObject({
      isReady: false,
      unmetDependencyIds: ["a", "b"],
    });

    expect(
      await update.execute(
        {
          expectedRevision: 1,
          change: { kind: "transition", taskId: "join", status: "in_progress" },
        },
        ctx,
      ),
    ).toEqual({
      ok: false,
      code: "DEPENDENCIES_UNSATISFIED",
      currentRevision: 1,
    });

    let revision = 1;
    for (const id of ["a", "b"]) {
      const started = success(
        await update.execute(
          {
            expectedRevision: revision,
            change: { kind: "transition", taskId: id, status: "in_progress" },
          },
          ctx,
        ),
      );
      revision = started.revision;
      const completed = success(
        await update.execute(
          {
            expectedRevision: revision,
            change: { kind: "transition", taskId: id, status: "completed" },
          },
          ctx,
        ),
      );
      revision = completed.revision;
      expect(completed.readyTaskIds.includes("join")).toBe(id === "b");
    }
    expect(success(await list.execute({}, ctx)).readyTaskIds).toEqual([
      "join",
      "c",
    ]);
    // Earlier result remains a snapshot, not an alias to mutable state.
    expect(initial.tasks.find(({ id }) => id === "a")?.status).toBe("pending");
    expect(
      await update.execute(
        {
          expectedRevision: revision,
          change: { kind: "transition", taskId: "a", status: "pending" },
        },
        ctx,
      ),
    ).toMatchObject({ ok: false, code: "INVALID_TRANSITION" });
  });

  it("rejects duplicated, dangling, self-dependent and cyclic tasks before publication", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools();
    const ctx = context();
    for (const [tasks, code] of [
      [[task("a"), task("a")], "DUPLICATE_TASK"],
      [[task("a", ["missing"])], "DANGLING_DEPENDENCY"],
      [[task("a", ["a"])], "CYCLE"],
      [[task("a", ["b"]), task("b", ["a"])], "CYCLE"],
      [[task("a"), task("b", ["a", "a"])], "DUPLICATE_DEPENDENCY"],
    ] as const) {
      expect(await create.execute({ tasks: [...tasks] }, ctx)).toEqual({
        ok: false,
        code,
        currentRevision: null,
      });
      expect(await list.execute({}, ctx)).toEqual({
        ok: false,
        code: "PLAN_NOT_FOUND",
        currentRevision: null,
      });
    }
    success(
      await create.execute({ tasks: [task("a"), task("b", ["a"])] }, ctx),
    );
    for (const [change, code] of [
      [{ kind: "revise" as const, task: task("a", ["b"]) }, "CYCLE"],
      [
        { kind: "append" as const, tasks: [task("c"), task("d", ["missing"])] },
        "DANGLING_DEPENDENCY",
      ],
      [{ kind: "append" as const, tasks: [task("a")] }, "DUPLICATE_TASK"],
    ] satisfies Array<[UpdateTaskPlanInput["change"], string]>) {
      expect(
        await update.execute({ expectedRevision: 1, change }, ctx),
      ).toMatchObject({ ok: false, code, currentRevision: 1 });
      expect(
        success(await list.execute({}, ctx)).tasks.map(({ id }) => id),
      ).toEqual(["a", "b"]);
    }
    const appended = success(
      await update.execute(
        {
          expectedRevision: 1,
          change: {
            kind: "append",
            tasks: [task("d", ["c"]), task("c", ["b"])],
          },
        },
        ctx,
      ),
    );
    expect(appended.revision).toBe(2);
    expect(appended.totalTasks).toBe(4);
  });

  it("revises only draft task metadata and returns defensive page snapshots", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools();
    const ctx = context();
    const input = {
      tasks: [{ ...task("a"), note: "original" }, task("b", ["a"])],
    };
    const first = success(await create.execute(input, ctx));
    input.tasks[0]!.title = "modified input";
    first.tasks[0]!.title = "modified response";
    first.tasks[0]!.dependsOn.push("b");
    first.readyTaskIds.splice(0, 1);
    expect(success(await list.execute({}, ctx))).toMatchObject({
      revision: 1,
      tasks: [
        { id: "a", title: "a", note: "original", dependsOn: [] },
        { id: "b" },
      ],
      readyTaskIds: ["a"],
    });
    const revised = success(
      await update.execute(
        {
          expectedRevision: 1,
          change: {
            kind: "revise",
            task: {
              ...task("b", [], "P0"),
              title: "Independent check",
              note: undefined,
            },
          },
        },
        ctx,
      ),
    );
    expect(revised.readyTaskIds).toEqual(["b", "a"]);
    expect(revised.tasks[1]).toMatchObject({
      title: "Independent check",
      status: "pending",
      dependsOn: [],
    });
    expect(revised.tasks[1]).not.toHaveProperty("note");
    expect(
      await update.execute(
        {
          expectedRevision: 2,
          change: {
            kind: "transition",
            taskId: "absent",
            status: "in_progress",
          },
        },
        ctx,
      ),
    ).toMatchObject({ ok: false, code: "UNKNOWN_TASK" });
    expect(
      await list.execute({ expectedRevision: 2, offset: 3 }, ctx),
    ).toMatchObject({ ok: false, code: "INVALID_PAGE" });
    expect(
      await update.execute(
        {
          expectedRevision: 2,
          change: {
            kind: "transition",
            taskId: "a",
            status: "in_progress",
            reason: "invalid",
          },
        },
        ctx,
      ),
    ).toMatchObject({ ok: false, code: "INVALID_TRANSITION" });
    expect(success(await list.execute({}, ctx)).revision).toBe(2);
  });

  it("enforces CAS for competing edits and rejects duplicate creation", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools();
    const ctx = context();
    success(await create.execute({ tasks: [task("start")] }, ctx));
    expect(
      await create.execute({ tasks: [task("replacement")] }, ctx),
    ).toMatchObject({ ok: false, code: "PLAN_EXISTS", currentRevision: 1 });
    const results = await Promise.all(
      ["a", "b"].map((id) =>
        update.execute(
          {
            expectedRevision: 1,
            change: { kind: "append", tasks: [task(id)] },
          },
          ctx,
        ),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, code: "REVISION_CONFLICT", currentRevision: 2 },
    ]);
    expect(success(await list.execute({}, ctx))).toMatchObject({
      revision: 2,
      totalTasks: 2,
    });
  });

  it("keeps explicit blockers, failed/cancelled dependencies and terminal tasks non-runnable", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools();
    const ctx = context();
    success(
      await create.execute(
        { tasks: [task("a"), task("b", ["a"]), task("c"), task("d", ["c"])] },
        ctx,
      ),
    );
    expect(
      await update.execute(
        {
          expectedRevision: 1,
          change: { kind: "transition", taskId: "a", status: "blocked" },
        },
        ctx,
      ),
    ).toMatchObject({ ok: false, code: "INVALID_TRANSITION" });
    const blocked = success(
      await update.execute(
        {
          expectedRevision: 1,
          change: {
            kind: "transition",
            taskId: "a",
            status: "blocked",
            reason: "Awaiting input",
          },
        },
        ctx,
      ),
    );
    expect(blocked.readyTaskIds).toEqual(["c"]);
    expect(blocked.tasks[0]).toMatchObject({
      status: "blocked",
      reason: "Awaiting input",
      isReady: false,
    });
    expect(
      success(
        await update.execute(
          {
            expectedRevision: 2,
            change: { kind: "transition", taskId: "a", status: "pending" },
          },
          ctx,
        ),
      ).readyTaskIds,
    ).toEqual(["a", "c"]);
    success(
      await update.execute(
        {
          expectedRevision: 3,
          change: { kind: "transition", taskId: "a", status: "in_progress" },
        },
        ctx,
      ),
    );
    expect(
      await update.execute(
        {
          expectedRevision: 4,
          change: { kind: "revise", task: task("a", ["d"]) },
        },
        ctx,
      ),
    ).toMatchObject({ ok: false, code: "INVALID_TRANSITION" });
    success(
      await update.execute(
        {
          expectedRevision: 4,
          change: {
            kind: "transition",
            taskId: "a",
            status: "failed",
            reason: "Rejected",
          },
        },
        ctx,
      ),
    );
    success(
      await update.execute(
        {
          expectedRevision: 5,
          change: { kind: "transition", taskId: "c", status: "cancelled" },
        },
        ctx,
      ),
    );
    expect(success(await list.execute({}, ctx)).readyTaskIds).toEqual([]);
  });

  it("binds state to the trusted session context, caps retained sessions, and never claims restart recovery", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools({
      maxSessions: 1,
    });
    success(
      await create.execute(
        { tasks: [task("constructor")] },
        context("tenant-a"),
      ),
    );
    expect(await list.execute({}, context("tenant-b"))).toMatchObject({
      ok: false,
      code: "PLAN_NOT_FOUND",
    });
    expect(
      await update.execute(
        {
          expectedRevision: 1,
          change: { kind: "append", tasks: [task("other")] },
        },
        context("tenant-b"),
      ),
    ).toMatchObject({ ok: false, code: "PLAN_NOT_FOUND" });
    expect(
      await create.execute({ tasks: [task("other")] }, context("tenant-b")),
    ).toMatchObject({ ok: false, code: "CAPACITY_EXCEEDED" });
    await expect(
      list.execute({ sessionId: "tenant-a" } as never, context("tenant-b")),
    ).rejects.toBeInstanceOf(ToolInputValidationError);
    const [, freshList] = createInMemoryTaskPlanTools();
    expect(await freshList.execute({}, context("tenant-a"))).toMatchObject({
      ok: false,
      code: "PLAN_NOT_FOUND",
    });
    expect(
      success(await list.execute({}, context("tenant-a"))).tasks,
    ).toHaveLength(1);
    expect(() =>
      createInMemoryTaskPlanTools({ maxSessions: Infinity }),
    ).toThrow();
  });

  it("requires a matching revision for subsequent pages and independently bounds list output", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools();
    const ctx = context();
    const tasks = Array.from({ length: 40 }, (_, n) =>
      task("t-" + String(n).padStart(2, "0")),
    );
    const first = success(await create.execute({ tasks }, ctx));
    expect(first.tasks).toHaveLength(16);
    expect(first.nextOffset).toBe(16);
    expect(first.readyTaskIds).toHaveLength(40);
    expect(await list.execute({ offset: 16 }, ctx)).toMatchObject({
      ok: false,
      code: "PAGE_REVISION_REQUIRED",
    });
    const page = success(
      await list.execute({ expectedRevision: 1, offset: 16, limit: 32 }, ctx),
    );
    expect(page.tasks).toHaveLength(24);
    expect(page.nextOffset).toBeNull();
    success(
      await update.execute(
        {
          expectedRevision: 1,
          change: { kind: "append", tasks: [task("new")] },
        },
        ctx,
      ),
    );
    expect(
      await list.execute({ expectedRevision: 1, offset: 16, limit: 32 }, ctx),
    ).toMatchObject({
      ok: false,
      code: "REVISION_CONFLICT",
      currentRevision: 2,
    });
    await expect(list.execute({ limit: 33 }, ctx)).rejects.toBeInstanceOf(
      ToolInputValidationError,
    );
    await expect(list.execute({ offset: -1 }, ctx)).rejects.toBeInstanceOf(
      ToolInputValidationError,
    );
  });

  it("bounds and validates graph payloads and observes abort before mutation", async () => {
    const [create, list, update] = createInMemoryTaskPlanTools();
    const ctx = context();
    await expect(
      create.execute(
        { tasks: [task("a"), { ...task("b"), command: "shell" }] } as never,
        ctx,
      ),
    ).rejects.toBeInstanceOf(ToolInputValidationError);
    await expect(
      create.execute(
        {
          tasks: [
            task(
              "a",
              Array.from({ length: 33 }, (_, n) => "d" + n),
            ),
          ],
        },
        ctx,
      ),
    ).rejects.toBeInstanceOf(ToolInputValidationError);
    await expect(
      create.execute(
        { tasks: Array.from({ length: 129 }, (_, n) => task("t" + n)) },
        ctx,
      ),
    ).rejects.toBeInstanceOf(ToolInputValidationError);
    const aborted = AbortSignal.abort(new Error("cancelled"));
    await expect(
      create.execute({ tasks: [task("a")] }, context("session-a", aborted)),
    ).rejects.toThrow("cancelled");
    expect(await list.execute({}, ctx)).toMatchObject({
      ok: false,
      code: "PLAN_NOT_FOUND",
    });
    success(
      await create.execute(
        {
          tasks: Array.from({ length: 128 }, (_, n) =>
            task("t" + n, n ? ["t" + (n - 1)] : []),
          ),
        },
        ctx,
      ),
    );
    expect(
      await update.execute(
        {
          expectedRevision: 1,
          change: { kind: "append", tasks: [task("overflow")] },
        },
        ctx,
      ),
    ).toMatchObject({
      ok: false,
      code: "CAPACITY_EXCEEDED",
      currentRevision: 1,
    });
    expect(success(await list.execute({}, ctx)).readyTaskIds).toEqual(["t0"]);
  });

  it("matches an independent oracle for generated DAGs regardless of input order", async () => {
    let seed = 137;
    const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    for (let fixture = 0; fixture < 16; fixture++) {
      const tasks = Array.from({ length: 40 }, (_, i) =>
        task(
          "n" + String(i).padStart(2, "0"),
          Array.from(
            { length: i },
            (_, j) => "n" + String(j).padStart(2, "0"),
          ).filter(() => random() < 0.15),
          random() < 0.4 ? "P0" : "P1",
        ),
      );
      const [create, list, update] = createInMemoryTaskPlanTools();
      const [other] = createInMemoryTaskPlanTools();
      const ctx = context();
      const first = success(await create.execute({ tasks }, ctx));
      const reversed = success(
        await other.execute(
          {
            tasks: [...tasks].reverse().map((entry) => ({
              ...entry,
              dependsOn: [...entry.dependsOn].reverse(),
            })),
          },
          ctx,
        ),
      );
      expect(reversed).toEqual(first);
      const completed = new Set<string>();
      let revision = 1;
      for (let step = 0; step < tasks.length; step++) {
        const expected = tasks
          .filter(
            (entry) =>
              !completed.has(entry.id) &&
              entry.dependsOn.every((id) => completed.has(id)),
          )
          .sort(
            (a, b) =>
              a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id),
          )
          .map((entry) => entry.id);
        expect(success(await list.execute({}, ctx)).readyTaskIds).toEqual(
          expected,
        );
        const id = expected[Math.floor(random() * expected.length)]!;
        revision = success(
          await update.execute(
            {
              expectedRevision: revision,
              change: { kind: "transition", taskId: id, status: "in_progress" },
            },
            ctx,
          ),
        ).revision;
        revision = success(
          await update.execute(
            {
              expectedRevision: revision,
              change: { kind: "transition", taskId: id, status: "completed" },
            },
            ctx,
          ),
        ).revision;
        completed.add(id);
      }
      expect(success(await list.execute({}, ctx)).readyTaskIds).toEqual([]);
    }
  });
});
