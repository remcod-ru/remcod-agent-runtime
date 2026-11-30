import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";

const root = fileURLToPath(new URL("../", import.meta.url));
const defaultDirectory = join(root, "packages/store-postgres/migrations");
const migrationName = /^(\d{4})_[a-z0-9_]+\.sql$/;

export function loadMigrations(directory = defaultDirectory) {
  const names = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  if (names.length === 0) throw new Error("No PostgreSQL migrations found");
  return names.map((name, index) => {
    const match = migrationName.exec(name);
    const version = index + 1;
    if (!match || Number(match[1]) !== version) {
      throw new Error("Migration versions must form a contiguous sequence");
    }
    const sql = readFileSync(join(directory, name), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    if (!sql.trim()) throw new Error("Empty migration");
    const checksum = createHash("sha256").update(sql).digest("hex");
    return { version, name, sql, checksum };
  });
}

const ledger = "remcod_runtime.schema_migrations";

export function buildMigrationScript(migrations, mode) {
  if (mode !== "migrate" && mode !== "check") {
    throw new Error("Expected migrate or check");
  }
  if (migrations.length === 0) throw new Error("Empty migration manifest");
  for (const [index, item] of migrations.entries()) {
    if (
      item.version !== index + 1 ||
      Number(migrationName.exec(item.name)?.[1]) !== item.version ||
      !/^[a-f0-9]{64}$/.test(item.checksum) ||
      createHash("sha256").update(item.sql).digest("hex") !== item.checksum
    ) {
      throw new Error("Invalid migration manifest");
    }
  }

  const known = migrations.map(
    ({ version, name, checksum }) =>
      "(version = " +
      version +
      " AND filename = '" +
      name +
      "' AND checksum = '" +
      checksum +
      "')",
  );
  const sql = [
    mode === "check" ? "BEGIN READ ONLY;" : "BEGIN;",
    "SET LOCAL search_path = pg_catalog;",
    "SET LOCAL lock_timeout = '30s';",
    "SET LOCAL statement_timeout = '120s';",
    "SELECT pg_advisory_xact_lock(724195, 2002);",
  ];
  if (mode === "migrate") {
    sql.push(
      "CREATE SCHEMA IF NOT EXISTS remcod_runtime;",
      "CREATE TABLE IF NOT EXISTS " +
        ledger +
        " (" +
        "version integer PRIMARY KEY CHECK (version > 0)," +
        "filename text NOT NULL UNIQUE," +
        "checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$')," +
        "applied_at timestamptz NOT NULL DEFAULT clock_timestamp());",
    );
  }
  sql.push(
    "DO $guard$ BEGIN",
    "IF EXISTS (SELECT 1 FROM " +
      ledger +
      " WHERE NOT (" +
      known.join(" OR ") +
      ")) OR " +
      "(SELECT count(*) <> COALESCE(max(version), 0) FROM " +
      ledger +
      ")",
    "THEN RAISE EXCEPTION 'Incompatible PostgreSQL migration history'; END IF;",
    "END $guard$;",
  );
  if (mode === "migrate") {
    for (const { version, name, checksum, sql: body } of migrations) {
      sql.push(
        "SELECT NOT EXISTS (SELECT 1 FROM " +
          ledger +
          " WHERE version = " +
          version +
          ") AS apply_migration \\gset",
        "\\if :apply_migration",
        body,
        "INSERT INTO " +
          ledger +
          " (version, filename, checksum) VALUES (" +
          version +
          ", '" +
          name +
          "', '" +
          checksum +
          "');",
        "\\endif",
      );
    }
  }
  sql.push(
    "DO $guard$ BEGIN",
    "IF (SELECT count(*) FROM " +
      ledger +
      ") <> " +
      migrations.length +
      " THEN RAISE EXCEPTION 'PostgreSQL schema upgrade required'; END IF;",
    "END $guard$;",
    "COMMIT;",
  );
  return sql.join("\n") + "\n";
}

export function psqlInvocation(compose) {
  const options = ["-X", "-w", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"];
  if (!compose) return { command: "psql", args: options };
  return {
    command: "docker",
    args: [
      "compose",
      "exec",
      "-T",
      "postgres",
      "sh",
      "-c",
      'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"',
      "psql",
      ...options,
    ],
  };
}

export function executeSql(sql, { compose = false, env = process.env } = {}) {
  const { command, args } = psqlInvocation(compose);
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    input: sql,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    // Do not echo connection URLs, server details, or arbitrary SQL payloads.
    throw new Error("PostgreSQL command failed; check connectivity and schema");
  }
}

function main(args) {
  const [mode, ...flags] = args;
  if (
    (mode !== "migrate" && mode !== "check") ||
    flags.length > 1 ||
    (flags.length === 1 && flags[0] !== "--compose")
  ) {
    throw new Error(
      "Usage: node scripts/postgres.mjs migrate|check [--compose]",
    );
  }
  const migrations = loadMigrations();
  executeSql(buildMigrationScript(migrations, mode), {
    compose: flags[0] === "--compose",
  });
  console.log("PostgreSQL schema verified at version " + migrations.length);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
