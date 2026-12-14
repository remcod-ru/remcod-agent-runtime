# PostgreSQL storage — Phase 2 / R2.2–R2.5

Versioned schema, migration tooling and an initial RuntimeStore adapter over
an explicitly injected PostgreSQL pool. The adapter does not depend on a
specific driver. R2.4 adds an inspection-only checkpoint storage boundary.
R2.5 adds an explicit fenced storage boundary. Executable continuation,
worker orchestration, external effect reconciliation and production deployment
remain out of scope.

## RuntimeStore adapter (draft)

Build the private workspace package with `pnpm build`. Import
`createPostgresRuntimeStore` from `@remcod/store-postgres`. The async factory
requires a trusted tenant/runtime scope, an externally owned pool and the
exact migration manifest loaded from the release's SQL files (the existing
`loadMigrations()` helper returns the required version/name/checksum fields).
It reads and compares the database migration ledger before returning a store.
Run the documented migration/check CLI first. Use a single database per pool,
and coordinate migrations with stopped or quiesced runtime workers.

The pool is a narrow driver seam: `connect()` returns a client with
`query(statement, parameters)` and `release(discard)`. The query returns
`{ rows }`; the adapter uses SQL casts to read counters and JSON as text.
For a driver such as node-postgres, the composition root adapts the driver's
query arguments and release method; no driver is installed or pinned by this
PR. Configure connection and statement timeouts and verified TLS in the
composition root. The pool owner closes the pool after all work stops.
The release method must be non-throwing and discard a connection when asked.

Every write runs in an explicit READ COMMITTED transaction. Session CAS and
append lock the scoped session row; event writes and cursor changes commit
together. Idempotency claims use a scoped unique key and read the winner in
a subsequent statement; completion updates only in-flight records. A lost
COMMIT response raises non-retryable POSTGRES_COMMIT_UNKNOWN; the caller must
reconcile rather than repeat a potentially committed operation. The adapter
does not claim exactly-once external effects or distributed recovery.

Indexed identifiers are bounded to 256 UTF-16 code units per component in
this adapter to stay within standard PostgreSQL btree entry limits; overlong
values are rejected without truncation. Non-indexed fingerprints retain exact
canonical tool input, including long values, without this key-length limit. Session and event records are
validated using canonical protocol schemas. Event reads with an explicit
limit use indexed exclusive cursor queries and one-row lookahead; omitting
the limit preserves the existing unbounded RuntimeStore contract.

Scripted driver-boundary tests check transaction sequencing, scoped
parameters, cursor paging, failure sanitization and JSON null. In addition,
build the workspace and run `pnpm db:test` to execute the shared RuntimeStore
conformance suite on a disposable PostgreSQL 18 database, including scoped
isolation, long fingerprints, malformed records, real rollback, bounded
history, concurrent independent connections, a public agent/tool run, and
reconnect from another Node process after database container replacement.
The test-only psql/libpq adapter uses extended-query parameter binding and
one connection per checkout. It is not a production pool or an application
dependency. The command refuses non-test Compose project names; the existing
integration runner creates the isolated environment and removes its volumes.
An application driver/pool, independent review and R2.4–R2.7 remain separate.

## Inspection checkpoint storage (R2.4, first slice)

The factory returns `FencedRuntimeStore`, extending `CheckpointRuntimeStore`.
`compareAndSetSessionWithCheckpoint` checks both the expected session version
and event cursor under the same row lock. It requires at least one new event.
The session update, event batch and immutable checkpoint row are committed in
one transaction. Any validation or database failure rolls back the entire
publication. The caller supplies a trusted, validated inspection projection and
budget snapshot; model output is not an authoritative checkpoint producer.

`formatVersion: 1` is the checkpoint format version, separate from protocol v1.
The envelope binds agent/config revisions and exact SHA-256 model/tool
fingerprints supplied by trusted composition. The typed snapshot contains
turns, steps and budget counters. Read validation checks row/envelope
identity, session scope, committed cursor/version bounds, schema and exact
compatibility. Missing checkpoint returns null. Incompatible or malformed
latest checkpoint fails closed; the caller must explicitly choose a reviewed
rebuild policy instead of silently resuming older state.

`readCheckpointTail` from `@remcod/runtime` reads only the captured committed
prefix after a compatible checkpoint in pages of 1–1000 records. It rejects
gaps, cross-session records, malformed records and inconsistent pagination.
New events committed during inspection are outside this prefix.

Use `restoreCheckpointInspection(store, query, pageSize)` to load the latest
compatible checkpoint and incrementally reduce its validated tail. The
result contains the authoritative captured session (including version and
cursor), reconstructed turns/steps, the original checkpoint, and observed
tail counters. This captures one prefix even during concurrent appends.
Inconsistent transitions, orphan references and final status mismatches fail
closed. A terminal session event restores the turn output even if the final
model step predates the checkpoint. JSON null remains a valid result.

The checkpoint projection is trusted input from the composition root, not
proof that it was reconstructed from history. Observed tail usage is not an
authoritative cost or execution budget: unsuccessful model responses can
consume tokens without a model.completed event. Waiting-input status does
not reconstruct pending approval/request contents from the prefix. Automatic
checkpoint creation from live execution, executable continuation,
worker integration and authoritative budgets remain separate gates. Neither API calls
a provider or tool. No execution resume is enabled.

## Managed execution storage (R2.5, first slice)

A trusted worker acquires a session lease with a unique owner ID and a TTL
between 1 and 300 seconds. A successful acquisition returns scope, session,
owner, monotonic fencing token and an expiry hint. Active acquisition returns
null, even for the same owner. Renew never shortens a lease. Release and
expiry clear ownership without deleting the token row. An expired lease can
also be taken over lazily by the next acquire. Every operation uses the
PostgreSQL clock; a supplied expiry hint is never authority.

Only a fresh idle session at version 0/cursor 1 can enter the managed mode.
Once admitted, legacy CAS, append and checkpoint methods reject writes even
after release. Leased variants require the matching scope, owner and token,
and check lease validity under the session row lock before writing and again
before returning to COMMIT. The session lock serializes ownership changes
with writes; a takeover cannot overtake the last guarded commit. This is a
storage linearization guarantee, not a guarantee of external exactly-once
effects or a replacement for authentication.

`claimFencedEffect` / `completeFencedEffect` bind an effect key, capability
and canonical JSON input to the managed session. A new claim is exclusive;
a conflicting input or capability is rejected, and completed JSON null
remains a result. In-flight records from an earlier fencing epoch become
durable `needs_resolution` when revisited. Neither the old worker nor a new
worker may complete or replay that ambiguous effect through this API.
Manual reconciliation is deliberately not implemented. Legacy generic
idempotency remains separate; never mix the two execution modes.

No worker is started automatically. Do not bind the existing unfenced agent
loop to a managed session before it has a lease-aware execution adapter,
pre-effect policy, heartbeat, cancellation and safe recovery. Quiesce older
binaries before migration; the API guard does not prevent arbitrary SQL
from a privileged database client. Scope comes from authenticated composition,
not from model or HTTP request payload. A lease is not a bearer credential.

## Bootstrap

Use PostgreSQL 18, Docker Compose and the existing local environment template.
Set POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD and optional POSTGRES_PORT in
an untracked .env file. Use a new strong local password and never commit it.

From the repository root:

```sh
docker compose up -d --wait && pnpm db:migrate --compose
pnpm db:check --compose
```

For an existing PostgreSQL server with a compatible psql client, configure
standard libpq connection settings (PGHOST, PGPORT, PGDATABASE, PGUSER and a
protected PGPASSFILE). Run pnpm db:migrate and pnpm db:check without --compose.
Use verified TLS for remote connections. CLI does not accept passwords in
arguments or print server error payloads. Do not run migration with an
untrusted migration directory or on a database without operator approval.

## Schema and scope

All external record keys include trusted tenant_id and runtime_id. This is
relational scoping, not authentication or row-level security. Future adapters
must bind scope from trusted composition and constrain every operation by it;
runtime roles should have only necessary table privileges, not DDL privileges.

- sessions: version and last_event_cursor are non-negative safe integers.
- events: clustered key order for exclusive cursor reads; append/CAS still
  require a single transaction and row locking in R2.3.
- turns and steps: normalized identity with canonical record payload; later
  projection, not yet materialized by the runtime.
- idempotency: exact scope/key pair, immutable completed value by future store
  logic; distinguishes SQL NULL (no result) from JSON null.
- checkpoints: reference a committed event boundary; later publication with CAS.
- leases: durable fencing counter, nullable owner/expiry on release; never
  delete lease rows as part of release. Managed writes lock the session row.
- fenced_effects: session-scoped claims, immutable completed result and
  durable needs_resolution for ambiguous previous-epoch claims.
- usage_entries: append-only causal records linked to event cursors; future
  metering and reservation semantics belong to R2.6.

Opaque identifiers use lossless UTF-16LE bytea, including embedded NUL and
unpaired surrogate code units; do not encode them through lossy UTF-8. Node
adapters can use Buffer.from(value, "utf16le"). PostgreSQL btree index entry
size limits still apply: R2.3 must address long identifiers explicitly and
fail closed, not truncate or alias them. Session timestamps retain the original
wire string, while operational lease and ledger timestamps use timestamptz.
Canonical record payloads use json, not jsonb, so escaped NUL can round-trip.
Validate with the protocol schemas before writes and after reads; SQL validates
JSON syntax and relational constraints, not the complete protocol. Do not
query opaque JSON strings with functions that convert their contents to SQL text.

## Migration and compatibility

Migrations are contiguous four-digit SQL files. SHA-256 of LF-normalized
contents is stored in remcod_runtime.schema_migrations. Applied files are
immutable; add new forward-only SQL files for fixes. A transaction-scoped
advisory lock serializes migration/check invocations; the ledger, pending
DDL and checksums commit atomically. Check is read-only and fails on missing,
older, newer, gapped or checksum-mismatched history. A future store startup
must run the same manifest compatibility gate before accepting work. This is
version compatibility, not arbitrary schema drift detection.

Do not reset or delete a migration ledger to bypass a failure. Stop incompatible
workers, inspect a backup and fix via reviewed forward migration. The bootstrap
role should be separate from the execution role. Retain history and ledger;
all relationships reject cascading session/event deletion. Retention or
archival requires a separately reviewed migration, reconciliation and audit
policy. These tables alone do not enforce append-only privileges.

## Backup, restore and PostgreSQL 18 volumes

The official PostgreSQL 18 image stores data under /var/lib/postgresql/18/docker;
the named volume mounts /var/lib/postgresql. Earlier reference Compose mounted
the obsolete /var/lib/postgresql/data location. Do not recreate existing
containers blindly: inspect their actual mounts and back up any existing
database before switching to the corrected layout.

Create a protected logical dump before upgrades, using an authorized role and
standard libpq authentication. Restore to a separate empty database before
promoting it, verify checksums, counts and integration checks. Example commands
for a configured local psql client:

```sh
pg_dump --format=custom --no-owner --no-privileges --file=runtime.dump
pg_restore --no-owner --no-privileges --exit-on-error --dbname=runtime_restore runtime.dump
```

Treat dumps as sensitive and encrypt/protect them. Preserve the old database
until restore and compatibility checks succeed. Do not use destructive down
migrations or remove production volumes.

Run the isolated Docker integration suite with pnpm db:test. It uses a random
Compose project, generated disposable credentials and an ephemeral host port,
and removes only its test volumes. It checks fresh bootstrap, prior-version
upgrade, repeat migration, incompatibility, scope constraints, index selection,
container recreation and backup/restore.
