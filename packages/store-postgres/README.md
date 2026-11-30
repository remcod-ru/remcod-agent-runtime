# PostgreSQL storage — Phase 2 / R2.2

Versioned schema and migration tooling, not yet a RuntimeStore implementation.
The PostgreSQL driver, application CAS, event append, checkpoints and recovery
are delivered by later R2 tasks. No runtime or core package imports a DB driver.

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
  delete lease rows as part of release. No lock acquisition API yet.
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
