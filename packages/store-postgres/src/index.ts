import {
  JsonValueSchema,
  RuntimeEventSchema,
  SessionSchema,
  type JsonValue,
  type NewEvent,
  type RuntimeEvent,
  type Session,
  type SessionId,
} from "@remcod/protocol";
import {
  AcquireLeaseSchema,
  ExecutionLeaseSchema,
  FencedEffectSchema,
  LeaseError,
  LeaseTtlSchema,
  canonicalEffectInput,
  CheckpointBudgetSchema,
  CheckpointDraftSchema,
  CheckpointRecordSchema,
  CheckpointRevisionsSchema,
  RuntimeCheckpointSchema,
  assertCheckpointCompatibility,
  CursorConflictError,
  IdempotencyStateError,
  SessionAlreadyExistsError,
  SessionNotFoundError,
  VersionConflictError,
  type EventPage,
  type EventQuery,
  type IdempotencyClaim,
  type CheckpointDraft,
  type CheckpointQuery,
  type AcquireLease,
  type ExecutionLease,
  type FencedEffect,
  type FencedEffectClaim,
  type FencedRuntimeStore,
  type CheckpointWrite,
  type RuntimeCheckpoint,
  type SessionUpdate,
} from "@remcod/runtime";

import {
  PostgresStorageError,
  query,
  withClient,
  type PostgresClient,
  type PostgresPool,
  type PostgresRow,
} from "./client.js";

export {
  PostgresStorageError,
  type PostgresClient,
  type PostgresPool,
  type PostgresRow,
  type PostgresStorageErrorCode,
} from "./client.js";

export interface MigrationIdentity {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

export interface PostgresRuntimeStoreOptions {
  readonly pool: PostgresPool;
  readonly tenantId: string;
  readonly runtimeId: string;
  /** Load from the exact release's trusted migration files, not from the DB. */
  readonly migrations: readonly MigrationIdentity[];
}

// Keep composite bytea primary keys below the standard 8 KiB btree entry
// limit. Never truncate identifiers or silently substitute a lossy encoding.
const MAX_ID_CODE_UNITS = 256;

function opaque(value: string, indexed = true): string {
  if (
    typeof value !== "string" ||
    !/\S/.test(value) ||
    (indexed && value.length > MAX_ID_CODE_UNITS)
  ) {
    throw new TypeError("Invalid PostgreSQL identifier length or content");
  }
  let hex = "";
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    hex += (unit & 255).toString(16).padStart(2, "0");
    hex += (unit >> 8).toString(16).padStart(2, "0");
  }
  return hex;
}

function fromOpaque(value: unknown, indexed = true): string {
  if (
    typeof value !== "string" ||
    value.length % 4 !== 0 ||
    !/^[0-9a-f]+$/.test(value) ||
    (indexed && value.length > MAX_ID_CODE_UNITS * 4)
  ) {
    throw new PostgresStorageError("POSTGRES_INVALID_RECORD");
  }
  let decoded = "";
  for (let index = 0; index < value.length; index += 4) {
    decoded += String.fromCharCode(
      Number.parseInt(value.slice(index + 2, index + 4), 16) * 256 +
        Number.parseInt(value.slice(index, index + 2), 16),
    );
  }
  if (!/\S/.test(decoded)) {
    throw new PostgresStorageError("POSTGRES_INVALID_RECORD");
  }
  return decoded;
}

function counter(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(name + " must be a non-negative safe integer");
  }
  return value;
}

function readCounter(value: unknown): number {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new PostgresStorageError("POSTGRES_INVALID_RECORD");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new PostgresStorageError("POSTGRES_INVALID_RECORD");
  }
  return parsed;
}

function invalidRecord(): never {
  throw new PostgresStorageError("POSTGRES_INVALID_RECORD");
}

function readSession(row: PostgresRow): Session {
  try {
    return SessionSchema.parse({
      id: fromOpaque(row.session_id),
      agentId: fromOpaque(row.agent_id),
      protocolVersion: row.protocol_version,
      status: row.status,
      version: readCounter(row.version),
      lastEventCursor: readCounter(row.last_event_cursor),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  } catch {
    return invalidRecord();
  }
}

function readEvent(row: PostgresRow, sessionId: SessionId): RuntimeEvent {
  try {
    if (typeof row.record !== "string") return invalidRecord();
    const event = RuntimeEventSchema.parse(JSON.parse(row.record));
    if (
      event.sessionId !== sessionId ||
      event.id !== fromOpaque(row.event_id) ||
      event.cursor !== readCounter(row.cursor)
    ) {
      return invalidRecord();
    }
    return event;
  } catch {
    return invalidRecord();
  }
}

function materialize(
  id: SessionId,
  cursor: number,
  events: readonly NewEvent[],
): readonly RuntimeEvent[] {
  return events.map((event, index) => {
    const record = RuntimeEventSchema.parse({
      ...event,
      protocolVersion: "1",
      sessionId: id,
      cursor: counter("cursor", cursor + index + 1),
    });
    opaque(record.id);
    return record;
  });
}

const sessionKey =
  "tenant_id = decode($1, 'hex') AND runtime_id = decode($2, 'hex')" +
  " AND session_id = decode($3, 'hex')";
const idempotencyKey =
  "tenant_id = decode($1, 'hex') AND runtime_id = decode($2, 'hex')" +
  " AND scope = decode($3, 'hex') AND key = decode($4, 'hex')";
const effectKey = sessionKey + " AND effect_key = decode($4, 'hex')";
const leaseReturning =
  "fencing_token::text AS fencing_token, " +
  "floor(extract(epoch FROM expires_at) * 1000)::bigint::text AS expiry_ms";
const sessionColumns =
  "encode(session_id, 'hex') AS session_id, " +
  "encode(agent_id, 'hex') AS agent_id, protocol_version, status, " +
  "version::text AS version, last_event_cursor::text AS last_event_cursor, " +
  "created_at, updated_at";

class PostgresRuntimeStore implements FencedRuntimeStore {
  readonly #pool: PostgresPool;
  readonly #scope: readonly [string, string];

  constructor(pool: PostgresPool, scope: readonly [string, string]) {
    this.#pool = pool;
    this.#scope = scope;
  }

  #key(id: SessionId): readonly string[] {
    return [...this.#scope, opaque(id)];
  }

  async #session(
    client: PostgresClient,
    id: SessionId,
    key: readonly string[],
    lock: boolean,
  ): Promise<Session | null> {
    const rows = await query(
      client,
      "SELECT " +
        sessionColumns +
        " FROM remcod_runtime.sessions WHERE " +
        sessionKey +
        (lock ? " FOR UPDATE" : ""),
      key,
    );
    if (rows.length === 0) return null;
    if (rows.length !== 1) return invalidRecord();
    const session = readSession(rows[0]);
    if (session.id !== id) return invalidRecord();
    return session;
  }

  async #insertEvents(
    client: PostgresClient,
    key: readonly string[],
    events: readonly RuntimeEvent[],
  ): Promise<void> {
    for (const event of events) {
      await query(
        client,
        "INSERT INTO remcod_runtime.events " +
          "(tenant_id, runtime_id, session_id, cursor, event_id, record) " +
          "VALUES (decode($1, 'hex'), decode($2, 'hex'), decode($3, 'hex'), " +
          "$4, decode($5, 'hex'), $6::json)",
        [...key, event.cursor, opaque(event.id), JSON.stringify(event)],
      );
    }
  }

  async #updateSession(
    client: PostgresClient,
    key: readonly string[],
    session: Session,
  ): Promise<void> {
    const rows = await query(
      client,
      "UPDATE remcod_runtime.sessions SET status = $4, version = $5, " +
        "last_event_cursor = $6, updated_at = $7 WHERE " +
        sessionKey +
        " RETURNING 1",
      [
        ...key,
        session.status,
        session.version,
        session.lastEventCursor,
        session.updatedAt,
      ],
    );
    if (rows.length !== 1) return invalidRecord();
  }

  async createSession(session: Session, event: NewEvent): Promise<Session> {
    const initial = SessionSchema.parse(session);
    const key = this.#key(initial.id);
    const agent = opaque(initial.agentId);
    if (initial.version !== 0 || initial.lastEventCursor !== 0) {
      throw new TypeError(
        "A new session must start at version and cursor zero",
      );
    }
    const events = materialize(initial.id, 0, [event]);
    const stored = SessionSchema.parse({ ...initial, lastEventCursor: 1 });
    return withClient(this.#pool, true, async (client) => {
      const rows = await query(
        client,
        "INSERT INTO remcod_runtime.sessions " +
          "(tenant_id, runtime_id, session_id, agent_id, protocol_version, " +
          "status, version, last_event_cursor, created_at, updated_at) VALUES " +
          "(decode($1, 'hex'), decode($2, 'hex'), decode($3, 'hex'), " +
          "decode($4, 'hex'), $5, $6, $7, $8, $9, $10) " +
          "ON CONFLICT (tenant_id, runtime_id, session_id) DO NOTHING RETURNING 1",
        [
          ...key,
          agent,
          stored.protocolVersion,
          stored.status,
          stored.version,
          stored.lastEventCursor,
          stored.createdAt,
          stored.updatedAt,
        ],
      );
      if (rows.length === 0) throw new SessionAlreadyExistsError(initial.id);
      if (rows.length !== 1) return invalidRecord();
      await this.#insertEvents(client, key, events);
      return stored;
    });
  }

  async getSession(id: SessionId): Promise<Session | null> {
    const key = this.#key(id);
    return withClient(this.#pool, false, (client) =>
      this.#session(client, id, key, false),
    );
  }

  #checkedLease(input: ExecutionLease): ExecutionLease {
    const lease = ExecutionLeaseSchema.parse(input);
    if (
      opaque(lease.tenantId) !== this.#scope[0] ||
      opaque(lease.runtimeId) !== this.#scope[1]
    ) {
      throw new LeaseError("LEASE_SCOPE_MISMATCH");
    }
    return lease;
  }

  #leaseResult(
    sessionId: SessionId,
    ownerId: string,
    row: PostgresRow,
  ): ExecutionLease {
    const result = ExecutionLeaseSchema.safeParse({
      sessionId,
      ownerId,
      tenantId: fromOpaque(this.#scope[0]),
      runtimeId: fromOpaque(this.#scope[1]),
      fencingToken: readCounter(row.fencing_token),
      expiresAtMs: readCounter(row.expiry_ms),
    });
    if (!result.success) return invalidRecord();
    return result.data;
  }

  /** All lease operations and managed writes lock the session row first. */
  async #leaseRow(
    client: PostgresClient,
    key: readonly string[],
  ): Promise<PostgresRow | null> {
    const rows = await query(
      client,
      "SELECT fencing_token::text AS fencing_token, " +
        "encode(owner_id, 'hex') AS owner_id, " +
        "CASE WHEN expires_at > clock_timestamp() THEN 'active' " +
        "ELSE 'inactive' END AS lease_state " +
        "FROM remcod_runtime.leases WHERE " +
        sessionKey +
        " FOR UPDATE",
      key,
    );
    if (rows.length === 0) return null;
    if (rows.length !== 1) return invalidRecord();
    return rows[0];
  }

  async #guardLease(
    client: PostgresClient,
    key: readonly string[],
    lease?: ExecutionLease,
  ): Promise<void> {
    const row = await this.#leaseRow(client, key);
    if (!lease) {
      // A lease row permanently marks admission to managed execution.
      // Neither expiry nor release permits fallback to unfenced writes.
      if (row) throw new LeaseError("LEASE_REQUIRED");
      return;
    }
    if (
      !row ||
      row.lease_state !== "active" ||
      row.owner_id !== opaque(lease.ownerId) ||
      readCounter(row.fencing_token) !== lease.fencingToken
    ) {
      throw new LeaseError("LEASE_LOST");
    }
  }

  async acquireLease(input: AcquireLease): Promise<ExecutionLease | null> {
    const request = AcquireLeaseSchema.parse(input);
    const key = this.#key(request.sessionId);
    return withClient(this.#pool, true, async (client) => {
      const current = await this.#session(client, request.sessionId, key, true);
      if (!current) throw new SessionNotFoundError(request.sessionId);
      if (["completed", "failed", "cancelled"].includes(current.status)) {
        throw new LeaseError("LEASE_SESSION_TERMINAL");
      }
      const existing = await this.#leaseRow(client, key);
      if (
        !existing &&
        (current.status !== "idle" ||
          current.version !== 0 ||
          current.lastEventCursor !== 1)
      ) {
        // Old idempotency keys have no session foreign key. Never reinterpret
        // an already-executed legacy session as a fresh managed execution.
        throw new LeaseError("LEASE_ADOPTION_REQUIRES_FRESH_SESSION");
      }
      const rows = await query(
        client,
        "INSERT INTO remcod_runtime.leases AS l " +
          "(tenant_id, runtime_id, session_id, owner_id, fencing_token, expires_at) " +
          "VALUES (decode($1, 'hex'), decode($2, 'hex'), decode($3, 'hex'), " +
          "decode($4, 'hex'), 1, clock_timestamp() + $5::integer * interval '1 millisecond') " +
          "ON CONFLICT (tenant_id, runtime_id, session_id) DO UPDATE SET " +
          "owner_id = EXCLUDED.owner_id, fencing_token = l.fencing_token + 1, " +
          "expires_at = clock_timestamp() + $5::integer * interval '1 millisecond' " +
          "WHERE l.owner_id IS NULL OR l.expires_at <= clock_timestamp() RETURNING " +
          leaseReturning,
        [...key, opaque(request.ownerId), request.ttlMs],
      );
      if (rows.length === 0) return null;
      if (rows.length !== 1) return invalidRecord();
      return this.#leaseResult(request.sessionId, request.ownerId, rows[0]);
    });
  }

  async renewLease(
    input: ExecutionLease,
    ttlMs: number,
  ): Promise<ExecutionLease> {
    const lease = this.#checkedLease(input);
    const ttl = LeaseTtlSchema.parse(ttlMs);
    const key = this.#key(lease.sessionId);
    return withClient(this.#pool, true, async (client) => {
      const current = await this.#session(client, lease.sessionId, key, true);
      if (!current) throw new LeaseError("LEASE_LOST");
      const rows = await query(
        client,
        "UPDATE remcod_runtime.leases SET expires_at = GREATEST(expires_at, " +
          "clock_timestamp() + $6::integer * interval '1 millisecond') WHERE " +
          sessionKey +
          " AND owner_id = decode($4, 'hex') AND fencing_token = $5 " +
          "AND expires_at > clock_timestamp() RETURNING " +
          leaseReturning,
        [...key, opaque(lease.ownerId), lease.fencingToken, ttl],
      );
      if (rows.length === 0) throw new LeaseError("LEASE_LOST");
      if (rows.length !== 1) return invalidRecord();
      return this.#leaseResult(lease.sessionId, lease.ownerId, rows[0]);
    });
  }

  async #clearLease(input: ExecutionLease, expired: boolean): Promise<boolean> {
    const lease = this.#checkedLease(input);
    const key = this.#key(lease.sessionId);
    return withClient(this.#pool, true, async (client) => {
      const current = await this.#session(client, lease.sessionId, key, true);
      if (!current) return false;
      const rows = await query(
        client,
        "UPDATE remcod_runtime.leases SET owner_id = NULL, expires_at = NULL WHERE " +
          sessionKey +
          " AND owner_id = decode($4, 'hex') AND fencing_token = $5 " +
          (expired
            ? "AND expires_at <= clock_timestamp() RETURNING 1"
            : "AND expires_at > clock_timestamp() RETURNING 1"),
        [...key, opaque(lease.ownerId), lease.fencingToken],
      );
      if (rows.length > 1) return invalidRecord();
      return rows.length === 1;
    });
  }

  async releaseLease(lease: ExecutionLease): Promise<void> {
    if (!(await this.#clearLease(lease, false))) {
      throw new LeaseError("LEASE_LOST");
    }
  }

  async expireLease(lease: ExecutionLease): Promise<boolean> {
    return this.#clearLease(lease, true);
  }

  async compareAndSetLeasedSession(
    input: ExecutionLease,
    expectedVersion: number,
    update: SessionUpdate,
    events: readonly NewEvent[],
  ): Promise<Session> {
    const lease = this.#checkedLease(input);
    const result = await this.#commitSession(
      lease.sessionId,
      expectedVersion,
      update,
      events,
      undefined,
      lease,
    );
    return result.session;
  }

  async compareAndSetLeasedSessionWithCheckpoint(
    input: ExecutionLease,
    write: CheckpointWrite,
  ): Promise<RuntimeCheckpoint> {
    const lease = this.#checkedLease(input);
    if (lease.sessionId !== write.sessionId) {
      throw new LeaseError("LEASE_SCOPE_MISMATCH");
    }
    return this.#checkpointCommit(write, lease);
  }

  async appendLeasedEvents(
    input: ExecutionLease,
    expectedCursor: number,
    events: readonly NewEvent[],
  ): Promise<readonly RuntimeEvent[]> {
    const lease = this.#checkedLease(input);
    return this.#append(lease.sessionId, expectedCursor, events, lease);
  }

  async #withEffect<T>(
    lease: ExecutionLease,
    work: (client: PostgresClient, key: readonly string[]) => Promise<T>,
  ): Promise<T> {
    const key = this.#key(lease.sessionId);
    return withClient(this.#pool, true, async (client) => {
      const current = await this.#session(client, lease.sessionId, key, true);
      if (!current) throw new LeaseError("LEASE_LOST");
      await this.#guardLease(client, key, lease);
      if (current.status !== "running") {
        throw new LeaseError("LEASE_SESSION_NOT_RUNNING");
      }
      const result = await work(client, key);
      await this.#guardLease(client, key, lease);
      return result;
    });
  }

  async claimFencedEffect(
    input: ExecutionLease,
    rawEffect: FencedEffect,
  ): Promise<FencedEffectClaim> {
    const lease = this.#checkedLease(input);
    const effect = FencedEffectSchema.parse(rawEffect);
    const fingerprint = canonicalEffectInput(effect.input);
    const capability = opaque(effect.capability);
    const encodedFingerprint = opaque(fingerprint, false);
    return this.#withEffect<FencedEffectClaim>(lease, async (client, key) => {
      const parameters = [...key, opaque(effect.key)];
      const inserted = await query(
        client,
        "INSERT INTO remcod_runtime.fenced_effects " +
          "(tenant_id, runtime_id, session_id, effect_key, capability, fingerprint, " +
          "claim_fencing_token, status, value) VALUES " +
          "(decode($1, 'hex'), decode($2, 'hex'), decode($3, 'hex'), " +
          "decode($4, 'hex'), decode($5, 'hex'), decode($6, 'hex'), " +
          "$7, 'in_flight', NULL) " +
          "ON CONFLICT (tenant_id, runtime_id, session_id, effect_key) " +
          "DO NOTHING RETURNING 1",
        [...parameters, capability, encodedFingerprint, lease.fencingToken],
      );
      if (inserted.length === 1) return { status: "claimed" };
      if (inserted.length !== 0) return invalidRecord();
      const rows = await query(
        client,
        "SELECT encode(capability, 'hex') AS capability, " +
          "encode(fingerprint, 'hex') AS fingerprint, " +
          "claim_fencing_token::text AS claim_token, status, value::text AS value " +
          "FROM remcod_runtime.fenced_effects WHERE " +
          effectKey +
          " FOR UPDATE",
        parameters,
      );
      if (rows.length !== 1) return invalidRecord();
      const row = rows[0];
      const claimToken = readCounter(row.claim_token);
      if (claimToken < 1 || claimToken > lease.fencingToken) {
        return invalidRecord();
      }
      if (
        fromOpaque(row.capability) !== effect.capability ||
        fromOpaque(row.fingerprint, false) !== fingerprint
      ) {
        return { status: "conflict" };
      }
      if (row.status === "completed" && typeof row.value === "string") {
        try {
          return {
            status: "completed",
            value: JsonValueSchema.parse(JSON.parse(row.value)),
          };
        } catch {
          return invalidRecord();
        }
      }
      if (row.value !== null) return invalidRecord();
      if (row.status === "in_flight") {
        if (claimToken === lease.fencingToken) return { status: "in_flight" };
        const marked = await query(
          client,
          "UPDATE remcod_runtime.fenced_effects SET status = 'needs_resolution' " +
            "WHERE " +
            effectKey +
            " AND status = 'in_flight' RETURNING 1",
          parameters,
        );
        if (marked.length !== 1) return invalidRecord();
      } else if (row.status !== "needs_resolution") {
        return invalidRecord();
      }
      return { status: "needs_resolution", claimFencingToken: claimToken };
    });
  }

  async completeFencedEffect(
    input: ExecutionLease,
    rawEffect: FencedEffect,
    value: JsonValue,
  ): Promise<void> {
    const lease = this.#checkedLease(input);
    const effect = FencedEffectSchema.parse(rawEffect);
    const encoded = JSON.stringify(JsonValueSchema.parse(value));
    const fingerprint = opaque(canonicalEffectInput(effect.input), false);
    await this.#withEffect(lease, async (client, key) => {
      const rows = await query(
        client,
        "UPDATE remcod_runtime.fenced_effects SET status = 'completed', " +
          "value = $8::json WHERE " +
          effectKey +
          " AND capability = decode($5, 'hex') " +
          "AND fingerprint = decode($6, 'hex') AND claim_fencing_token = $7 " +
          "AND status = 'in_flight' RETURNING 1",
        [
          ...key,
          opaque(effect.key),
          opaque(effect.capability),
          fingerprint,
          lease.fencingToken,
          encoded,
        ],
      );
      if (rows.length === 0) throw new LeaseError("FENCED_EFFECT_NOT_CLAIMED");
      if (rows.length !== 1) return invalidRecord();
    });
  }

  async compareAndSetSession(
    id: SessionId,
    expectedVersion: number,
    update: SessionUpdate,
    events: readonly NewEvent[],
  ): Promise<Session> {
    const result = await this.#commitSession(
      id,
      expectedVersion,
      update,
      events,
    );
    return result.session;
  }

  async compareAndSetSessionWithCheckpoint(
    input: CheckpointWrite,
  ): Promise<RuntimeCheckpoint> {
    return this.#checkpointCommit(input);
  }

  async #checkpointCommit(
    input: CheckpointWrite,
    lease?: ExecutionLease,
  ): Promise<RuntimeCheckpoint> {
    const checkpoint = CheckpointDraftSchema.parse(input.checkpoint);
    counter("expectedCursor", input.expectedCursor);
    if (input.events.length === 0) {
      throw new TypeError("Checkpoint requires a new committed event");
    }
    const result = await this.#commitSession(
      input.sessionId,
      input.expectedVersion,
      input.update,
      input.events,
      { expectedCursor: input.expectedCursor, checkpoint },
      lease,
    );
    if (!result.checkpoint) return invalidRecord();
    return result.checkpoint;
  }

  async #commitSession(
    id: SessionId,
    expectedVersion: number,
    update: SessionUpdate,
    events: readonly NewEvent[],
    publication?: {
      readonly expectedCursor: number;
      readonly checkpoint: CheckpointDraft;
    },
    lease?: ExecutionLease,
  ): Promise<{ session: Session; checkpoint: RuntimeCheckpoint | null }> {
    counter("expectedVersion", expectedVersion);
    const key = this.#key(id);
    const change = structuredClone(update);
    const batch = structuredClone(events);
    if (
      Object.keys(change).some(
        (field) => field !== "status" && field !== "updatedAt",
      )
    ) {
      throw new TypeError("Session update contains unsupported fields");
    }
    return withClient(this.#pool, true, async (client) => {
      const current = await this.#session(client, id, key, true);
      if (!current) throw new SessionNotFoundError(id);
      await this.#guardLease(client, key, lease);
      if (current.version !== expectedVersion) {
        throw new VersionConflictError(expectedVersion, current.version);
      }
      if (
        publication &&
        current.lastEventCursor !== publication.expectedCursor
      ) {
        throw new CursorConflictError(
          publication.expectedCursor,
          current.lastEventCursor,
        );
      }
      const appended = materialize(id, current.lastEventCursor, batch);
      const updated = SessionSchema.parse({
        ...current,
        status: change.status === undefined ? current.status : change.status,
        updatedAt: change.updatedAt,
        version: counter("version", current.version + 1),
        lastEventCursor: counter(
          "lastEventCursor",
          current.lastEventCursor + appended.length,
        ),
      });
      const checkpoint = publication
        ? RuntimeCheckpointSchema.parse({
            ...publication.checkpoint,
            session: updated,
          })
        : null;
      await this.#insertEvents(client, key, appended);
      await this.#updateSession(client, key, updated);
      if (checkpoint) {
        const { budgetState, ...record } = checkpoint;
        await query(
          client,
          "INSERT INTO remcod_runtime.checkpoints " +
            "(tenant_id, runtime_id, session_id, session_version, event_cursor, " +
            "agent_revision, config_revision, continuation, budget_state) VALUES " +
            "(decode($1, 'hex'), decode($2, 'hex'), decode($3, 'hex'), " +
            "$4, $5, decode($6, 'hex'), decode($7, 'hex'), $8::json, $9::json)",
          [
            ...key,
            updated.version,
            updated.lastEventCursor,
            opaque(checkpoint.revisions.agentRevision),
            opaque(checkpoint.revisions.configRevision),
            JSON.stringify(record),
            JSON.stringify(budgetState),
          ],
        );
      }
      if (lease) await this.#guardLease(client, key, lease);
      return { session: updated, checkpoint };
    });
  }

  async readLatestCheckpoint(
    input: CheckpointQuery,
  ): Promise<RuntimeCheckpoint | null> {
    const key = this.#key(input.sessionId);
    const expected = CheckpointRevisionsSchema.parse(input.revisions);
    const sessionId = input.sessionId;
    return withClient(this.#pool, false, async (client) => {
      const rows = await query(
        client,
        "SELECT c.session_version::text AS checkpoint_version, " +
          "c.event_cursor::text AS checkpoint_cursor, " +
          "encode(c.agent_revision, 'hex') AS agent_revision, " +
          "encode(c.config_revision, 'hex') AS config_revision, " +
          "c.continuation::text AS continuation, c.budget_state::text AS budget_state, " +
          "s.version::text AS live_version, s.last_event_cursor::text AS live_cursor, " +
          "encode(s.agent_id, 'hex') AS live_agent_id, s.created_at AS live_created_at " +
          "FROM remcod_runtime.checkpoints c JOIN remcod_runtime.sessions s " +
          "USING (tenant_id, runtime_id, session_id) WHERE " +
          sessionKey +
          " ORDER BY c.event_cursor DESC, c.session_version DESC LIMIT 1",
        key,
      );
      if (rows.length === 0) return null;
      if (rows.length !== 1) return invalidRecord();
      const row = rows[0];
      let checkpoint: RuntimeCheckpoint;
      try {
        if (
          typeof row.continuation !== "string" ||
          typeof row.budget_state !== "string"
        ) {
          return invalidRecord();
        }
        const record = CheckpointRecordSchema.parse(
          JSON.parse(row.continuation),
        );
        const budgetState = CheckpointBudgetSchema.parse(
          JSON.parse(row.budget_state),
        );
        checkpoint = RuntimeCheckpointSchema.parse({ ...record, budgetState });
        if (
          checkpoint.session.id !== sessionId ||
          checkpoint.session.agentId !== fromOpaque(row.live_agent_id) ||
          checkpoint.session.createdAt !== row.live_created_at ||
          checkpoint.session.version !== readCounter(row.checkpoint_version) ||
          checkpoint.session.lastEventCursor !==
            readCounter(row.checkpoint_cursor) ||
          checkpoint.session.version > readCounter(row.live_version) ||
          checkpoint.session.lastEventCursor > readCounter(row.live_cursor) ||
          checkpoint.revisions.agentRevision !==
            fromOpaque(row.agent_revision) ||
          checkpoint.revisions.configRevision !==
            fromOpaque(row.config_revision)
        ) {
          return invalidRecord();
        }
      } catch {
        return invalidRecord();
      }
      assertCheckpointCompatibility(checkpoint, {
        sessionId,
        revisions: expected,
      });
      return checkpoint;
    });
  }

  async appendEvents(
    id: SessionId,
    expectedCursor: number,
    events: readonly NewEvent[],
  ): Promise<readonly RuntimeEvent[]> {
    return this.#append(id, expectedCursor, events);
  }

  async #append(
    id: SessionId,
    expectedCursor: number,
    events: readonly NewEvent[],
    lease?: ExecutionLease,
  ): Promise<readonly RuntimeEvent[]> {
    counter("expectedCursor", expectedCursor);
    const key = this.#key(id);
    const appended = materialize(id, expectedCursor, events);
    return withClient(this.#pool, true, async (client) => {
      const current = await this.#session(client, id, key, true);
      if (!current) throw new SessionNotFoundError(id);
      await this.#guardLease(client, key, lease);
      if (current.lastEventCursor !== expectedCursor) {
        throw new CursorConflictError(expectedCursor, current.lastEventCursor);
      }
      const updated = SessionSchema.parse({
        ...current,
        lastEventCursor: counter(
          "lastEventCursor",
          expectedCursor + appended.length,
        ),
      });
      if (appended.length > 0) {
        await this.#insertEvents(client, key, appended);
        await this.#updateSession(client, key, updated);
      }
      if (lease) await this.#guardLease(client, key, lease);
      return appended;
    });
  }

  async readEvents(request: EventQuery): Promise<EventPage> {
    const { sessionId, limit } = request;
    const key = this.#key(sessionId);
    const after = counter("afterCursor", request.afterCursor ?? 0);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
      throw new TypeError("limit must be a positive integer");
    }
    // A one-row lookahead avoids materializing the rest of the history.
    const fetch =
      limit === undefined || limit === Number.MAX_SAFE_INTEGER
        ? Number.MAX_SAFE_INTEGER
        : limit + 1;
    return withClient(this.#pool, false, async (client) => {
      const rows = await query(
        client,
        "SELECT cursor::text AS cursor, encode(event_id, 'hex') AS event_id, " +
          "record::text AS record FROM remcod_runtime.events WHERE " +
          sessionKey +
          " AND cursor > $4 ORDER BY events.cursor LIMIT $5",
        [...key, after, fetch],
      );
      const events = rows.map((row, index) => {
        const event = readEvent(row, sessionId);
        if (event.cursor !== after + index + 1) return invalidRecord();
        return event;
      });
      if (limit !== undefined && events.length > limit) {
        const selected = events.slice(0, limit);
        return { events: selected, nextCursor: selected.at(-1)!.cursor };
      }
      return { events, nextCursor: null };
    });
  }

  async claimIdempotency(
    scope: string,
    key: string,
    fingerprint: string,
  ): Promise<IdempotencyClaim> {
    const parameters = [...this.#scope, opaque(scope), opaque(key)];
    // Fingerprints contain canonical tool input, not a btree key.
    const encodedFingerprint = opaque(fingerprint, false);
    return withClient(this.#pool, true, async (client) => {
      const inserted = await query(
        client,
        "INSERT INTO remcod_runtime.idempotency " +
          "(tenant_id, runtime_id, scope, key, fingerprint, status, value) " +
          "VALUES (decode($1, 'hex'), decode($2, 'hex'), decode($3, 'hex'), " +
          "decode($4, 'hex'), decode($5, 'hex'), 'in_flight', NULL) " +
          "ON CONFLICT (tenant_id, runtime_id, scope, key) DO NOTHING RETURNING 1",
        [...parameters, encodedFingerprint],
      );
      if (inserted.length === 1) return { status: "claimed" };
      if (inserted.length !== 0) return invalidRecord();
      const rows = await query(
        client,
        "SELECT encode(fingerprint, 'hex') AS fingerprint, status, " +
          "value::text AS value FROM remcod_runtime.idempotency WHERE " +
          idempotencyKey +
          " FOR UPDATE",
        parameters,
      );
      if (rows.length !== 1) return invalidRecord();
      const row = rows[0];
      if (fromOpaque(row.fingerprint, false) !== fingerprint) {
        return { status: "conflict" };
      }
      if (row.status === "in_flight" && row.value === null) {
        return { status: "in_flight" };
      }
      if (row.status === "completed" && typeof row.value === "string") {
        try {
          return {
            status: "completed",
            value: JsonValueSchema.parse(JSON.parse(row.value)),
          };
        } catch {
          return invalidRecord();
        }
      }
      return invalidRecord();
    });
  }

  async completeIdempotency(
    scope: string,
    key: string,
    value: JsonValue,
  ): Promise<void> {
    const parameters = [...this.#scope, opaque(scope), opaque(key)];
    const encoded = JSON.stringify(JsonValueSchema.parse(value));
    await withClient(this.#pool, true, async (client) => {
      const rows = await query(
        client,
        "UPDATE remcod_runtime.idempotency SET status = 'completed', " +
          "value = $5::json WHERE " +
          idempotencyKey +
          " AND status = 'in_flight' RETURNING 1",
        [...parameters, encoded],
      );
      if (rows.length === 0) {
        throw new IdempotencyStateError("Idempotency key is not claimed");
      }
      if (rows.length !== 1) return invalidRecord();
    });
  }
}

/**
 * The caller owns the pool and must keep it pointed at the verified database.
 * This gate checks migration identity, not authentication or arbitrary drift.
 */
export async function createPostgresRuntimeStore(
  options: PostgresRuntimeStoreOptions,
): Promise<FencedRuntimeStore> {
  const { pool } = options;
  const scope = [opaque(options.tenantId), opaque(options.runtimeId)] as const;
  const expected = structuredClone(options.migrations);
  const names = [
    "0001_runtime_records.sql",
    "0002_execution_metadata.sql",
    "0003_fenced_effects.sql",
  ];
  if (
    expected.length !== names.length ||
    expected.some(
      (item, index) =>
        item.version !== index + 1 ||
        item.name !== names[index] ||
        !/^[0-9a-f]{64}$/.test(item.checksum),
    )
  ) {
    throw new PostgresStorageError("POSTGRES_SCHEMA_INCOMPATIBLE");
  }
  await withClient(pool, false, async (client) => {
    const rows = await query(
      client,
      "SELECT version::text AS version, filename, checksum " +
        "FROM remcod_runtime.schema_migrations ORDER BY version",
    );
    if (
      rows.length !== expected.length ||
      rows.some(
        (row, index) =>
          row.version !== String(expected[index].version) ||
          row.filename !== expected[index].name ||
          row.checksum !== expected[index].checksum,
      )
    ) {
      throw new PostgresStorageError("POSTGRES_SCHEMA_INCOMPATIBLE");
    }
  });
  return new PostgresRuntimeStore(pool, scope);
}
