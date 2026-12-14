import { createId, type NewEvent, type Session } from "@remcod/protocol";
import { CursorConflictError, VersionConflictError } from "@remcod/runtime";
import { describe, expect, it } from "vitest";

import {
  createPostgresRuntimeStore,
  type PostgresClient,
  type PostgresRow,
} from "./index.js";

const NOW = "2026-08-30T00:00:00.000Z";
const session: Session = {
  id: createId("SessionId", "s"),
  agentId: createId("AgentId", "a"),
  protocolVersion: "1",
  status: "idle",
  createdAt: NOW,
  updatedAt: NOW,
  version: 0,
  lastEventCursor: 0,
};
const created: NewEvent<"session.created"> = {
  id: createId("EventId", "e"),
  type: "session.created",
  correlationId: "c",
  occurredAt: NOW,
  data: { session },
};
const migrations = [
  { version: 1, name: "0001_runtime_records.sql", checksum: "a".repeat(64) },
  { version: 2, name: "0002_execution_metadata.sql", checksum: "b".repeat(64) },
  { version: 3, name: "0003_fenced_effects.sql", checksum: "c".repeat(64) },
];
const ledger = migrations.map(({ version, name, checksum }) => ({
  version: String(version),
  filename: name,
  checksum,
}));
const row = {
  session_id: "7300",
  agent_id: "6100",
  protocol_version: "1",
  status: "idle",
  version: "0",
  last_event_cursor: "1",
  created_at: NOW,
  updated_at: NOW,
};

type Reply = readonly PostgresRow[] | Error;

function scripted(...replies: Reply[]) {
  const calls: { statement: string; parameters: readonly unknown[] }[] = [];
  const releases: boolean[] = [];
  const pending = [...replies];
  const client: PostgresClient = {
    async query(statement, parameters) {
      calls.push({ statement, parameters });
      const reply = pending.shift();
      if (reply === undefined) throw new Error("Unexpected query");
      if (reply instanceof Error) throw reply;
      return { rows: reply };
    },
    release(discard) {
      releases.push(discard);
    },
  };
  return {
    calls,
    releases,
    pending,
    options: {
      pool: { connect: async () => client },
      tenantId: "t",
      runtimeId: "r",
      migrations,
    },
  };
}

function eventRow(cursor: number) {
  return {
    cursor: String(cursor),
    event_id: "6500",
    record: JSON.stringify({
      ...created,
      protocolVersion: "1",
      sessionId: session.id,
      cursor,
    }),
  };
}

describe("PostgreSQL store driver boundary (scripted, not a database)", () => {
  it("fails closed on an incompatible schema before returning a store", async () => {
    const fake = scripted(ledger.slice(0, 1));
    const creation = createPostgresRuntimeStore(fake.options);
    await expect(creation).rejects.toMatchObject({
      code: "POSTGRES_SCHEMA_INCOMPATIBLE",
      retryable: false,
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.releases).toEqual([true]);
  });

  it("commits the scoped session and first event in one transaction", async () => {
    const fake = scripted(ledger, [], [{}], [], []);
    const store = await createPostgresRuntimeStore(fake.options);
    expect(await store.createSession(session, created)).toMatchObject({
      version: 0,
      lastEventCursor: 1,
    });
    expect(fake.calls.map(({ statement }) => statement)).toEqual([
      expect.stringContaining("schema_migrations"),
      "BEGIN ISOLATION LEVEL READ COMMITTED",
      expect.stringContaining("INSERT INTO remcod_runtime.sessions"),
      expect.stringContaining("INSERT INTO remcod_runtime.events"),
      "COMMIT",
    ]);
    const identity = fake.calls[2].parameters.slice(0, 4);
    expect(identity).toEqual(["7400", "7200", "7300", "6100"]);
    expect(fake.releases).toEqual([false, false]);
    expect(fake.pending).toHaveLength(0);
  });

  it("locks CAS and rolls back a stale version without writes", async () => {
    const fake = scripted(ledger, [], [{ ...row, version: "1" }], [], []);
    const store = await createPostgresRuntimeStore(fake.options);
    const write = store.compareAndSetSession(
      session.id,
      0,
      { updatedAt: NOW },
      [],
    );
    await expect(write).rejects.toBeInstanceOf(VersionConflictError);
    expect(fake.calls[2].statement).toContain("FOR UPDATE");
    expect(fake.calls[3].statement).toContain("remcod_runtime.leases");
    expect(fake.calls[4].statement).toBe("ROLLBACK");
    expect(fake.calls).toHaveLength(5);
  });

  it("locks append and rolls back a stale cursor without writes", async () => {
    const fake = scripted(ledger, [], [row], [], []);
    const store = await createPostgresRuntimeStore(fake.options);
    const write = store.appendEvents(session.id, 0, []);
    await expect(write).rejects.toBeInstanceOf(CursorConflictError);
    expect(fake.calls[2].statement).toContain("FOR UPDATE");
    expect(fake.calls[3].statement).toContain("remcod_runtime.leases");
    expect(fake.calls[4].statement).toBe("ROLLBACK");
  });

  it("rolls back a batch after a database write failure", async () => {
    const fake = scripted(
      ledger,
      [],
      [row],
      [],
      [],
      new Error("sensitive driver detail"),
      [],
    );
    const store = await createPostgresRuntimeStore(fake.options);
    const write = store.appendEvents(session.id, 1, [created, created]);
    await expect(write).rejects.toMatchObject({
      message: "POSTGRES_STORAGE_FAILED",
      retryable: false,
    });
    expect(fake.calls.at(-1)?.statement).toBe("ROLLBACK");
    const committed = fake.calls.some(
      ({ statement }) => statement === "COMMIT",
    );
    expect(committed).toBe(false);
    expect(fake.releases).toEqual([false, false]);
  });

  it("discards the connection after an ambiguous commit without retry", async () => {
    const fake = scripted(ledger, [], [{}], [], new Error("lost response"));
    const store = await createPostgresRuntimeStore(fake.options);
    const write = store.createSession(session, created);
    await expect(write).rejects.toMatchObject({
      code: "POSTGRES_COMMIT_UNKNOWN",
      retryable: false,
    });
    expect(fake.calls.at(-1)?.statement).toBe("COMMIT");
    expect(fake.calls).toHaveLength(5);
    expect(fake.releases).toEqual([false, true]);
  });

  it("uses exclusive cursor and one-row lookahead with scoped parameters", async () => {
    const fake = scripted(ledger, [eventRow(2), eventRow(3), eventRow(4)]);
    const store = await createPostgresRuntimeStore(fake.options);
    const page = await store.readEvents({
      sessionId: session.id,
      afterCursor: 1,
      limit: 2,
    });
    expect(page.events.map(({ cursor }) => cursor)).toEqual([2, 3]);
    expect(page.nextCursor).toBe(3);
    expect(fake.calls[1].statement).toContain(
      "ORDER BY events.cursor LIMIT $5",
    );
    expect(fake.calls[1].parameters).toEqual(["7400", "7200", "7300", 1, 3]);
  });

  it("fails closed on corrupt event envelopes and cursor gaps", async () => {
    const fake = scripted(ledger, [eventRow(2)]);
    const store = await createPostgresRuntimeStore(fake.options);
    const read = store.readEvents({ sessionId: session.id, limit: 1 });
    await expect(read).rejects.toMatchObject({
      code: "POSTGRES_INVALID_RECORD",
    });
  });

  it("preserves JSON null and exact UTF-16 scope and key", async () => {
    const fake = scripted(
      ledger,
      [],
      [],
      [{ fingerprint: "6600", status: "completed", value: "null" }],
      [],
    );
    const store = await createPostgresRuntimeStore(fake.options);
    const claim = await store.claimIdempotency("a\0", "\ud800", "f");
    expect(claim).toEqual({
      status: "completed",
      value: null,
    });
    const parameters = fake.calls[2].parameters;
    expect(parameters).toEqual(["7400", "7200", "61000000", "00d8", "6600"]);
  });

  it("rejects oversized identifiers without a database query", async () => {
    const fake = scripted(ledger);
    const store = await createPostgresRuntimeStore(fake.options);
    const claim = store.claimIdempotency("x".repeat(257), "k", "f");
    await expect(claim).rejects.toThrow(TypeError);
    expect(fake.calls).toHaveLength(1);
  });

  it("accepts long exact fingerprints without relaxing indexed keys", async () => {
    const fingerprint = "x".repeat(4096);
    const encoded = "7800".repeat(4096);
    const fake = scripted(
      ledger,
      [],
      [],
      [{ fingerprint: encoded, status: "completed", value: "null" }],
      [],
    );
    const store = await createPostgresRuntimeStore(fake.options);
    const claim = await store.claimIdempotency("scope", "key", fingerprint);
    expect(claim).toEqual({ status: "completed", value: null });
    expect(fake.calls[2].parameters.at(-1)).toBe(encoded);
  });

  it("writes a JSON null result, not SQL NULL", async () => {
    const fake = scripted(ledger, [], [{}], []);
    const store = await createPostgresRuntimeStore(fake.options);
    await store.completeIdempotency("s", "k", null);
    expect(fake.calls[2].parameters.at(-1)).toBe("null");
    expect(fake.calls[2].statement).toContain("AND status = 'in_flight'");
  });
});
