import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

import {
  buildMigrationScript,
  executeSql,
  loadMigrations,
} from "../../../scripts/postgres.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const env = {
  ...process.env,
  COMPOSE_PROJECT_NAME: "remcod-test-" + randomBytes(6).toString("hex"),
  POSTGRES_DB: "runtime_test",
  POSTGRES_USER: "runtime_test",
  POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
  POSTGRES_PORT: "0",
};

function compose(args, input) {
  const result = spawnSync("docker", ["compose", ...args], {
    cwd: root,
    env,
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) {
    throw new Error("Isolated PostgreSQL test command failed: " + args[0]);
  }
  return result.stdout;
}

function sql(query, database = "runtime_test") {
  return compose(
    [
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "runtime_test",
      "-d",
      database,
      "-X",
      "-w",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      "-",
    ],
    query,
  ).trim();
}

function nodeIntegration(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    env: { ...env, REMCOD_TEST_POSTGRES_COMPOSE: env.COMPOSE_PROJECT_NAME },
    stdio: "inherit",
    timeout: 240_000,
  });
  if (result.status !== 0 || result.error) {
    throw new Error("Isolated RuntimeStore acceptance failed");
  }
}

function migration(items, mode = "migrate") {
  executeSql(buildMigrationScript(items, mode), { compose: true, env });
}

const migrations = loadMigrations();
const tenant = "'\\x7400'";
const runtime = "'\\x7200'";
const session = "'\\x7300'";
const agent = "'\\x6100'";
const event = "'\\x6500'";
const scope = [tenant, runtime].join(", ");
const identity = [scope, session].join(", ");

try {
  compose(["up", "-d", "--wait"]);
  assert.throws(() => migration(migrations, "check"));
  migration(migrations.slice(0, 1));
  migration(migrations.slice(0, 1), "check");
  assert.throws(() => migration(migrations, "check"));

  // Persist a prior-version fixture before upgrading.
  sql(
    "INSERT INTO remcod_runtime.sessions VALUES (" +
      identity +
      ", " +
      agent +
      ", '1', 'idle', 0, 1, '2026-11-30T00:00:00.000Z'," +
      "'2026-11-30T00:00:00.000Z');",
  );
  sql(
    "INSERT INTO remcod_runtime.events VALUES (" +
      identity +
      ", 1, " +
      event +
      ', \'{"value":"\\u0000"}\');',
  );
  migration(migrations);
  const ledger = sql(
    "SELECT version || ':' || checksum FROM " +
      "remcod_runtime.schema_migrations ORDER BY version;",
  );
  migration(migrations);
  migration(migrations, "check");
  assert.equal(
    sql(
      "SELECT version || ':' || checksum FROM " +
        "remcod_runtime.schema_migrations ORDER BY version;",
    ),
    ledger,
  );

  assert.equal(sql("SELECT count(*) FROM remcod_runtime.events;"), "1");
  assert.equal(
    sql("SELECT record::text FROM remcod_runtime.events;"),
    '{"value":"\\u0000"}',
  );
  assert.throws(() =>
    sql(
      "INSERT INTO remcod_runtime.events VALUES (" +
        identity +
        ", 1, " +
        event +
        ", '{}');",
    ),
  );
  assert.throws(() =>
    sql(
      "INSERT INTO remcod_runtime.events VALUES (" +
        "'\\x7800', " +
        runtime +
        ", " +
        session +
        ", 1, " +
        event +
        ", '{}');",
    ),
  );
  assert.throws(() =>
    sql(
      "INSERT INTO remcod_runtime.idempotency VALUES (" +
        scope +
        ", '\\x6100', '\\x6200', '\\x6300', 'completed', NULL);",
    ),
  );
  sql(
    "INSERT INTO remcod_runtime.idempotency VALUES (" +
      scope +
      ", '\\x6100', '\\x6200', '\\x6300', 'completed', 'null');",
  );
  assert.equal(
    sql("SELECT value IS NULL FROM remcod_runtime.idempotency;"),
    "f",
  );

  const plan = sql(
    "SET enable_seqscan = off; EXPLAIN (COSTS OFF) " +
      "SELECT record FROM remcod_runtime.events WHERE tenant_id = " +
      tenant +
      " AND runtime_id = " +
      runtime +
      " AND session_id = " +
      session +
      " AND cursor > 0 ORDER BY cursor LIMIT 10;",
  );
  assert.match(plan, /events_pkey/);

  sql(
    "UPDATE remcod_runtime.schema_migrations SET checksum = repeat('0',64)" +
      " WHERE version = 1;",
  );
  assert.throws(() => migration(migrations));
  assert.throws(() => migration(migrations, "check"));
  sql(
    "UPDATE remcod_runtime.schema_migrations SET checksum = '" +
      migrations[0].checksum +
      "' WHERE version = 1;",
  );
  sql(
    "INSERT INTO remcod_runtime.schema_migrations (version, filename, checksum)" +
      " VALUES (9999, 'future.sql', repeat('0',64));",
  );
  assert.throws(() => migration(migrations));
  assert.throws(() => migration(migrations, "check"));
  sql("DELETE FROM remcod_runtime.schema_migrations WHERE version = 9999;");
  migration(migrations, "check");

  // Force container replacement without deleting the named data volume.
  compose(["down"]);
  compose(["up", "-d", "--wait"]);
  migration(migrations, "check");
  assert.equal(sql("SELECT count(*) FROM remcod_runtime.events;"), "1");

  const dump = compose([
    "exec",
    "-T",
    "postgres",
    "pg_dump",
    "-U",
    "runtime_test",
    "-d",
    "runtime_test",
    "--no-owner",
    "--no-privileges",
  ]);
  sql("CREATE DATABASE restored;");
  sql(dump, "restored");
  assert.equal(
    sql("SELECT count(*) FROM remcod_runtime.events;", "restored"),
    "1",
  );
  assert.equal(
    sql("SELECT count(*) FROM remcod_runtime.schema_migrations;", "restored"),
    String(migrations.length),
  );
  console.log(
    "PostgreSQL migration, isolation, persistence and restore checks passed",
  );

  nodeIntegration([
    join(root, "node_modules/vitest/vitest.mjs"),
    "run",
    "packages/store-postgres/tests/store.integration.test.ts",
    "--testTimeout",
    "60000",
  ]);
  const reconnect = join(root, "packages/store-postgres/tests/reconnect.mjs");
  nodeIntegration([reconnect, "write"]);
  compose(["down"]);
  compose(["up", "-d", "--wait"]);
  nodeIntegration([reconnect, "read"]);
} finally {
  compose(["down", "--volumes", "--remove-orphans"]);
}
