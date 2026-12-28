import { createHash } from "node:crypto";
import {
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  link,
  rename,
  rm,
  chmod,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createWorkspaceTools } from "./index.mjs";

const roots = [];
const context = (overrides = {}) => ({
  signal: new AbortController().signal,
  sessionId: "session-a",
  turnId: "turn",
  stepId: "step",
  toolCallId: "call",
  idempotencyKey: "session-a:turn:call",
  ...overrides,
});
const hash = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(options = {}) {
  const parent = await mkdtemp(join(tmpdir(), "workspace-tools-"));
  roots.push(parent);
  const root = join(parent, "repo");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "other"));
  await writeFile(join(root, "src", "app.ts"), "alpha\nbeta alpha\n");
  await writeFile(join(root, "other", "private.txt"), "not in scope");
  await writeFile(join(parent, "external.txt"), "external");
  const tools = await createWorkspaceTools({
    root,
    sessionId: "session-a",
    readPaths: ["src"],
    writePaths: ["src"],
    authorize: () => true,
    ...options,
  });
  const call = (name, args, ctx = context()) =>
    tools.find((tool) => tool.name === name).execute(args, ctx);
  return { parent, root, tools, call };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("workspace coding tools", () => {
  it("lists readable regular paths, reads lines with exact revision and searches literals", async () => {
    const { call } = await fixture();
    const listed = await call("workspace_list", { path: "src" });
    expect(listed).toMatchObject({
      files: [{ path: "src/app.ts", size: 17 }],
      truncated: false,
    });
    const read = await call("workspace_read", {
      path: "src/app.ts",
      startLine: 2,
      endLine: 2,
    });
    expect(read).toEqual({
      path: "src/app.ts",
      sha256: hash("alpha\nbeta alpha\n"),
      content: "beta alpha\n",
      startLine: 2,
      endLine: 2,
      totalLines: 2,
      truncated: false,
    });
    const result = await call("workspace_search", {
      path: "src",
      query: "alpha",
    });
    expect(result.matches).toMatchObject([
      { path: "src/app.ts", line: 1, column: 1 },
      { path: "src/app.ts", line: 2, column: 6 },
    ]);
    expect(
      (await call("workspace_search", { path: "src", query: ".*" })).matches,
    ).toEqual([]);
  });

  it("rejects traversal, absolute paths, disguised separators, extra input and cross-session access", async () => {
    const { call } = await fixture();
    for (const path of [
      "../external.txt",
      "/etc/passwd",
      "src/../other/private.txt",
      "src\\app.ts",
      "src//app.ts",
      "src/./app.ts",
      "C:/file",
      "src/%2e%2e/app.ts",
      "src/\0bad",
      "other/private.txt",
    ]) {
      await expect(call("workspace_read", { path })).rejects.toMatchObject({
        retryable: false,
      });
    }
    await expect(
      call("workspace_read", { path: "src/app.ts", root: "." }),
    ).rejects.toMatchObject({ code: "TOOL_INPUT_INVALID" });
    await expect(
      call(
        "workspace_read",
        { path: "src/app.ts" },
        context({ sessionId: "other-session" }),
      ),
    ).rejects.toMatchObject({ code: "WORKSPACE_DENIED" });
    await expect(call("workspace_list", { path: "." })).rejects.toMatchObject({
      code: "WORKSPACE_DENIED",
    });
  });

  it("does not follow symlink files/directories, hardlinks or protected control paths", async () => {
    const { parent, root, call } = await fixture();
    await symlink(join(parent, "external.txt"), join(root, "src", "alias.txt"));
    await symlink(parent, join(root, "src", "outside"));
    await link(join(parent, "external.txt"), join(root, "src", "hard.txt"));
    await mkdir(join(root, "src", ".git"));
    await writeFile(join(root, "src", ".git", "config"), "protected");
    await writeFile(join(root, "src", ".env.local"), "protected");
    for (const path of [
      "src/alias.txt",
      "src/outside/external.txt",
      "src/hard.txt",
      "src/.git/config",
      "src/.env.local",
    ]) {
      await expect(call("workspace_read", { path })).rejects.toMatchObject({
        retryable: false,
      });
      await expect(
        call("workspace_write", {
          path,
          expectedSha256: hash("external"),
          content: "changed",
        }),
      ).rejects.toMatchObject({ retryable: false });
    }
    expect(
      (await call("workspace_list", { path: "src" })).files.map(
        (file) => file.path,
      ),
    ).toEqual(["src/app.ts"]);
    expect(
      (await call("workspace_search", { path: "src", query: "external" }))
        .matches,
    ).toEqual([]);
    expect(await readFile(join(parent, "external.txt"), "utf8")).toBe(
      "external",
    );
  });

  it("annotates read/write risk and creates/updates with expected hashes without overwriting on conflict", async () => {
    const { root, tools, call } = await fixture();
    expect(tools.map((tool) => [tool.name, tool.risk])).toEqual([
      ["workspace_list", "read"],
      ["workspace_read", "read"],
      ["workspace_search", "read"],
      ["workspace_write", "write"],
      ["workspace_patch", "write"],
    ]);
    expect(
      await call("workspace_write", {
        path: "src/new.ts",
        expectedSha256: null,
        content: "new\n",
      }),
    ).toEqual({
      path: "src/new.ts",
      sha256: hash("new\n"),
      bytes: 4,
      created: true,
    });
    await expect(
      call("workspace_write", {
        path: "src/new.ts",
        expectedSha256: null,
        content: "overwrite",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    await expect(
      call("workspace_write", {
        path: "src/new.ts",
        expectedSha256: hash("old"),
        content: "overwrite",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    await chmod(join(root, "src", "new.ts"), 0o750);
    expect(
      await call("workspace_write", {
        path: "src/new.ts",
        expectedSha256: hash("new\n"),
        content: "updated",
      }),
    ).toMatchObject({ created: false, sha256: hash("updated") });
    expect(await readFile(join(root, "src", "new.ts"), "utf8")).toBe("updated");
    expect((await stat(join(root, "src", "new.ts"))).mode & 0o777).toBe(0o750);
  });

  it("applies unique exact replacements atomically; ambiguous, missing and stale patches do not change a file", async () => {
    const { root, call } = await fixture();
    const old = "alpha\nbeta alpha\n";
    for (const edits of [
      [{ before: "alpha", after: "X" }],
      [{ before: "missing", after: "X" }],
      [
        { before: "beta alpha", after: "X" },
        { before: "alpha\nbeta", after: "Y" },
      ],
    ]) {
      await expect(
        call("workspace_patch", {
          path: "src/app.ts",
          expectedSha256: hash(old),
          edits,
        }),
      ).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
      expect(await readFile(join(root, "src", "app.ts"), "utf8")).toBe(old);
    }
    const result = await call("workspace_patch", {
      path: "src/app.ts",
      expectedSha256: hash(old),
      edits: [{ before: "beta alpha", after: "gamma" }],
    });
    expect(result.sha256).toBe(hash("alpha\ngamma\n"));
    expect(await readFile(join(root, "src", "app.ts"), "utf8")).toBe(
      "alpha\ngamma\n",
    );
    await expect(
      call("workspace_patch", {
        path: "src/app.ts",
        expectedSha256: hash(old),
        edits: [{ before: "gamma", after: "bad" }],
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    await expect(
      call("workspace_patch", {
        path: "src/app.ts",
        expectedSha256: hash("alpha\ngamma\n"),
        edits: [
          { before: "gamma", after: "two" },
          { before: "alpha", after: "one" },
        ],
      }),
    ).resolves.toMatchObject({ sha256: hash("one\ntwo\n") });
  });

  it("binds grants at creation, checks authorization immediately before commit and suppresses writes after revoke", async () => {
    let permitCommit = false;
    const grants = ["src"];
    const { root, call } = await fixture({
      readPaths: grants,
      authorize: (request) => request.phase !== "commit" || permitCommit,
    });
    grants.push("other");
    await expect(
      call("workspace_read", { path: "other/private.txt" }),
    ).rejects.toMatchObject({ code: "WORKSPACE_DENIED" });
    await expect(
      call("workspace_write", {
        path: "src/app.ts",
        expectedSha256: hash("alpha\nbeta alpha\n"),
        content: "blocked",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_DENIED" });
    expect(await readFile(join(root, "src", "app.ts"), "utf8")).toBe(
      "alpha\nbeta alpha\n",
    );
    permitCommit = true;
    await expect(
      call("workspace_write", {
        path: "src/new.ts",
        expectedSha256: null,
        content: "allowed",
      }),
    ).resolves.toMatchObject({ created: true });
    const readOnly = await fixture({ writePaths: [] });
    expect(readOnly.tools.map((tool) => tool.risk)).toEqual([
      "read",
      "read",
      "read",
    ]);
  });

  it("rechecks parent identity and source revision after commit-time authorization", async () => {
    let sourceRoot, parent;
    const directorySwap = await fixture({
      authorize: (request) => {
        if (request.phase === "commit") {
          renameSync(join(sourceRoot, "src"), join(parent, "moved"));
          symlinkSync(join(parent, "moved"), join(sourceRoot, "src"));
        }
        return true;
      },
    });
    sourceRoot = directorySwap.root;
    parent = directorySwap.parent;
    await expect(
      directorySwap.call("workspace_write", {
        path: "src/app.ts",
        expectedSha256: hash("alpha\nbeta alpha\n"),
        content: "blocked",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    expect(await readFile(join(parent, "moved", "app.ts"), "utf8")).toBe(
      "alpha\nbeta alpha\n",
    );

    let targetPath;
    const fileSwap = await fixture({
      authorize: (request) => {
        if (request.phase === "commit")
          writeFileSync(targetPath, "external edit");
        return true;
      },
    });
    targetPath = join(fileSwap.root, "src", "app.ts");
    await expect(
      fileSwap.call("workspace_write", {
        path: "src/app.ts",
        expectedSha256: hash("alpha\nbeta alpha\n"),
        content: "blocked",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    expect(await readFile(targetPath, "utf8")).toBe("external edit");
  });

  it.each([
    ["create", "content"],
    ["create", "symlink"],
    ["replace", "content"],
    ["replace", "symlink"],
  ])(
    "rejects %s when staged %s changes during commit authorization",
    async (kind, substitution) => {
      let sourceRoot, external, tempPath;
      const { parent, root, call } = await fixture({
        authorize: (request) => {
          if (request.phase === "commit") {
            const stage = readdirSync(join(sourceRoot, "src")).find((name) =>
              name.startsWith(".remcod-workspace-tmp-"),
            );
            tempPath = join(sourceRoot, "src", stage);
            if (substitution === "content") {
              writeFileSync(tempPath, "NOT approved");
            } else {
              unlinkSync(tempPath);
              symlinkSync(external, tempPath);
            }
          }
          return true;
        },
      });
      sourceRoot = root;
      external = join(parent, "external.txt");
      const target = kind === "create" ? "src/new.txt" : "src/app.ts";
      await expect(
        call("workspace_write", {
          path: target,
          expectedSha256:
            kind === "create" ? null : hash("alpha\nbeta alpha\n"),
          content: "approved",
        }),
      ).rejects.toMatchObject({ retryable: false });
      if (kind === "create") {
        await expect(
          readFile(join(root, target), "utf8"),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(await readFile(join(root, target), "utf8")).toBe(
          "alpha\nbeta alpha\n",
        );
      }
      expect(await readFile(external, "utf8")).toBe("external");
      if (substitution === "content") {
        await expect(readFile(tempPath, "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      } else {
        // The untrusted replacement isn't our staged inode; never delete it.
        expect(await readFile(tempPath, "utf8")).toBe("external");
      }
    },
  );

  it("preserves byte revision for BOM and CRLF, and requires write grants to narrow read grants", async () => {
    const { root, call } = await fixture();
    const source = "\ufeffone\r\ntwo\r\n";
    await writeFile(join(root, "src", "crlf.txt"), source);
    await expect(
      call("workspace_read", { path: "src/crlf.txt" }),
    ).resolves.toMatchObject({
      content: source,
      sha256: hash(source),
      totalLines: 2,
    });
    await expect(
      call("workspace_patch", {
        path: "src/crlf.txt",
        expectedSha256: hash(source),
        edits: [{ before: "two", after: "three" }],
      }),
    ).resolves.toMatchObject({ sha256: hash("\ufeffone\r\nthree\r\n") });
    await expect(
      createWorkspaceTools({
        root,
        sessionId: "session-a",
        readPaths: ["src"],
        writePaths: ["."],
        authorize: () => true,
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_DENIED" });
  });

  it("bounds returned data and rejects non-text or too-large targets", async () => {
    const { root, call } = await fixture();
    await writeFile(join(root, "src", "long.txt"), "x".repeat(90_000));
    await writeFile(join(root, "src", "huge.txt"), "x".repeat(270_000));
    await writeFile(join(root, "src", "binary.txt"), Buffer.from([255, 0, 1]));
    for (const path of ["src/huge.txt", "src/binary.txt"]) {
      await expect(call("workspace_read", { path })).rejects.toMatchObject({
        code: "WORKSPACE_UNSUPPORTED",
      });
    }
    const long = await call("workspace_read", { path: "src/long.txt" });
    expect(long.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(32768);
    expect(
      (await call("workspace_search", { path: "src", query: "x", limit: 1 }))
        .matches,
    ).toHaveLength(1);
    expect(
      (await call("workspace_list", { path: "src", limit: 1 })).truncated,
    ).toBe(true);
    await expect(
      call("workspace_write", {
        path: "src/big.txt",
        expectedSha256: null,
        content: "ж".repeat(140_000),
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_UNSUPPORTED" });
  });

  it("serializes concurrent edits, rejects a replaced root, and respects cancellation", async () => {
    const { parent, root, call } = await fixture();
    const oldHash = hash("alpha\nbeta alpha\n");
    const results = await Promise.allSettled([
      call("workspace_write", {
        path: "src/app.ts",
        expectedSha256: oldHash,
        content: "one",
      }),
      call("workspace_write", {
        path: "src/app.ts",
        expectedSha256: oldHash,
        content: "two",
      }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const signal = AbortSignal.abort(new Error("cancelled"));
    await expect(
      call(
        "workspace_write",
        { path: "src/aborted", expectedSha256: null, content: "none" },
        context({ signal }),
      ),
    ).rejects.toThrow("cancelled");
    await rename(root, join(parent, "old"));
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "app.ts"), "replacement root");
    await expect(
      call("workspace_read", { path: "src/app.ts" }),
    ).rejects.toMatchObject({ code: "WORKSPACE_DENIED" });
  });
});
