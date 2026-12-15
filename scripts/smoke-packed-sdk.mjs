import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadMigrations } from "./postgres.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const pnpm = process.env.npm_execpath;
assert.ok(pnpm, "Use pnpm smoke:packed-sdk");
const consumer = await mkdtemp(path.join(tmpdir(), "remcod-consumer-"));

function run(args, cwd = consumer) {
  return execFileSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
  });
}

try {
  const packed = JSON.parse(
    run(
      [
        pnpm,
        "--filter-prod",
        "@remcod/sdk...",
        "--filter-prod",
        "@remcod/store-postgres...",
        "pack",
        "--json",
        "--pack-destination",
        consumer,
      ],
      root,
    ),
  );
  // Frozen workspace installs don't guarantee cached registry metadata.
  // Copy (do not link) the only production dependency outside this graph.
  const zod = path.join(root, "node_modules/zod");
  const { version } = JSON.parse(
    await readFile(path.join(zod, "package.json"), "utf8"),
  );
  await cp(zod, path.join(consumer, "zod"), {
    recursive: true,
    dereference: true,
  });
  const overrides = { [`zod@${version}`]: "file:./zod" };
  const migrations = loadMigrations();
  const storeName = "@remcod/store-postgres";
  for (const { name, version, filename, files } of packed) {
    assert.match(name, /^@remcod\/[a-z0-9-]+$/);
    const paths = new Set(files.map((entry) => entry.path));
    for (const required of [
      "dist/index.js",
      "dist/index.d.ts",
      "LICENSE",
      "NOTICE",
      "README.md",
      "package.json",
    ]) {
      assert.ok(paths.has(required), `${name} tarball missing ${required}`);
    }
    for (const file of paths) {
      if (
        name === storeName &&
        migrations.some((m) => file === "migrations/" + m.name)
      ) {
        continue;
      }
      assert.match(
        file,
        /^(?:LICENSE|NOTICE|README\.md|package\.json|dist\/(?:[\w-]+\/)*[\w-]+\.(?:js|d\.ts))$/,
        `Unexpected file in ${name}: ${file}`,
      );
    }
    overrides[`${name}@${version}`] = "file:" + path.basename(filename);
  }

  const sdk = packed.find(({ name }) => name === "@remcod/sdk");
  assert.ok(sdk, "SDK tarball missing");
  await writeFile(
    path.join(consumer, "pnpm-workspace.yaml"),
    JSON.stringify({ overrides }),
  );
  async function install(dependencies) {
    await writeFile(
      path.join(consumer, "package.json"),
      JSON.stringify({ private: true, type: "module", dependencies }),
    );
    run([
      pnpm,
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-frozen-lockfile",
    ]);
  }
  // The basic quickstart must work before adding optional storage.
  await install({ "@remcod/sdk": sdk.version });

  for (const file of ["index.ts", "run.ts"]) {
    await copyFile(
      path.join(root, "examples/basic-agent/src", file),
      path.join(consumer, file),
    );
  }
  run([
    path.join(root, "node_modules/typescript/bin/tsc"),
    "--strict",
    "--target",
    "ES2024",
    "--module",
    "NodeNext",
    "run.ts",
  ]);
  assert.equal(run(["run.js"]).trim(), '{"answer":42}');
  run([
    "--input-type=module",
    "--eval",
    `
    import assert from "node:assert/strict";
    import { runBasicAgent } from "./index.js";
    const result = await runBasicAgent();
    assert.equal(result.modelRequestCount, 2);
    assert.ok(result.secondRequestMessages.some(message =>
      message.role === "tool" && message.toolCallId === "call-add" && message.content === 42
    ));
    assert.equal(result.eventTypes.at(-1), "session.completed");
    await assert.rejects(import("@remcod/sdk/dist/index.js"), {
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED"
    });
  `,
  ]);
  const store = packed.find(({ name }) => name === storeName);
  assert.ok(store, "PostgreSQL store tarball missing");
  await install({ "@remcod/sdk": sdk.version, [storeName]: store.version });
  assert.deepEqual(
    loadMigrations(
      path.join(consumer, "node_modules", storeName, "migrations"),
    ),
    migrations,
  );
  // Check the installed adapter's public boundary without touching any DB.
  run([
    "--input-type=module",
    "--eval",
    `
    import assert from "node:assert/strict";
    import { createPostgresRuntimeStore } from "@remcod/store-postgres";
    await assert.rejects(createPostgresRuntimeStore({
      tenantId: "fixture", runtimeId: "offline", migrations: [],
      pool: { connect() { assert.fail("Unexpected database connection"); } }
    }), { code: "POSTGRES_SCHEMA_INCOMPATIBLE" });
    `,
  ]);
  // Do not expose transitive packages to the quickstart or store probes above.
  // Inspect the installed artifacts, not just the source workspace or file list.
  await install(
    Object.fromEntries(packed.map(({ name, version }) => [name, version])),
  );
  const project = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  for (const { name, version } of packed) {
    const installed = path.join(consumer, "node_modules", name);
    const source = "packages/" + name.slice("@remcod/".length);
    const manifest = JSON.parse(
      await readFile(path.join(installed, "package.json"), "utf8"),
    );
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
    assert.equal(manifest.private, true, name + " is not private");
    assert.equal(manifest.license, project.license, name + " license mismatch");
    assert.deepEqual(
      manifest.repository,
      { ...project.repository, directory: source },
      name + " repository mismatch",
    );
    for (const file of ["LICENSE", "NOTICE", "README.md"]) {
      const expected = await readFile(
        path.join(root, file === "README.md" ? source : "", file),
      );
      const actual = await readFile(path.join(installed, file));
      assert.ok(
        actual.equals(expected),
        name + " differs from source: " + file,
      );
    }
  }
  console.log(
    `packed SDK smoke passed (${packed.length} tarballs with metadata and notices, external tool result 42, ${migrations.length} verified migrations)`,
  );
} finally {
  await rm(consumer, { recursive: true, force: true });
}
