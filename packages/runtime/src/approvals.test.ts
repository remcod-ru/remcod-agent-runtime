import { defineAgent } from "@remcod/core";
import { ProviderRegistry, type ModelRequest } from "@remcod/model-router";
import { createApprovalLedger, createPolicyEngine } from "@remcod/policy";
import { createId, type JsonValue, type RuntimeEvent } from "@remcod/protocol";
import { defineTool } from "@remcod/tools";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createInMemoryRuntimeStore,
  createRuntime,
  VersionConflictError,
  type AgentRuntime,
} from "./index.js";
import { reduceRuntimeEvents } from "./reducer.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

type ScriptedResponse =
  | {
      readonly kind: "tool_calls";
      readonly calls: readonly {
        readonly id: string;
        readonly name: string;
        readonly input: JsonValue;
      }[];
    }
  | { readonly kind: "message"; readonly content: JsonValue };

function scriptedProvider(script: readonly ScriptedResponse[]) {
  let cursor = 0;
  const toolBudgets: number[] = [];
  return {
    toolBudgets,
    id: "scripted",
    remaining() {
      return script.length - cursor;
    },
    async generate(request: ModelRequest) {
      toolBudgets.push(request.remaining.maxToolCalls);
      const next = script[cursor];
      cursor += 1;
      if (!next) throw new Error("script exhausted");
      if (next.kind === "message") {
        return {
          kind: "message" as const,
          content: next.content,
          usage: USAGE,
        };
      }
      return {
        kind: "tool_calls" as const,
        calls: next.calls.map((call) => ({
          ...call,
          id: createId("ToolCallId", call.id),
        })),
        usage: USAGE,
      };
    },
  };
}

function approvalsHarness(
  script: readonly ScriptedResponse[],
  options: {
    readonly tool: ReturnType<typeof defineTool>;
    readonly approvals: ReturnType<typeof createApprovalLedger>;
    readonly policy?: ReturnType<typeof createPolicyEngine>;
    readonly clock?: () => Date;
    readonly store?: ReturnType<typeof createInMemoryRuntimeStore>;
    readonly outputSchema?: z.ZodType<JsonValue>;
    readonly maxToolCalls?: number;
    readonly maxSteps?: number;
  },
) {
  const provider = scriptedProvider(script);
  const providers = new ProviderRegistry();
  providers.register(provider as never);
  const agent = defineAgent({
    id: "agent-1",
    name: "Agent One",
    instructions: "Be deterministic.",
    model: { providerId: provider.id, model: "scripted" },
    tools: [options.tool] as never,
    outputSchema: options.outputSchema,
  });
  const runtime = createRuntime({
    agents: [agent],
    providers,
    store: options.store ?? createInMemoryRuntimeStore(),
    policy: options.policy ?? createPolicyEngine(),
    approvals: options.approvals,
    defaults: {
      ...(options.maxToolCalls === undefined
        ? {}
        : { maxToolCalls: options.maxToolCalls }),
      ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    },
    ...(options.clock ? { clock: options.clock } : {}),
  });
  return { runtime, provider };
}

function writeTool(executions: { count: number }) {
  return defineTool({
    name: "invoices.create",
    description: "Side effect",
    inputSchema: z.object({ amount: z.number() }),
    outputSchema: z.object({ ok: z.boolean() }),
    risk: "write" as const,
    timeoutMs: 1_000,
    async execute() {
      executions.count += 1;
      return { ok: true };
    },
  });
}

async function readEvents(runtime: AgentRuntime, sessionId: string) {
  const events: RuntimeEvent[] = [];
  for await (const event of runtime.events({
    sessionId: sessionId as never,
  })) {
    events.push(event);
  }
  return events;
}

describe("interactive approvals", () => {
  it("parks a side-effecting call in waiting_input and reports the request", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });

    const result = await runtime.runTurn({
      sessionId: session.id,
      input: "create an invoice",
    });

    expect(result.session.status).toBe("waiting_input");
    expect(result.turn.status).toBe("waiting_input");
    expect(result.pendingApproval?.toolName).toBe(tool.name);
    expect(result.pendingApproval?.risk).toBe("write");
    expect(result.pendingApproval?.requestId).toMatch(/^apv_/);
    expect(executions.count).toBe(0);

    const events = await readEvents(runtime, session.id);
    const requested = events.find((event) => event.type === "input.requested");
    expect(requested).toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "tool.failed" &&
          (event.data.error as { code: string }).code === "POLICY_REQUIRED",
      ),
    ).toBe(true);
  });

  it("refuses runTurn and a pending resume without writing events", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    await runtime.runTurn({ sessionId: session.id, input: "create" });
    const before = (await readEvents(runtime, session.id)).length;

    await expect(
      runtime.runTurn({ sessionId: session.id, input: "again" }),
    ).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      details: { reason: "approval_pending" },
    });
    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "POLICY_REQUIRED",
      details: { outcome: "approval_pending" },
    });
    expect((await readEvents(runtime, session.id)).length).toBe(before);
    expect(executions.count).toBe(0);
  });

  it("resumes the same turn at maxToolCalls=1 and executes the call once", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime, provider } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
        { kind: "message", content: { answer: "created" } },
      ],
      { tool, approvals, maxToolCalls: 1 },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create an invoice",
    });
    const requestId = parked.pendingApproval?.requestId as string;

    approvals.decide(requestId, {
      principalId: "principal-1",
      approved: true,
    });

    const before = (await readEvents(runtime, session.id)).length;
    await expect(
      runtime.resumeTurn({
        sessionId: session.id,
        expectedSessionVersion: parked.session.version - 1,
      }),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      actualVersion: parked.session.version,
    });
    expect((await readEvents(runtime, session.id)).length).toBe(before);
    expect(executions.count).toBe(0);
    expect(approvals.get(requestId)?.consumedAt).toBeNull();

    const resumed = await runtime.resumeTurn({
      sessionId: session.id,
      expectedSessionVersion: parked.session.version,
    });
    expect(resumed.session.status).toBe("completed");
    expect(resumed.turn.id).toBe(parked.turn.id);
    expect(resumed.turn.status).toBe("completed");
    expect(provider.toolBudgets).toEqual([1, 0]);
    expect(resumed.output).toEqual({ answer: "created" });
    expect(provider.remaining()).toBe(0);
    expect(executions.count).toBe(1);
    expect(approvals.get(requestId)?.consumedAt).not.toBeNull();

    const events = await readEvents(runtime, session.id);
    const receivedIndex = events.findIndex(
      (event) => event.type === "input.received",
    );
    const startedIndex = events.findIndex(
      (event) => event.type === "tool.started",
    );
    expect(receivedIndex).toBeGreaterThanOrEqual(0);
    expect(receivedIndex).toBeLessThan(startedIndex);
    const started = events.filter((event) => event.type === "tool.started");
    const completed = events.filter((event) => event.type === "tool.completed");
    expect(started).toHaveLength(1);
    expect(completed).toHaveLength(1);
    const requested = events.filter((event) => event.type === "tool.requested");
    expect(requested).toHaveLength(2);
    const callIds = requested.map((event) => event.data.call.id);
    expect(callIds).toEqual(["call-1", "call-1"]);
    expect(requested[0]?.data.idempotencyKey).toBe(
      requested[1]?.data.idempotencyKey,
    );
    expect(requested[0]?.stepId).not.toBe(requested[1]?.stepId);
    const reduced = reduceRuntimeEvents(events);
    expect(reduced.turns.get(parked.turn.id)?.status).toBe("completed");
    expect(reduced.toolCalls).toBe(2); // Audit attempts, not budget slots.
    expect(
      [...reduced.steps.values()]
        .filter((step) => step.kind === "tool")
        .map((step) => step.status),
    ).toEqual(["failed", "completed"]);
  });

  it("normalizes the final message once after an approved write", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const normalize = vi.fn((amount: number) => amount * 100);
    const { runtime, provider } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
        { kind: "message", content: { amount: 10 } },
      ],
      {
        tool,
        approvals,
        outputSchema: z.object({ amount: z.number().overwrite(normalize) }),
      },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create an invoice",
    });
    expect(normalize).not.toHaveBeenCalled();
    approvals.decide(parked.pendingApproval!.requestId, {
      principalId: "principal-1",
      approved: true,
    });
    const resumed = await runtime.resumeTurn({
      sessionId: session.id,
      expectedSessionVersion: parked.session.version,
    });

    const expected = { amount: 1000 };
    expect(resumed.output).toEqual(expected);
    expect(resumed.turn.output).toEqual(expected);
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(executions.count).toBe(1);
    expect(provider.remaining()).toBe(0);
    const events = await readEvents(runtime, session.id);
    expect(events.at(-1)).toMatchObject({
      type: "session.completed",
      data: { output: expected },
    });
    expect(
      reduceRuntimeEvents(events).turns.get(parked.turn.id)?.output,
    ).toEqual(expected);
  });

  it("rejects a new call at maxToolCalls=0 before requesting approval", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals, maxToolCalls: 0 },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    await expect(
      runtime.runTurn({ sessionId: session.id, input: "create" }),
    ).rejects.toMatchObject({
      code: "BUDGET_EXCEEDED",
      details: { budget: "maxToolCalls", actual: 1, limit: 0 },
    });
    const events = await readEvents(runtime, session.id);
    const approvalRequests = events.filter(
      (event) => event.type === "input.requested",
    );
    const toolRequests = events.filter(
      (event) => event.type === "tool.requested",
    );
    expect(approvalRequests).toHaveLength(0);
    expect(toolRequests).toHaveLength(0);
    expect(executions.count).toBe(0);
  });

  it("charges each newly parked call in the same batch exactly once", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime, provider } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [
            { id: "call-1", name: tool.name, input: { amount: 10 } },
            { id: "call-2", name: tool.name, input: { amount: 20 } },
          ],
        },
        { kind: "message", content: "done" },
      ],
      { tool, approvals, maxToolCalls: 2 },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const first = await runtime.runTurn({
      sessionId: session.id,
      input: "create both",
    });
    const firstId = first.pendingApproval?.requestId as string;
    approvals.decide(firstId, { principalId: "principal-1", approved: true });
    const second = await runtime.resumeTurn({
      sessionId: session.id,
      expectedSessionVersion: first.session.version,
    });
    expect(second.turn.id).toBe(first.turn.id);
    expect(second.turn.status).toBe("waiting_input");
    expect(executions.count).toBe(1);
    const secondId = second.pendingApproval?.requestId as string;
    expect(secondId).not.toBe(firstId);
    approvals.decide(secondId, { principalId: "principal-1", approved: true });
    const before = await readEvents(runtime, session.id);
    await expect(
      runtime.resumeTurn({
        sessionId: session.id,
        expectedSessionVersion: first.session.version,
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await readEvents(runtime, session.id)).toEqual(before);
    expect(approvals.get(secondId)?.consumedAt).toBeNull();
    const completed = await runtime.resumeTurn({
      sessionId: session.id,
      expectedSessionVersion: second.session.version,
    });
    expect(completed.turn.id).toBe(first.turn.id);
    expect(completed.output).toBe("done");
    expect(executions.count).toBe(2);
    expect(provider.toolBudgets).toEqual([2, 0]);
    expect(approvals.get(firstId)?.consumedAt).not.toBeNull();
    expect(approvals.get(secondId)?.consumedAt).not.toBeNull();
  });

  it("does not exempt the unvisited tail of a parked batch from budget", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [
            { id: "call-1", name: tool.name, input: { amount: 10 } },
            { id: "call-2", name: tool.name, input: { amount: 20 } },
          ],
        },
      ],
      { tool, approvals, maxToolCalls: 1 },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create both",
    });
    approvals.decide(parked.pendingApproval?.requestId as string, {
      principalId: "principal-1",
      approved: true,
    });
    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "BUDGET_EXCEEDED",
      details: { budget: "maxToolCalls", actual: 2, limit: 1 },
    });
    expect(executions.count).toBe(1);
    const events = await readEvents(runtime, session.id);
    expect(
      events
        .filter((event) => event.type === "tool.requested")
        .map((event) => event.data.call.id),
    ).toEqual(["call-1", "call-1"]);
    const requests = events.filter((event) => event.type === "input.requested");
    expect(requests).toHaveLength(1);
    expect((await runtime.getSession(session.id))?.status).toBe("failed");
  });

  it("charges a later model proposal even if its call ID was already used", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const response = {
      kind: "tool_calls" as const,
      calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
    };
    const { runtime, provider } = approvalsHarness([response, response], {
      tool,
      approvals,
      maxToolCalls: 1,
    });
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create",
    });
    approvals.decide(parked.pendingApproval?.requestId as string, {
      principalId: "principal-1",
      approved: true,
    });
    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "BUDGET_EXCEEDED",
      details: { budget: "maxToolCalls", actual: 2, limit: 1 },
    });
    expect(provider.toolBudgets).toEqual([1, 0]);
    expect(executions.count).toBe(1);
    const events = await readEvents(runtime, session.id);
    const requests = events.filter((event) => event.type === "tool.requested");
    expect(requests).toHaveLength(2);
  });

  it("keeps pending, concurrent and repeated resumes single-use at the limit", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const store = createInMemoryRuntimeStore();
    const claim = vi.spyOn(store, "claimIdempotency");
    const consume = vi.fn(approvals.consume);
    const trackedApprovals = { ...approvals, consume };
    const { runtime, provider } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
        { kind: "message", content: "done" },
      ],
      { tool, approvals: trackedApprovals, store, maxToolCalls: 1 },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create",
    });
    const input = {
      sessionId: session.id,
      expectedSessionVersion: parked.session.version,
    };
    const requestId = parked.pendingApproval?.requestId as string;
    const before = await readEvents(runtime, session.id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(runtime.resumeTurn(input)).rejects.toMatchObject({
        code: "POLICY_REQUIRED",
        details: { outcome: "approval_pending" },
      });
    }
    expect(await readEvents(runtime, session.id)).toEqual(before);
    expect(claim).not.toHaveBeenCalled();
    approvals.decide(requestId, {
      principalId: "principal-1",
      approved: true,
    });
    consume.mockClear();
    const cas = vi.spyOn(store, "compareAndSetSession");
    cas.mockRejectedValueOnce(
      new VersionConflictError(
        parked.session.version,
        parked.session.version + 1,
      ),
    );
    await expect(runtime.resumeTurn(input)).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect(await readEvents(runtime, session.id)).toEqual(before);
    expect(consume).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(approvals.get(requestId)?.consumedAt).toBeNull();
    const first = runtime.resumeTurn(input);
    const second = runtime.resumeTurn(input);
    const results = await Promise.allSettled([first, second]);
    expect(results[0]).toMatchObject({
      status: "fulfilled",
      value: { turn: { id: parked.turn.id, status: "completed" } },
    });
    expect(results[1]).toMatchObject({
      status: "rejected",
      reason: { code: "VERSION_CONFLICT" },
    });
    const after = await readEvents(runtime, session.id);
    await expect(runtime.resumeTurn(input)).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      details: { reason: "no_parked_turn" },
    });
    expect(await readEvents(runtime, session.id)).toEqual(after);
    expect(provider.toolBudgets).toEqual([1, 0]);
    expect(executions.count).toBe(1);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(approvals.get(requestId)?.consumedAt).not.toBeNull();
    for (const type of [
      "input.requested",
      "input.received",
      "tool.started",
      "tool.completed",
      "session.completed",
    ]) {
      expect(after.filter((event) => event.type === type)).toHaveLength(1);
    }
  });

  it("still enforces maxSteps before executing a resumed call", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals, maxToolCalls: 1, maxSteps: 2 },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create",
    });
    const requestId = parked.pendingApproval?.requestId as string;
    approvals.decide(requestId, {
      principalId: "principal-1",
      approved: true,
    });
    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "BUDGET_EXCEEDED",
      details: { budget: "maxSteps", actual: 3, limit: 2 },
    });
    expect(approvals.get(requestId)?.consumedAt).toBeNull();
    expect(executions.count).toBe(0);
  });

  it("marks the running turn failed if parking cannot be persisted", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const store = createInMemoryRuntimeStore();
    const cas = store.compareAndSetSession.bind(store);
    vi.spyOn(store, "compareAndSetSession").mockImplementation(
      async (id, version, update, events) => {
        if (update.status === "waiting_input")
          throw new Error("parking write failed");
        return cas(id, version, update, events);
      },
    );
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals, store },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    await expect(
      runtime.runTurn({ sessionId: session.id, input: "create" }),
    ).rejects.toMatchObject({
      code: "PROVIDER_FAILED",
      message: "parking write failed",
    });
    expect((await runtime.getSession(session.id))?.status).toBe("failed");
    expect(await readEvents(runtime, session.id)).toContainEqual(
      expect.objectContaining({
        type: "turn.status_changed",
        data: expect.objectContaining({ from: "running", to: "failed" }),
      }),
    );
    expect(executions.count).toBe(0);
  });

  it("cancels fail-closed when the approval is denied", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create an invoice",
    });
    approvals.decide(parked.pendingApproval?.requestId as string, {
      principalId: "principal-1",
      approved: false,
    });

    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "POLICY_REQUIRED",
      details: { outcome: "denied" },
    });
    expect(executions.count).toBe(0);
    const sessionAfter = await runtime.getSession(session.id);
    expect(sessionAfter?.status).toBe("cancelled");
    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("cancels fail-closed when the approval expired before resume", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const clock = () => new Date(now);
    const approvals = createApprovalLedger({ clock });
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals, clock },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create an invoice",
    });
    approvals.decide(parked.pendingApproval?.requestId as string, {
      principalId: "principal-1",
      approved: true,
    });
    now += 16 * 60 * 1000;

    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "POLICY_REQUIRED",
      details: { outcome: "expired" },
    });
    expect(executions.count).toBe(0);
    expect((await runtime.getSession(session.id))?.status).toBe("cancelled");
  });

  it("withdraws the pending question when the session is cancelled, so a late answer cannot authorize work", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "create an invoice",
    });
    const requestId = parked.pendingApproval?.requestId as string;
    await runtime.cancelSession(session.id, "stop");
    expect(approvals.get(requestId)?.status).toBe("withdrawn");
    const events = await readEvents(runtime, session.id);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn.status_changed",
        turnId: parked.turn.id,
        data: expect.objectContaining({
          from: "waiting_input",
          to: "cancelled",
          reason: "stop",
        }),
      }),
    );
    // The human answers after the question is gone: the answer is refused.
    expect(() =>
      approvals.decide(requestId, {
        principalId: "principal-1",
        approved: true,
      }),
    ).toThrowError(/already withdrawn/);

    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      details: { reason: "no_parked_turn" },
    });
    expect(executions.count).toBe(0);
  });

  it("retains the parked turn and approval if the cancellation CAS rejects", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const store = createInMemoryRuntimeStore();
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals, store },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const parked = await runtime.runTurn({
      sessionId: session.id,
      input: "go",
    });
    const requestId = parked.pendingApproval?.requestId as string;
    const before = await readEvents(runtime, session.id);
    const cas = vi.spyOn(store, "compareAndSetSession");
    cas.mockRejectedValueOnce(
      new VersionConflictError(
        parked.session.version,
        parked.session.version + 1,
      ),
    );

    await expect(runtime.cancelSession(session.id)).rejects.toBeInstanceOf(
      VersionConflictError,
    );
    expect(await readEvents(runtime, session.id)).toEqual(before);
    expect(approvals.get(requestId)?.status).toBe("pending");

    await expect(runtime.cancelSession(session.id)).resolves.toMatchObject({
      status: "cancelled",
    });
    const events = await readEvents(runtime, session.id);
    expect(
      events.filter((event) => event.type === "session.cancelled"),
    ).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn.status_changed",
        turnId: parked.turn.id,
        data: { from: "waiting_input", to: "cancelled" },
      }),
    );
    expect(approvals.get(requestId)?.status).toBe("withdrawn");
    expect(executions.count).toBe(0);
  });

  it("cancels a turn when its approval parking CAS commits during cancellation", async () => {
    const executions = { count: 0 };
    const tool = writeTool(executions);
    const approvals = createApprovalLedger();
    const store = createInMemoryRuntimeStore();
    const persisted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cancelling = Promise.withResolvers<void>();
    const releaseCancellation = Promise.withResolvers<void>();
    const cas = store.compareAndSetSession.bind(store);
    vi.spyOn(store, "compareAndSetSession").mockImplementation(
      async (id, version, update, events) => {
        if (update.status === "cancelled") {
          cancelling.resolve();
          await releaseCancellation.promise;
        }
        const session = await cas(id, version, update, events);
        if (update.status === "waiting_input") {
          persisted.resolve();
          await release.promise;
        }
        return session;
      },
    );
    const { runtime } = approvalsHarness(
      [
        {
          kind: "tool_calls",
          calls: [{ id: "call-1", name: tool.name, input: { amount: 10 } }],
        },
      ],
      { tool, approvals, store },
    );
    const session = await runtime.createSession({
      agentId: createId("AgentId", "agent-1"),
    });
    const running = runtime.runTurn({ sessionId: session.id, input: "go" });
    await persisted.promise;
    const first = runtime.cancelSession(session.id, "stop");
    const second = runtime.cancelSession(session.id, "stop");
    release.resolve();

    const parked = await running;
    const requestId = parked.pendingApproval?.requestId as string;
    await cancelling.promise;
    try {
      await expect(
        runtime.resumeTurn({ sessionId: session.id }),
      ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect(approvals.get(requestId)?.status).toBe("pending");
    } finally {
      releaseCancellation.resolve();
    }
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    const events = await readEvents(runtime, session.id);
    expect(
      events.filter((event) => event.type === "session.cancelled"),
    ).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn.status_changed",
        turnId: parked.turn.id,
        data: { from: "waiting_input", to: "cancelled", reason: "stop" },
      }),
    );
    expect(approvals.get(requestId)?.status).toBe("withdrawn");
    await expect(
      runtime.resumeTurn({ sessionId: session.id }),
    ).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      details: { reason: "no_parked_turn" },
    });
    expect(executions.count).toBe(0);
  });
});
