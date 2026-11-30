import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildMigrationScript,
  loadMigrations,
  psqlInvocation,
} from "../scripts/postgres.mjs";

test("migration history is contiguous and content-addressed", () => {
  const migrations = loadMigrations();
  assert.ok(migrations.length >= 2);
  for (const [index, item] of migrations.entries()) {
    assert.equal(item.version, index + 1);
    assert.equal(
      item.checksum,
      createHash("sha256").update(item.sql).digest("hex"),
    );
  }
  const script = buildMigrationScript(migrations, "migrate");
  assert.match(script, /^BEGIN;/);
  assert.match(script, /pg_advisory_xact_lock/);
  assert.match(script, /\\if :apply_migration/);
  assert.match(script, /COMMIT;\n$/);
  assert.throws(() => {
    buildMigrationScript(
      [{ ...migrations[0], checksum: "0".repeat(64) }],
      "migrate",
    );
  });
});

test("check never creates or migrates and rejects missing versions", () => {
  const script = buildMigrationScript(loadMigrations(), "check");
  assert.match(script, /^BEGIN READ ONLY;/);
  assert.match(script, /schema upgrade required/);
  assert.doesNotMatch(script, /CREATE TABLE|INSERT INTO|\\if/);
  assert.throws(() => buildMigrationScript([], "check"));
});

test("migration loader rejects gaps and normalizes line endings", () => {
  const directory = mkdtempSync(join(tmpdir(), "remcod-migrations-"));
  try {
    const first = join(directory, "0001_initial.sql");
    writeFileSync(first, "SELECT 1;\r\n");
    const checksum = loadMigrations(directory)[0].checksum;
    writeFileSync(first, "SELECT 1;\n");
    assert.equal(loadMigrations(directory)[0].checksum, checksum);
    writeFileSync(join(directory, "0003_gap.sql"), "SELECT 3;\n");
    assert.throws(() => loadMigrations(directory), /contiguous/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("psql runs without startup files or prompting for credentials", () => {
  const local = psqlInvocation(false);
  assert.equal(local.command, "psql");
  assert.ok(local.args.includes("-X"));
  assert.ok(local.args.includes("-w"));
  assert.ok(local.args.includes("ON_ERROR_STOP=1"));
  const compose = psqlInvocation(true);
  assert.equal(compose.command, "docker");
  assert.ok(compose.args.includes("-T"));
  assert.ok(compose.args.includes("-f"));
});
