import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import process from "node:process";

import { createPostgresRuntimeStore } from "@remcod/store-postgres";

import { loadMigrations } from "../../../scripts/postgres.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));

// Test-only: a fresh psql/libpq connection per checkout, using the existing
// disposable Compose project. No production driver, database or credentials.
function requireIsolatedProject() {
  const name = process.env.REMCOD_TEST_POSTGRES_COMPOSE;
  if (
    !/^remcod-test-[0-9a-f]{12}$/.test(name ?? "") ||
    name !== process.env.COMPOSE_PROJECT_NAME ||
    process.env.POSTGRES_DB !== "runtime_test" ||
    process.env.POSTGRES_USER !== "runtime_test"
  ) {
    throw new Error("Expected an isolated PostgreSQL integration project");
  }
}

// psql's single-quoted meta-command arguments accept C-style hex escapes.
// Encode each byte, including quotes/backslashes; never interpolate SQL.
function bindArgument(value) {
  if (
    typeof value !== "string" &&
    !(typeof value === "number" && Number.isSafeInteger(value))
  ) {
    throw new TypeError("Unsupported integration parameter");
  }
  const bytes = Buffer.from(String(value), "utf8");
  if (bytes.includes(0)) throw new TypeError("Unexpected NUL parameter");
  const escaped = [...bytes]
    .map((byte) => "\\x" + byte.toString(16).padStart(2, "0"))
    .join("");
  return "'" + escaped + "'";
}

function csvRows(output, nullMarker) {
  if (output === "") return [];
  const records = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < output.length; index += 1) {
    const char = output[index];
    if (quoted) {
      if (char === '"' && output[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      if (field !== "") throw new Error("Invalid PostgreSQL CSV field");
      quoted = true;
    } else if (char === "," || char === "\n") {
      row.push(field);
      field = "";
      if (char === "\n") {
        records.push(row);
        row = [];
      }
    } else {
      field += char;
    }
  }
  if (quoted || field !== "" || row.length !== 0) {
    throw new Error("Incomplete PostgreSQL CSV response");
  }
  const [header, ...data] = records;
  return data.map((record) => {
    if (record.length !== header.length) {
      throw new Error("Invalid PostgreSQL CSV row");
    }
    return Object.fromEntries(
      record.map((value, index) => [
        header[index],
        value === nullMarker ? null : value,
      ]),
    );
  });
}

function connect() {
  requireIsolatedProject();
  const nullMarker = "null_" + randomBytes(16).toString("hex");
  const child = spawn(
    "docker",
    [
      "compose",
      "exec",
      "-T",
      "-e",
      "PGOPTIONS=-c statement_timeout=15000 -c lock_timeout=15000 -c idle_in_transaction_session_timeout=30000",
      "postgres",
      "psql",
      "-U",
      "runtime_test",
      "-d",
      "runtime_test",
      "-X",
      "-w",
      "-q",
      "--csv",
      "-P",
      "null=" + nullMarker,
      "-v",
      "ON_ERROR_STOP=0",
      "-v",
      "ON_ERROR_ROLLBACK=off",
      "-v",
      "VERBOSITY=sqlstate",
      "-f",
      "-",
    ],
    { cwd: root, env: process.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let active;
  let closed = false;

  function fail(error) {
    if (active) {
      const current = active;
      active = undefined;
      clearTimeout(current.timeout);
      current.reject(error);
    }
  }

  child.on("error", () => {
    closed = true;
    fail(new Error("Isolated psql launch failed"));
  });
  child.stdin.on("error", () => {
    closed = true;
    fail(new Error("Isolated psql input failed"));
  });
  child.on("close", () => {
    closed = true;
    fail(new Error("Isolated psql closed before query completion"));
  });
  lines.on("line", (line) => {
    if (!active) return;
    if (line.startsWith(active.marker + " ")) {
      const current = active;
      active = undefined;
      clearTimeout(current.timeout);
      const state = line.slice(current.marker.length + 1);
      if (state !== "00000") {
        const message = "Isolated PostgreSQL query failed: " + state;
        current.reject(new Error(message));
        return;
      }
      try {
        current.resolve({ rows: csvRows(current.output, nullMarker) });
      } catch (error) {
        current.reject(error);
      }
    } else {
      active.output += line + "\n";
      if (active.output.length > 16 * 1024 * 1024) {
        closed = true;
        fail(new Error("Isolated psql response exceeds limit"));
        child.kill();
      }
    }
  });

  return {
    async query(statement, parameters = []) {
      if (closed || active) throw new Error("Invalid psql connection state");
      // The store supplies fixed statements and separate bind parameters.
      const bind = parameters.map(bindArgument).join(" ");
      const marker = "done_" + randomBytes(16).toString("hex");
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          closed = true;
          fail(new Error("Isolated psql query timed out"));
          child.kill();
        }, 20_000);
        active = { marker, timeout, resolve, reject, output: "" };
        child.stdin.write(
          statement +
            "\n\\bind " +
            bind +
            "\n\\g\n\\echo " +
            marker +
            " :SQLSTATE\n",
        );
      });
    },
    release(discard) {
      closed = true;
      fail(new Error("Isolated psql connection released"));
      if (!child.stdin.destroyed) child.stdin.end();
      if (discard) child.kill();
    },
  };
}

export function createTestPool() {
  requireIsolatedProject();
  return { connect: async () => connect() };
}

export function testScope() {
  return "fixture-" + randomBytes(12).toString("hex");
}

export function openTestStore(
  tenantId = testScope(),
  runtimeId = "runtime",
  pool = createTestPool(),
) {
  return createPostgresRuntimeStore({
    pool,
    tenantId,
    runtimeId,
    migrations: loadMigrations(),
  });
}

export async function testSql(statement, parameters = []) {
  const client = await createTestPool().connect();
  try {
    return await client.query(statement, parameters);
  } finally {
    client.release(false);
  }
}
