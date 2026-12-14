import assert from "node:assert/strict";
import process from "node:process";

import { createId } from "@remcod/protocol";

import { openTestStore } from "./psql-pool.mjs";

const store = await openTestStore("reconnect-fixture");
const id = createId("SessionId", "reconnect");
const now = "2026-08-30T00:00:00.000Z";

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
  await store.claimIdempotency("scope", "key", "fingerprint");
  await store.completeIdempotency("scope", "key", null);
} else if (process.argv[2] === "read") {
  assert.equal((await store.getSession(id))?.lastEventCursor, 1);
  const page = await store.readEvents({ sessionId: id, limit: 1 });
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].type, "session.created");
  assert.equal(page.nextCursor, null);
  const claim = await store.claimIdempotency("scope", "key", "fingerprint");
  assert.deepEqual(claim, {
    status: "completed",
    value: null,
  });
  console.log("RuntimeStore independent-process and database restart passed");
} else {
  throw new Error("Expected write or read");
}
