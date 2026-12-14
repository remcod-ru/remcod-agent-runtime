import assert from "node:assert/strict";
import process from "node:process";

import { createId } from "@remcod/protocol";
import {
  readCheckpointTail,
  restoreCheckpointInspection,
} from "@remcod/runtime";

import { openTestStore } from "./psql-pool.mjs";

const store = await openTestStore("reconnect-fixture");
const id = createId("SessionId", "reconnect");
const now = "2026-08-30T00:00:00.000Z";
const managedId = createId("SessionId", "managed-reconnect");
const pendingEffect = {
  key: "pending",
  capability: "write",
  input: { draft: true },
};
const doneEffect = { key: "completed", capability: "read", input: null };
const revisions = {
  agentRevision: "agent-v1",
  configRevision: "config-v1",
  modelFingerprint: "a".repeat(64),
  toolsFingerprint: "b".repeat(64),
};
const query = { sessionId: id, revisions };
const checkpointDraft = {
  formatVersion: 1,
  protocolVersion: "1",
  revisions,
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

if (process.argv[2] === "write") {
  const session = {
    id,
    agentId: createId("AgentId", "agent"),
    protocolVersion: "1",
    status: "idle",
    createdAt: now,
    updatedAt: now,
    version: 0,
    lastEventCursor: 0,
  };
  await store.createSession(session, {
    id: createId("EventId", "created"),
    type: "session.created",
    correlationId: "reconnect",
    occurredAt: now,
    data: { session },
  });
  const checkpoint = await store.compareAndSetSessionWithCheckpoint({
    sessionId: id,
    expectedVersion: 0,
    expectedCursor: 1,
    update: { status: "running", updatedAt: now },
    events: [
      {
        id: createId("EventId", "running"),
        type: "session.status_changed",
        correlationId: "reconnect",
        occurredAt: now,
        data: { from: "idle", to: "running" },
      },
    ],
    checkpoint: checkpointDraft,
  });
  assert.equal(checkpoint.session.lastEventCursor, 2);
  await store.compareAndSetSession(
    id,
    1,
    { status: "completed", updatedAt: now },
    [
      {
        id: createId("EventId", "completed"),
        type: "session.status_changed",
        correlationId: "reconnect",
        occurredAt: now,
        data: { from: "running", to: "completed" },
      },
    ],
  );
  await store.claimIdempotency("scope", "key", "fingerprint");
  await store.completeIdempotency("scope", "key", null);
  const managed = { ...session, id: managedId };
  await store.createSession(managed, {
    id: createId("EventId", "managed-created"),
    type: "session.created",
    correlationId: "reconnect",
    occurredAt: now,
    data: { session: managed },
  });
  const lease = await store.acquireLease({
    sessionId: managedId,
    ownerId: "old-worker",
    ttlMs: 60000,
  });
  assert.ok(lease);
  await store.compareAndSetLeasedSession(
    lease,
    0,
    { status: "running", updatedAt: now },
    [
      {
        id: createId("EventId", "managed-running"),
        type: "session.status_changed",
        correlationId: "reconnect",
        occurredAt: now,
        data: { from: "idle", to: "running" },
      },
    ],
  );
  assert.deepEqual(await store.claimFencedEffect(lease, pendingEffect), {
    status: "claimed",
  });
  assert.deepEqual(await store.claimFencedEffect(lease, doneEffect), {
    status: "claimed",
  });
  await store.completeFencedEffect(lease, doneEffect, null);
  await store.releaseLease(lease);
} else if (process.argv[2] === "read") {
  const current = await store.getSession(id);
  assert.equal(current?.lastEventCursor, 3);
  assert.equal(current?.status, "completed");
  const page = await store.readEvents({ sessionId: id, limit: 1 });
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].type, "session.created");
  assert.equal(page.nextCursor, 1);
  const checkpoint = await store.readLatestCheckpoint(query);
  assert.ok(checkpoint);
  assert.equal(checkpoint.session.version, 1);
  assert.equal(checkpoint.session.lastEventCursor, 2);
  assert.equal(checkpoint.session.status, "running");
  const { session: saved, ...draft } = checkpoint;
  assert.deepEqual(draft, checkpointDraft);
  assert.equal(saved.id, id);
  const tail = [];
  for await (const event of readCheckpointTail(store, checkpoint, query, 1)) {
    tail.push([event.cursor, event.type]);
  }
  assert.deepEqual(tail, [[3, "session.status_changed"]]);
  const restored = await restoreCheckpointInspection(store, query, 1);
  assert.equal(restored?.session.status, "completed");
  assert.equal(restored?.session.version, 2);
  assert.equal(restored?.session.lastEventCursor, 3);
  assert.deepEqual(restored?.state, checkpointDraft.state);
  assert.deepEqual(restored?.observedTail, checkpointDraft.budgetState);
  const claim = await store.claimIdempotency("scope", "key", "fingerprint");
  assert.deepEqual(claim, {
    status: "completed",
    value: null,
  });
  const lease = await store.acquireLease({
    sessionId: managedId,
    ownerId: "new-worker",
    ttlMs: 60000,
  });
  assert.ok(lease);
  assert.equal(lease.fencingToken, 2);
  assert.deepEqual(await store.claimFencedEffect(lease, pendingEffect), {
    status: "needs_resolution",
    claimFencingToken: 1,
  });
  assert.deepEqual(await store.claimFencedEffect(lease, doneEffect), {
    status: "completed",
    value: null,
  });
  await assert.rejects(store.completeFencedEffect(lease, pendingEffect, null), {
    code: "FENCED_EFFECT_NOT_CLAIMED",
  });
  await store.releaseLease(lease);
  console.log("RuntimeStore, checkpoint and fenced effects restart passed");
} else {
  throw new Error("Expected write or read");
}
