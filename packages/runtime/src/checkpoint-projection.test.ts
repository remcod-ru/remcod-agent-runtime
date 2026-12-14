import {
  createId,
  type NewEvent,
  type Session,
  type Step,
  type Turn,
} from "@remcod/protocol";
import { describe, expect, it } from "vitest";

import {
  RuntimeCheckpointSchema,
  restoreCheckpointInspection,
  type CheckpointDraft,
} from "./checkpoint.js";
import { createInMemoryRuntimeStore } from "./store.js";

const NOW = "2026-08-30T00:00:00.000Z";
const LATER = "2026-08-30T00:00:01.000Z";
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
const turn: Turn = {
  id: createId("TurnId", "turn"),
  sessionId: session.id,
  status: "running",
  input: { request: "test" },
  createdAt: NOW,
  updatedAt: NOW,
};
const step: Step = {
  id: createId("StepId", "model"),
  sessionId: session.id,
  turnId: turn.id,
  index: 0,
  kind: "model",
  status: "running",
  startedAt: NOW,
};
const revisions = {
  agentRevision: "agent-v1",
  configRevision: "config-v1",
  modelFingerprint: "a".repeat(64),
  toolsFingerprint: "b".repeat(64),
};
const zero = {
  steps: 0,
  modelCalls: 0,
  toolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};
const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };
const draft: CheckpointDraft = {
  formatVersion: 1,
  protocolVersion: "1",
  revisions,
  state: { kind: "inspection", turns: [turn], steps: [step] },
  budgetState: { ...zero, steps: 1 },
};
const query = { sessionId: session.id, revisions };

function envelope(id: string) {
  return {
    id: createId("EventId", id),
    correlationId: "correlation",
    occurredAt: NOW,
    turnId: turn.id,
  };
}

function completedEvents(): NewEvent[] {
  return [
    {
      ...envelope("turn-complete"),
      type: "turn.status_changed",
      data: { from: "running", to: "completed" },
    },
    {
      ...envelope("session-complete"),
      type: "session.status_changed",
      data: { from: "running", to: "completed" },
    },
    {
      ...envelope("output"),
      type: "session.completed",
      data: { output: null },
    },
  ];
}

async function fixture() {
  const store = createInMemoryRuntimeStore();
  await store.createSession(session, {
    id: createId("EventId", "created"),
    type: "session.created",
    correlationId: "correlation",
    occurredAt: NOW,
    data: { session },
  });
  const running = await store.compareAndSetSession(
    session.id,
    0,
    { status: "running", updatedAt: NOW },
    [
      {
        ...envelope("turn"),
        type: "turn.created",
        data: { turn },
      },
      {
        ...envelope("running"),
        type: "session.status_changed",
        data: { from: "idle", to: "running" },
      },
      {
        ...envelope("step"),
        stepId: step.id,
        type: "step.started",
        data: { step },
      },
    ],
  );
  let saved = RuntimeCheckpointSchema.parse({ ...draft, session: running });
  const reader = {
    getSession: store.getSession.bind(store),
    readEvents: store.readEvents.bind(store),
    async readLatestCheckpoint() {
      return structuredClone(saved);
    },
  };
  return {
    store,
    reader,
    setCheckpoint: (value: typeof saved) => {
      saved = value;
    },
  };
}

describe("restore checkpoint inspection", () => {
  it("reduces bounded tail and uses the authoritative session boundary", async () => {
    const { store, reader } = await fixture();
    await store.appendEvents(session.id, 4, [
      {
        ...envelope("requested"),
        stepId: step.id,
        type: "model.requested",
        data: { providerId: "p", model: "m", attempt: 1 },
      },
      {
        ...envelope("model"),
        stepId: step.id,
        type: "model.completed",
        data: { responseKind: "message", usage },
      },
      {
        ...envelope("step-completed"),
        stepId: step.id,
        type: "step.completed",
        data: { output: null, usage },
      },
    ]);
    const current = await store.compareAndSetSession(
      session.id,
      1,
      { status: "completed", updatedAt: LATER },
      completedEvents(),
    );
    const result = await restoreCheckpointInspection(reader, query, 1);
    expect(result?.session).toEqual(current);
    expect(result?.state.turns[0]).toMatchObject({
      status: "completed",
      output: null,
    });
    expect(result?.state.steps[0]).toMatchObject({
      status: "completed",
      completedAt: NOW,
    });
    expect(result?.observedTail).toEqual({ ...zero, modelCalls: 1, ...usage });
    expect(result?.checkpoint.budgetState).toEqual(draft.budgetState);
  });

  it("uses the terminal event when model output predates the checkpoint", async () => {
    const { store, reader, setCheckpoint } = await fixture();
    await store.appendEvents(session.id, 4, [
      {
        ...envelope("step-completed"),
        stepId: step.id,
        type: "step.completed",
        data: { output: null },
      },
    ]);
    const saved = RuntimeCheckpointSchema.parse({
      ...draft,
      session: await store.getSession(session.id),
      state: {
        ...draft.state,
        steps: [{ ...step, status: "completed", completedAt: NOW }],
      },
    });
    setCheckpoint(saved);
    await store.compareAndSetSession(
      session.id,
      1,
      { status: "completed", updatedAt: NOW },
      completedEvents(),
    );
    const result = await restoreCheckpointInspection(reader, query);
    expect(result?.state.turns[0]?.output).toBeNull();
    expect(result?.observedTail).toEqual(zero);
  });

  it("preserves waiting-input status without authorizing continuation", async () => {
    const { store, reader } = await fixture();
    await store.compareAndSetSession(
      session.id,
      1,
      { status: "waiting_input", updatedAt: NOW },
      [
        {
          ...envelope("question"),
          type: "input.requested",
          data: { requestId: "request", prompt: "Confirm?" },
        },
        {
          ...envelope("turn-waiting"),
          type: "turn.status_changed",
          data: { from: "running", to: "waiting_input" },
        },
        {
          ...envelope("session-waiting"),
          type: "session.status_changed",
          data: { from: "running", to: "waiting_input" },
        },
      ],
    );
    const result = await restoreCheckpointInspection(reader, query);
    expect(result?.session.status).toBe("waiting_input");
    expect(result?.state.turns[0]?.status).toBe("waiting_input");
    expect(await store.getSession(session.id)).toEqual(result?.session);
  });

  it("captures one prefix even when another writer appends during paging", async () => {
    const { store, reader } = await fixture();
    const [first, second, third] = completedEvents();
    await store.compareAndSetSession(
      session.id,
      1,
      { status: "completed", updatedAt: NOW },
      [first, second, third],
    );
    const captured = await store.getSession(session.id);
    let reads = 0;
    const concurrent = {
      ...reader,
      async readEvents(input: Parameters<typeof reader.readEvents>[0]) {
        const result = await reader.readEvents(input);
        if (++reads === 1) {
          await store.appendEvents(session.id, 7, [
            {
              ...envelope("late"),
              type: "session.completed",
              data: { output: "late" },
            },
          ]);
        }
        return result;
      },
    };
    const result = await restoreCheckpointInspection(concurrent, query, 1);
    expect(result?.session).toEqual(captured);
    expect(result?.state.turns[0]?.output).toBeNull();
    expect(reads).toBe(3);
    expect((await store.getSession(session.id))?.lastEventCursor).toBe(8);
  });

  it("rejects orphan transitions and contradictory committed status", async () => {
    const { store, reader } = await fixture();
    await store.appendEvents(session.id, 4, [
      {
        ...envelope("orphan"),
        stepId: createId("StepId", "missing"),
        type: "step.completed",
        data: { output: null },
      },
    ]);
    const orphan = restoreCheckpointInspection(reader, query);
    await expect(orphan).rejects.toThrow("CHECKPOINT_INVALID_HISTORY");
    const other = await fixture();
    await other.store.compareAndSetSession(
      session.id,
      1,
      { status: "completed", updatedAt: NOW },
      [],
    );
    const mismatch = restoreCheckpointInspection(other.reader, query);
    await expect(mismatch).rejects.toThrow("CHECKPOINT_INVALID_HISTORY");
  });

  it("returns null for missing checkpoint and rejects corrupt snapshots", async () => {
    const { reader } = await fixture();
    const empty = { ...reader, readLatestCheckpoint: async () => null };
    expect(await restoreCheckpointInspection(empty, query)).toBeNull();
    const corrupt = {
      ...reader,
      readLatestCheckpoint: async () =>
        ({ formatVersion: 999 }) as never,
    };
    const result = restoreCheckpointInspection(corrupt, query);
    await expect(result).rejects.toThrow("CHECKPOINT_INVALID_BOUNDARY");
  });
});
