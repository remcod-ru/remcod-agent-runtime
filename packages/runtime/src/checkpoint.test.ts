import { createId, type NewEvent, type Session } from "@remcod/protocol";
import { describe, expect, it } from "vitest";

import {
  CheckpointDraftSchema,
  RuntimeCheckpointSchema,
  assertCheckpointCompatibility,
  readCheckpointTail,
  type CheckpointDraft,
} from "./checkpoint.js";
import { createInMemoryRuntimeStore } from "./store.js";

const NOW = "2026-08-30T00:00:00.000Z";
const session: Session = {
  id: createId("SessionId", "session"),
  agentId: createId("AgentId", "agent"),
  protocolVersion: "1",
  status: "idle",
  createdAt: NOW,
  updatedAt: NOW,
  version: 0,
  lastEventCursor: 0,
};
const draft: CheckpointDraft = {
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

function event(id: string): NewEvent<"session.status_changed"> {
  return {
    id: createId("EventId", id),
    type: "session.status_changed",
    correlationId: "correlation",
    occurredAt: NOW,
    data: { from: "idle", to: "running" },
  };
}

async function fixture() {
  const store = createInMemoryRuntimeStore();
  const created = await store.createSession(session, {
    id: createId("EventId", "created"),
    type: "session.created",
    correlationId: "correlation",
    occurredAt: NOW,
    data: { session },
  });
  const checkpoint = RuntimeCheckpointSchema.parse({
    ...draft,
    session: created,
  });
  const query = { sessionId: created.id, revisions: draft.revisions };
  return { store, checkpoint, query };
}

describe("inspection checkpoint v1", () => {
  it("rejects unknown versions, extra fields and invalid counters", () => {
    expect(CheckpointDraftSchema.safeParse(draft).success).toBe(true);
    expect(
      CheckpointDraftSchema.safeParse({ ...draft, formatVersion: 2 }).success,
    ).toBe(false);
    expect(
      CheckpointDraftSchema.safeParse({ ...draft, executable: true }).success,
    ).toBe(false);
    expect(
      CheckpointDraftSchema.safeParse({
        ...draft,
        budgetState: { ...draft.budgetState, toolCalls: -1 },
      }).success,
    ).toBe(false);
  });

  it("rejects foreign session turns and uncommitted boundaries", () => {
    const committed = { ...session, lastEventCursor: 1 };
    const turn = {
      id: createId("TurnId", "turn"),
      sessionId: createId("SessionId", "foreign"),
      status: "running",
      input: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    expect(
      RuntimeCheckpointSchema.safeParse({ ...draft, session }).success,
    ).toBe(false);
    expect(
      RuntimeCheckpointSchema.safeParse({
        ...draft,
        session: committed,
        state: { ...draft.state, turns: [turn] },
      }).success,
    ).toBe(false);
  });

  it("binds compatibility to all four trusted revisions", async () => {
    const { checkpoint, query } = await fixture();
    const check = () => assertCheckpointCompatibility(checkpoint, query);
    expect(check).not.toThrow();
    const names = Object.keys(draft.revisions) as Array<
      keyof typeof draft.revisions
    >;
    for (const name of names) {
      const revisions = { ...draft.revisions, [name]: "c".repeat(64) };
      expect(() =>
        assertCheckpointCompatibility(checkpoint, { ...query, revisions }),
      ).toThrow("CHECKPOINT_INCOMPATIBLE");
    }
  });

  it("reads a fixed committed tail without executing work", async () => {
    const { store, checkpoint, query } = await fixture();
    await store.appendEvents(session.id, 1, [event("two"), event("three")]);
    const pages = [];
    for await (const item of readCheckpointTail(store, checkpoint, query, 1)) {
      pages.push(item.cursor);
      if (item.cursor === 2) {
        await store.appendEvents(session.id, 3, [event("late")]);
      }
    }
    expect(pages).toEqual([2, 3]);
    expect((await store.getSession(session.id))?.lastEventCursor).toBe(4);
  });

  it("rejects a checkpoint ahead of storage or a missing tail", async () => {
    const { store, checkpoint, query } = await fixture();
    const ahead = {
      ...checkpoint,
      session: { ...checkpoint.session, lastEventCursor: 2 },
    };
    const readAhead = readCheckpointTail(store, ahead, query);
    await expect(readAhead.next()).rejects.toThrow(
      "CHECKPOINT_INVALID_BOUNDARY",
    );
    await store.appendEvents(session.id, 1, [event("two")]);
    const broken = {
      getSession: store.getSession.bind(store),
      async readEvents() {
        return { events: [], nextCursor: null };
      },
    };
    const readBroken = readCheckpointTail(broken, checkpoint, query);
    await expect(readBroken.next()).rejects.toThrow(
      "CHECKPOINT_INVALID_HISTORY",
    );
  });
});
