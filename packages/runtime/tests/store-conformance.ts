import {
  createId,
  type AgentId,
  type NewEvent,
  type Session,
  type SessionId,
} from "@remcod/protocol";
import { describe, expect, it } from "vitest";

import {
  CursorConflictError,
  IdempotencyStateError,
  SessionAlreadyExistsError,
  VersionConflictError,
  type RuntimeStore,
  type SessionUpdate,
} from "../src/index.js";

const NOW = "2026-08-30T00:00:00.000Z";

function session(id = "session-1"): Session {
  return {
    id: createId("SessionId", id),
    protocolVersion: "1",
    agentId: createId("AgentId", "agent-1") as AgentId,
    status: "idle",
    createdAt: NOW,
    updatedAt: NOW,
    version: 0,
    lastEventCursor: 0,
  };
}

function createdEvent(value: Session): NewEvent<"session.created"> {
  return {
    id: createId("EventId", "event-created"),
    type: "session.created",
    correlationId: "correlation-1",
    occurredAt: NOW,
    data: { session: value },
  };
}

function transitionEvent(id: string): NewEvent<"session.status_changed"> {
  return {
    id: createId("EventId", id),
    type: "session.status_changed",
    correlationId: "correlation-1",
    occurredAt: NOW,
    data: { from: "idle", to: "running" },
  };
}

function invalidEvent(): NewEvent {
  return {
    ...transitionEvent("invalid"),
    occurredAt: "not-a-timestamp",
  };
}

export async function assertAtomicAppend(
  store: Pick<
    RuntimeStore,
    "createSession" | "getSession" | "readEvents" | "appendEvents"
  >,
): Promise<void> {
  const initial = session();
  const before = await store.createSession(initial, createdEvent(initial));
  const history = await store.readEvents({ sessionId: initial.id });
  await expect(
    store.appendEvents(initial.id, 1, [
      transitionEvent("valid-before-invalid"),
      invalidEvent(),
    ]),
  ).rejects.toThrow();
  expect(await store.getSession(initial.id)).toEqual(before);
  expect(await store.readEvents({ sessionId: initial.id })).toEqual(history);
  const appended = await store.appendEvents(initial.id, 1, [
    transitionEvent("valid-after-invalid"),
  ]);
  expect(appended.map((event) => event.cursor)).toEqual([2]);
}

export function registerRuntimeStoreConformance(
  name: string,
  makeStore: () => RuntimeStore | Promise<RuntimeStore>,
  errors = {
    CursorConflictError,
    IdempotencyStateError,
    SessionAlreadyExistsError,
    VersionConflictError,
  },
): void {
  describe(name, () => {
    it("creates an empty session with the first contiguous event and defensive snapshots", async () => {
      const store = await makeStore();
      const initial = session();
      const created = await store.createSession(initial, createdEvent(initial));

      expect(created).toMatchObject({ version: 0, lastEventCursor: 1 });
      const page = await store.readEvents({ sessionId: initial.id });
      const events = page.events.map(({ cursor, type }) => ({ cursor, type }));
      expect(events).toEqual([{ cursor: 1, type: "session.created" }]);

      (created as { status: string }).status = "failed";
      expect((await store.getSession(initial.id))?.status).toBe("idle");
    });

    it("serializes concurrent CAS writes and never partially appends the loser", async () => {
      const store = await makeStore();
      const initial = session();
      await store.createSession(initial, createdEvent(initial));

      const writes = await Promise.allSettled([
        store.compareAndSetSession(
          initial.id,
          0,
          { status: "running", updatedAt: NOW },
          [transitionEvent("event-winner-a")],
        ),
        store.compareAndSetSession(
          initial.id,
          0,
          { status: "running", updatedAt: NOW },
          [transitionEvent("event-winner-b")],
        ),
      ]);

      const successful = writes.filter(({ status }) => status === "fulfilled");
      expect(successful).toHaveLength(1);
      const rejected = writes.find(({ status }) => status === "rejected");
      expect(rejected).toMatchObject({
        reason: expect.any(errors.VersionConflictError),
      });
      const page = await store.readEvents({ sessionId: initial.id });
      expect(page.events).toHaveLength(2);
    });

    it("uses exclusive cursors and rejects cursor conflicts", async () => {
      const store = await makeStore();
      const initial = session();
      await store.createSession(initial, createdEvent(initial));
      await store.appendEvents(initial.id, 1, [transitionEvent("event-2")]);

      await expect(
        store.appendEvents(initial.id, 1, [transitionEvent("event-never")]),
      ).rejects.toBeInstanceOf(errors.CursorConflictError);
      const page = await store.readEvents({
        sessionId: initial.id,
        afterCursor: 1,
        limit: 1,
      });
      expect(page.events.map((event) => event.cursor)).toEqual([2]);
      expect(page.nextCursor).toBeNull();
    });

    it("atomically claims idempotency and preserves completed null as a value", async () => {
      const store = await makeStore();
      const claims = await Promise.all([
        store.claimIdempotency("scope", "key", "fp-a"),
        store.claimIdempotency("scope", "key", "fp-a"),
      ]);

      expect(claims).toContainEqual({ status: "claimed" });
      expect(claims).toContainEqual({ status: "in_flight" });
      await store.completeIdempotency("scope", "key", null);
      const cached = await store.claimIdempotency("scope", "key", "fp-a");
      expect(cached).toEqual({ status: "completed", value: null });
      const conflict = await store.claimIdempotency("scope", "key", "fp-b");
      expect(conflict).toEqual({ status: "conflict" });
    });

    it("rejects a zero page limit so event iteration cannot stall", async () => {
      const store = await makeStore();
      const initial = session();
      await store.createSession(initial, createdEvent(initial));

      await expect(
        store.readEvents({ sessionId: initial.id, limit: 0 }),
      ).rejects.toThrow("limit must be a positive integer");
    });

    it("isolates scope/key tuples even when identifiers contain separators", async () => {
      const store = await makeStore();
      expect(await store.claimIdempotency("a\0b", "c", "first")).toEqual({
        status: "claimed",
      });
      expect(await store.claimIdempotency("a", "b\0c", "second")).toEqual({
        status: "claimed",
      });
      await store.completeIdempotency("a\0b", "c", { result: 1 });
      await store.completeIdempotency("a", "b\0c", { result: 2 });
      expect(await store.claimIdempotency("a\0b", "c", "first")).toEqual({
        status: "completed",
        value: { result: 1 },
      });
      expect(await store.claimIdempotency("a", "b\0c", "second")).toEqual({
        status: "completed",
        value: { result: 2 },
      });
    });

    it("rejects invalid results without releasing or completing the claim", async () => {
      const store = await makeStore();
      await expect(
        store.completeIdempotency("scope", "key", null),
      ).rejects.toBeInstanceOf(errors.IdempotencyStateError);
      await store.claimIdempotency("scope", "key", "fp");
      await expect(
        store.completeIdempotency("scope", "key", Number.NaN),
      ).rejects.toThrow();
      const pending = await store.claimIdempotency("scope", "key", "fp");
      expect(pending).toEqual({ status: "in_flight" });
      await store.completeIdempotency("scope", "key", { nested: [1] });
      await expect(
        store.completeIdempotency("scope", "key", null),
      ).rejects.toBeInstanceOf(errors.IdempotencyStateError);
      const claim = await store.claimIdempotency("scope", "key", "fp");
      expect(claim).toEqual({
        status: "completed",
        value: { nested: [1] },
      });
      if (claim.status !== "completed") throw new Error("Missing result");
      (claim.value as { nested: number[] }).nested.push(2);
      const again = await store.claimIdempotency("scope", "key", "fp");
      expect(again).toEqual({
        status: "completed",
        value: { nested: [1] },
      });
    });

    it("rejects duplicate creation and isolates unrelated sessions", async () => {
      const store = await makeStore();
      const first = session("first");
      const second = session("second");
      expect(await store.getSession(first.id)).toBeNull();
      expect(await store.readEvents({ sessionId: first.id })).toEqual({
        events: [],
        nextCursor: null,
      });
      await store.createSession(first, createdEvent(first));
      await store.createSession(second, {
        ...createdEvent(second),
        id: createId("EventId", "second-created"),
      });
      await expect(
        store.createSession(first, createdEvent(first)),
      ).rejects.toBeInstanceOf(errors.SessionAlreadyExistsError);
      await store.appendEvents(first.id, 1, [transitionEvent("first-event")]);
      expect(await store.getSession(first.id)).toMatchObject({
        version: 0,
        lastEventCursor: 2,
      });
      expect(await store.getSession(second.id)).toMatchObject({
        version: 0,
        lastEventCursor: 1,
      });
      const secondPage = await store.readEvents({ sessionId: second.id });
      expect(secondPage.events).toHaveLength(1);
    });

    it("rejects a malformed create event without leaving a session", async () => {
      const store = await makeStore();
      const initial = session();
      const creation = store.createSession(initial, invalidEvent());
      await expect(creation).rejects.toThrow();
      expect(await store.getSession(initial.id)).toBeNull();
      expect(await store.readEvents({ sessionId: initial.id })).toEqual({
        events: [],
        nextCursor: null,
      });
      await store.createSession(initial, createdEvent(initial));
      expect(await store.getSession(initial.id)).toMatchObject({
        version: 0,
        lastEventCursor: 1,
      });
    });

    it("rolls back an entire append when a later event is invalid", async () => {
      await assertAtomicAppend(await makeStore());
    });

    it("rolls back session CAS and all events when a later event is invalid", async () => {
      const store = await makeStore();
      const initial = session();
      const before = await store.createSession(initial, createdEvent(initial));
      const history = await store.readEvents({ sessionId: initial.id });
      await expect(
        store.compareAndSetSession(
          initial.id,
          0,
          { status: "running", updatedAt: NOW },
          [transitionEvent("valid-before-invalid"), invalidEvent()],
        ),
      ).rejects.toThrow();
      expect(await store.getSession(initial.id)).toEqual(before);
      const after = await store.readEvents({ sessionId: initial.id });
      expect(after).toEqual(history);
      expect(
        await store.compareAndSetSession(
          initial.id,
          0,
          { status: "running", updatedAt: NOW },
          [transitionEvent("valid-after-invalid")],
        ),
      ).toMatchObject({ version: 1, lastEventCursor: 2 });
    });

    it("rejects an attempt to overwrite immutable session fields", async () => {
      const store = await makeStore();
      const initial = session();
      const before = await store.createSession(initial, createdEvent(initial));
      const update: SessionUpdate & { id: SessionId } = {
        id: createId("SessionId", "other"),
        updatedAt: NOW,
      };
      const write = store.compareAndSetSession(initial.id, 0, update, []);
      await expect(write).rejects.toThrow();
      expect(await store.getSession(initial.id)).toEqual(before);
      expect(await store.getSession(update.id)).toBeNull();
    });

    it("assigns contiguous cursors to concurrent batches without gaps", async () => {
      const store = await makeStore();
      const initial = session();
      await store.createSession(initial, createdEvent(initial));
      const writes = await Promise.allSettled([
        store.appendEvents(initial.id, 1, [
          transitionEvent("batch-a-1"),
          transitionEvent("batch-a-2"),
        ]),
        store.appendEvents(initial.id, 1, [
          transitionEvent("batch-b-1"),
          transitionEvent("batch-b-2"),
        ]),
      ]);
      const successful = writes.filter(({ status }) => status === "fulfilled");
      expect(successful).toHaveLength(1);
      const rejected = writes.find(({ status }) => status === "rejected");
      expect(rejected).toMatchObject({
        reason: expect.any(errors.CursorConflictError),
      });
      const firstPage = await store.readEvents({
        sessionId: initial.id,
        limit: 2,
      });
      expect(firstPage.events.map((event) => event.cursor)).toEqual([1, 2]);
      expect(firstPage.nextCursor).toBe(2);
      await store.appendEvents(initial.id, 3, [transitionEvent("late-event")]);
      const secondPage = await store.readEvents({
        sessionId: initial.id,
        afterCursor: firstPage.nextCursor!,
        limit: 2,
      });
      expect(secondPage.events.map((event) => event.cursor)).toEqual([3, 4]);
      expect(secondPage.nextCursor).toBeNull();
      expect(await store.getSession(initial.id)).toMatchObject({
        version: 0,
        lastEventCursor: 4,
      });
    });
  });
}
