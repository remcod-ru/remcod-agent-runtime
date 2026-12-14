import { createId, type NewEvent, type Session } from "@remcod/protocol";
import {
  CursorConflictError,
  readCheckpointTail,
  restoreCheckpointInspection,
  type RuntimeStore,
  type CheckpointDraft,
  IdempotencyStateError,
  SessionAlreadyExistsError,
  VersionConflictError,
} from "@remcod/runtime";
import {
  ProviderRegistry,
  ScriptedModel,
  createRuntime,
  defineAgent,
  defineTool,
  z,
} from "@remcod/sdk";
import process from "node:process";
import { describe, expect, it } from "vitest";

import { registerRuntimeStoreConformance } from "../../runtime/tests/store-conformance.js";
import {
  createTestPool,
  openTestStore,
  testScope,
  testSql,
} from "./psql-pool.mjs";

const NOW = "2026-08-30T00:00:00.000Z";

function fixture(): { session: Session; created: NewEvent<"session.created"> } {
  const session: Session = {
    id: createId("SessionId", "same-session"),
    agentId: createId("AgentId", "agent"),
    protocolVersion: "1",
    status: "idle",
    createdAt: NOW,
    updatedAt: NOW,
    version: 0,
    lastEventCursor: 0,
  };
  return {
    session,
    created: {
      id: createId("EventId", "created"),
      type: "session.created",
      correlationId: "correlation",
      occurredAt: NOW,
      data: { session },
    },
  };
}

function event(id: string): NewEvent<"session.status_changed"> {
  return {
    id: createId("EventId", id),
    type: "session.status_changed",
    correlationId: "correlation",
    occurredAt: NOW,
    data: { from: "idle", to: "running" },
  };
}

function hex(value: string): string {
  return Buffer.from(value, "utf16le").toString("hex");
}

const inspectionDraft: CheckpointDraft = {
  formatVersion: 1,
  protocolVersion: "1",
  revisions: {
    agentRevision: "agent-v1",
    configRevision: "config-v1",
    modelFingerprint: "a".repeat(64),
    toolsFingerprint: "b".repeat(64),
  },
  state: { kind: "inspection", turns: [], steps: [] },
  budgetState: {
    steps: 0,
    modelCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  },
};

describe.skipIf(!process.env.REMCOD_TEST_POSTGRES_COMPOSE)(
  "real isolated PostgreSQL RuntimeStore",
  () => {
    // Shared fixtures exercise both implementations; the exact public error
    // constructors here come from the same package export as the adapter.
    registerRuntimeStoreConformance(
      "RuntimeStore conformance on PostgreSQL",
      () => openTestStore(),
      {
        CursorConflictError,
        IdempotencyStateError,
        SessionAlreadyExistsError,
        VersionConflictError,
      },
    );

    it("atomically publishes checkpoint and CAS events", async () => {
      const tenant = testScope();
      const store = await openTestStore(tenant);
      const { session, created } = fixture();
      await store.createSession(session, created);
      const query = {
        sessionId: session.id,
        revisions: inspectionDraft.revisions,
      };
      expect(await store.readLatestCheckpoint(query)).toBeNull();
      const checkpoint = await store.compareAndSetSessionWithCheckpoint({
        sessionId: session.id,
        expectedVersion: 0,
        expectedCursor: 1,
        update: { status: "running", updatedAt: NOW },
        events: [event("checkpoint")],
        checkpoint: inspectionDraft,
      });
      expect(checkpoint.session).toMatchObject({
        status: "running",
        version: 1,
        lastEventCursor: 2,
      });
      const reopened = await openTestStore(tenant);
      expect(await reopened.readLatestCheckpoint(query)).toEqual(checkpoint);
      const foreign = await openTestStore(testScope());
      expect(await foreign.readLatestCheckpoint(query)).toBeNull();
      const events = [event("tail-a"), event("tail-b")];
      await store.appendEvents(session.id, 2, events);
      const tail = [];
      const stream = readCheckpointTail(reopened, checkpoint, query, 1);
      for await (const item of stream) {
        tail.push(item.cursor);
      }
      expect(tail).toEqual([3, 4]);
    });

    it("rejects a stale cursor with matching CAS version", async () => {
      const store = await openTestStore();
      const { session, created } = fixture();
      await store.createSession(session, created);
      await store.appendEvents(session.id, 1, [event("concurrent-append")]);
      const before = await store.getSession(session.id);
      const write = store.compareAndSetSessionWithCheckpoint({
        sessionId: session.id,
        expectedVersion: 0,
        expectedCursor: 1,
        update: { status: "running", updatedAt: NOW },
        events: [event("stale-checkpoint")],
        checkpoint: inspectionDraft,
      });
      await expect(write).rejects.toBeInstanceOf(CursorConflictError);
      expect(await store.getSession(session.id)).toEqual(before);
      const query = {
        sessionId: session.id,
        revisions: inspectionDraft.revisions,
      };
      expect(await store.readLatestCheckpoint(query)).toBeNull();
    });

    it("rolls back CAS and events on checkpoint insertion error", async () => {
      const store = await openTestStore();
      const { session, created } = fixture();
      const before = await store.createSession(session, created);
      await testSql(
        "ALTER TABLE remcod_runtime.checkpoints ADD CONSTRAINT integration_reject_checkpoint " +
          "CHECK (agent_revision <> decode('720065006a00650063007400', 'hex'))",
      );
      try {
        const write = store.compareAndSetSessionWithCheckpoint({
          sessionId: session.id,
          expectedVersion: 0,
          expectedCursor: 1,
          update: { status: "running", updatedAt: NOW },
          events: [event("rolled-back")],
          checkpoint: {
            ...inspectionDraft,
            revisions: {
              ...inspectionDraft.revisions,
              agentRevision: "reject",
            },
          },
        });
        await expect(write).rejects.toMatchObject({
          code: "POSTGRES_STORAGE_FAILED",
        });
        expect(await store.getSession(session.id)).toEqual(before);
        const history = await store.readEvents({ sessionId: session.id });
        expect(history.events.map((item) => item.cursor)).toEqual([1]);
        const query = {
          sessionId: session.id,
          revisions: inspectionDraft.revisions,
        };
        expect(await store.readLatestCheckpoint(query)).toBeNull();
      } finally {
        await testSql(
          "ALTER TABLE remcod_runtime.checkpoints DROP CONSTRAINT integration_reject_checkpoint",
        );
      }
    });

    it("rejects incompatible and malformed checkpoints", async () => {
      const tenant = testScope();
      const store = await openTestStore(tenant);
      const { session, created } = fixture();
      await store.createSession(session, created);
      await store.compareAndSetSessionWithCheckpoint({
        sessionId: session.id,
        expectedVersion: 0,
        expectedCursor: 1,
        update: { status: "running", updatedAt: NOW },
        events: [event("checkpoint")],
        checkpoint: inspectionDraft,
      });
      const query = {
        sessionId: session.id,
        revisions: inspectionDraft.revisions,
      };
      const incompatible = store.readLatestCheckpoint({
        ...query,
        revisions: { ...query.revisions, configRevision: "changed" },
      });
      await expect(incompatible).rejects.toMatchObject({
        code: "CHECKPOINT_INCOMPATIBLE",
      });
      await testSql(
        "UPDATE remcod_runtime.checkpoints SET budget_state = '{}'::json " +
          "WHERE tenant_id = decode($1, 'hex') " +
          "AND runtime_id = decode($2, 'hex') " +
          "AND session_id = decode($3, 'hex')",
        [hex(tenant), hex("runtime"), hex(session.id)],
      );
      const corrupted = store.readLatestCheckpoint(query);
      await expect(corrupted).rejects.toMatchObject({
        code: "POSTGRES_INVALID_RECORD",
      });
    });

    it("isolates tenants and runtimes with identical keys", async () => {
      const tenant = testScope();
      const first = await openTestStore(tenant, "a");
      const second = await openTestStore(tenant, "b");
      const third = await openTestStore(testScope(), "a");
      const { session, created } = fixture();
      await first.createSession(session, created);
      expect(await second.getSession(session.id)).toBeNull();
      expect(await third.getSession(session.id)).toBeNull();
      await second.createSession(session, created);
      await third.createSession(session, created);
      await first.appendEvents(session.id, 1, [event("only-first")]);
      expect((await second.getSession(session.id))?.lastEventCursor).toBe(1);
      expect((await third.getSession(session.id))?.lastEventCursor).toBe(1);
      expect(await first.claimIdempotency("tool", "key", "first")).toEqual({
        status: "claimed",
      });
      expect(await second.claimIdempotency("tool", "key", "second")).toEqual({
        status: "claimed",
      });
      expect(await third.claimIdempotency("tool", "key", "third")).toEqual({
        status: "claimed",
      });
    });

    it("round-trips long fingerprints and escaped JSON", async () => {
      const store = await openTestStore();
      const fingerprint = "data:" + "x".repeat(4096) + "\0\ud800";
      const result = { text: "quote ' backslash \\ line\n\0\ud800" };
      const claimed = await store.claimIdempotency("scope", "key", fingerprint);
      expect(claimed).toEqual({ status: "claimed" });
      await store.completeIdempotency("scope", "key", result);
      const cached = await store.claimIdempotency("scope", "key", fingerprint);
      expect(cached).toEqual({ status: "completed", value: result });
      const conflict = await store.claimIdempotency(
        "scope",
        "key",
        fingerprint + "x",
      );
      expect(conflict).toEqual({ status: "conflict" });
    });

    it("reads a long history through bounded exclusive pages", async () => {
      const store = await openTestStore();
      const { session, created } = fixture();
      await store.createSession(session, created);
      const events = Array.from({ length: 256 }, (_, index) =>
        event("event-" + index),
      );
      await store.appendEvents(session.id, 1, events);
      const seen: number[] = [];
      let afterCursor = 0;
      for (;;) {
        const page = await store.readEvents({
          sessionId: session.id,
          afterCursor,
          limit: 17,
        });
        expect(page.events.length).toBeLessThanOrEqual(17);
        seen.push(...page.events.map(({ cursor }) => cursor));
        if (page.nextCursor === null) break;
        expect(page.nextCursor).toBeGreaterThan(afterCursor);
        afterCursor = page.nextCursor;
      }
      const expected = Array.from({ length: 257 }, (_, index) => index + 1);
      expect(seen).toEqual(expected);
      expect((await store.getSession(session.id))?.lastEventCursor).toBe(257);
    });

    it("rolls back earlier writes on a database constraint error", async () => {
      const store = await openTestStore();
      const { session, created } = fixture();
      const before = await store.createSession(session, created);
      const history = await store.readEvents({ sessionId: session.id });
      await testSql(
        "ALTER TABLE remcod_runtime.events ADD CONSTRAINT integration_reject_event " +
          "CHECK (event_id <> decode('720065006a006500630074002d0064006200', 'hex'))",
      );
      try {
        const write = store.appendEvents(session.id, 1, [
          event("valid-first"),
          event("reject-db"),
        ]);
        await expect(write).rejects.toMatchObject({
          code: "POSTGRES_STORAGE_FAILED",
        });
        expect(await store.getSession(session.id)).toEqual(before);
        const after = await store.readEvents({ sessionId: session.id });
        expect(after).toEqual(history);
        const recovered = await store.appendEvents(session.id, 1, [
          event("after-rollback"),
        ]);
        expect(recovered[0]?.cursor).toBe(2);
      } finally {
        await testSql(
          "ALTER TABLE remcod_runtime.events DROP CONSTRAINT integration_reject_event",
        );
      }
    });

    it("rejects malformed persisted event records", async () => {
      const tenant = testScope();
      const store = await openTestStore(tenant);
      const { session, created } = fixture();
      await store.createSession(session, created);
      await testSql(
        "UPDATE remcod_runtime.events SET record = '{}'::json " +
          "WHERE tenant_id = decode($1, 'hex') " +
          "AND runtime_id = decode($2, 'hex') " +
          "AND session_id = decode($3, 'hex') AND cursor = 1",
        [hex(tenant), hex("runtime"), hex(session.id)],
      );
      const read = store.readEvents({ sessionId: session.id });
      await expect(read).rejects.toMatchObject({
        code: "POSTGRES_INVALID_RECORD",
      });
    });

    it("runs a public agent with a large tool input", async () => {
      const store = await openTestStore();
      const value = "payload-".repeat(1024);
      const tool = defineTool({
        name: "length",
        description: "Return input length",
        inputSchema: z.object({ value: z.string() }).strict(),
        outputSchema: z.number(),
        risk: "read",
        timeoutMs: 1000,
        async execute(input) {
          return input.value.length;
        },
      });
      const model = new ScriptedModel("scripted", [
        {
          kind: "response",
          response: {
            kind: "tool_calls",
            calls: [
              {
                id: createId("ToolCallId", "large-input"),
                name: "length",
                input: { value },
              },
            ],
            usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
          },
        },
        {
          kind: "response",
          response: {
            kind: "message",
            content: { answer: value.length },
            usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8 },
          },
        },
      ]);
      const providers = new ProviderRegistry();
      providers.register(model);
      const agent = defineAgent({
        id: "agent",
        name: "Test agent",
        instructions: "Return the input length.",
        model: { providerId: model.id, model: "scripted-v1" },
        tools: [tool],
      });
      // Test composition captures the first transition to running atomically.
      // Production runtime checkpoint publication remains a separate gate.
      const withCheckpoint: RuntimeStore = {
        createSession: store.createSession.bind(store),
        getSession: store.getSession.bind(store),
        appendEvents: store.appendEvents.bind(store),
        readEvents: store.readEvents.bind(store),
        claimIdempotency: store.claimIdempotency.bind(store),
        completeIdempotency: store.completeIdempotency.bind(store),
        async compareAndSetSession(id, expectedVersion, update, events) {
          if (update.status !== "running") {
            return store.compareAndSetSession(
              id,
              expectedVersion,
              update,
              events,
            );
          }
          const current = await store.getSession(id);
          const created = events.find((item) => item.type === "turn.created");
          if (!current || !created) throw new Error("Missing turn boundary");
          const checkpoint = await store.compareAndSetSessionWithCheckpoint({
            sessionId: id,
            expectedVersion,
            expectedCursor: current.lastEventCursor,
            update,
            events,
            checkpoint: {
              ...inspectionDraft,
              state: {
                kind: "inspection",
                turns: [created.data.turn],
                steps: [],
              },
            },
          });
          return checkpoint.session;
        },
      };
      const runtime = createRuntime({
        agents: [agent],
        providers,
        store: withCheckpoint,
      });
      const session = await runtime.createSession({
        agentId: createId("AgentId", agent.id),
      });
      const result = await runtime.runTurn({
        sessionId: session.id,
        input: { request: "Measure input" },
      });
      expect(result.output).toEqual({ answer: value.length });
      expect(result.session.status).toBe("completed");
      expect(model.requests[1]?.messages).toContainEqual({
        role: "tool",
        toolCallId: "large-input",
        content: value.length,
      });
      const history = await store.readEvents({ sessionId: session.id });
      const completed = history.events.some(
        (item) => item.type === "tool.completed",
      );
      expect(completed).toBe(true);
      model.assertExhausted();

      const query = {
        sessionId: session.id,
        revisions: inspectionDraft.revisions,
      };
      const restored = await restoreCheckpointInspection(store, query, 2);
      expect(restored?.session).toEqual(result.session);
      expect(restored?.state.turns).toHaveLength(1);
      expect(restored?.state.turns[0]).toMatchObject({
        id: result.turn.id,
        status: "completed",
        output: result.output,
      });
      const steps = restored?.state.steps.map(({ kind, status }) => ({
        kind,
        status,
      }));
      expect(steps).toEqual([
        { kind: "model", status: "completed" },
        { kind: "tool", status: "completed" },
        { kind: "model", status: "completed" },
      ]);
      expect(restored?.observedTail).toEqual({
        steps: 3,
        modelCalls: 2,
        toolCalls: 1,
        ...result.usage,
      });
      expect(model.requests).toHaveLength(2);
    });

    it("serializes writes across independent pools", async () => {
      const tenant = testScope();
      const first = await openTestStore(tenant, "runtime", createTestPool());
      const second = await openTestStore(tenant, "runtime", createTestPool());
      const { session, created } = fixture();
      await first.createSession(session, created);
      const update = { status: "running" as const, updatedAt: NOW };
      const writes = await Promise.allSettled([
        first.compareAndSetSession(session.id, 0, update, [event("first")]),
        second.compareAndSetSession(session.id, 0, update, [event("second")]),
      ]);
      const successes = writes.filter((write) => write.status === "fulfilled");
      const failure = writes.find((write) => write.status === "rejected");
      expect(successes).toHaveLength(1);
      expect(failure).toMatchObject({
        reason: expect.any(VersionConflictError),
      });
      expect((await second.getSession(session.id))?.lastEventCursor).toBe(2);
    });
  },
);
