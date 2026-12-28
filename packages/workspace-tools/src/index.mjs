import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { TextDecoder } from "node:util";

import { defineTool } from "@remcod/tools";
import { z } from "zod";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const MAX_DEPTH = 16;
const MAX_PATH = 512;
const TEMP_PREFIX = ".remcod-workspace-tmp-";
const activeMutations = new Set();
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export class WorkspaceToolError extends Error {
  retryable = false;

  constructor(code) {
    super(code);
    this.name = "WorkspaceToolError";
    this.code = code;
  }
}

function fail(code) {
  throw new WorkspaceToolError(code);
}

function safeSegment(segment) {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.includes("\\") ||
    segment.includes(":") ||
    segment.includes("%") ||
    /[\u0000-\u001f\u007f]/u.test(segment) ||
    !segment.isWellFormed() ||
    Buffer.byteLength(segment) > 255
  )
    return false;
  const lower = segment.toLowerCase();
  return !(
    lower === ".git" ||
    lower === ".gitmodules" ||
    lower === ".ssh" ||
    lower === ".aws" ||
    lower === ".npmrc" ||
    lower === ".netrc" ||
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === "node_modules" ||
    lower.startsWith(TEMP_PREFIX)
  );
}

function validatePath(value, allowRoot = false) {
  if (allowRoot && value === ".") return value;
  if (
    typeof value !== "string" ||
    value.length > MAX_PATH ||
    Buffer.byteLength(value) > MAX_PATH ||
    value.split("/").length > MAX_DEPTH ||
    !value.split("/").every(safeSegment)
  )
    fail("WORKSPACE_DENIED");
  return value;
}

function covers(grant, target) {
  return grant === "." || grant === target || target.startsWith(grant + "/");
}

function captureGrants(values) {
  if (!Array.isArray(values) || values.length > 128) fail("WORKSPACE_DENIED");
  return Object.freeze(values.map((value) => validatePath(value, true)));
}

function identity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function assertDirectory(stats, rootStats) {
  if (!stats.isDirectory() || stats.dev !== rootStats.dev)
    fail("WORKSPACE_DENIED");
}

function assertFile(stats, rootStats) {
  if (!stats.isFile() || stats.nlink !== 1n || stats.dev !== rootStats.dev) {
    fail("WORKSPACE_DENIED");
  }
}

function anchored(handle, name = "") {
  return "/proc/self/fd/" + handle.fd + (name ? "/" + name : "");
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function bytes(value) {
  if (!value.isWellFormed() || value.includes("\0"))
    fail("WORKSPACE_UNSUPPORTED");
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length > MAX_FILE_BYTES) fail("WORKSPACE_UNSUPPORTED");
  return buffer;
}

function decode(buffer) {
  try {
    const result = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(buffer);
    if (result.includes("\0")) fail("WORKSPACE_UNSUPPORTED");
    return result;
  } catch {
    fail("WORKSPACE_UNSUPPORTED");
  }
}

function linesOf(content) {
  const lines = content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  return lines;
}

function responseFits(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_RESPONSE_BYTES;
}

function safeError(error, signal) {
  if (signal?.aborted) throw signal.reason;
  if (error instanceof WorkspaceToolError) throw error;
  if (error?.code === "ENOENT") fail("WORKSPACE_NOT_FOUND");
  if (["ELOOP", "ENOTDIR", "EACCES", "EPERM"].includes(error?.code))
    fail("WORKSPACE_DENIED");
  if (error?.code === "EEXIST") fail("WORKSPACE_CONFLICT");
  fail("WORKSPACE_IO_FAILURE");
}

async function openDirectory(parent, name, rootStats) {
  const handle = await open(anchored(parent, name), directoryFlags);
  try {
    assertDirectory(await handle.stat({ bigint: true }), rootStats);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function withDirectory(root, rootStats, relative, signal, run) {
  const opened = [];
  try {
    signal.throwIfAborted();
    let current = await open(root, directoryFlags);
    opened.push(current);
    if (!identity(await current.stat({ bigint: true }), rootStats))
      fail("WORKSPACE_DENIED");
    for (const segment of relative === "." ? [] : relative.split("/")) {
      signal.throwIfAborted();
      current = await openDirectory(current, segment, rootStats);
      opened.push(current);
    }
    return await run(current);
  } finally {
    for (const handle of opened.reverse()) await handle.close();
  }
}

async function fileSnapshot(
  directory,
  name,
  rootStats,
  signal,
  missingAllowed = false,
) {
  signal.throwIfAborted();
  const target = anchored(directory, name);
  let before;
  try {
    before = await lstat(target, { bigint: true });
  } catch (error) {
    if (missingAllowed && error?.code === "ENOENT") return null;
    throw error;
  }
  assertFile(before, rootStats);
  if (before.size > BigInt(MAX_FILE_BYTES)) fail("WORKSPACE_UNSUPPORTED");
  const handle = await open(target, fileFlags);
  try {
    const first = await handle.stat({ bigint: true });
    assertFile(first, rootStats);
    if (!identity(first, before)) fail("WORKSPACE_CONFLICT");
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let used = 0;
    while (used < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        used,
        buffer.length - used,
        used,
      );
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    const last = await handle.stat({ bigint: true });
    assertFile(last, rootStats);
    if (
      last.size !== BigInt(used) ||
      last.size !== first.size ||
      last.mtimeNs !== first.mtimeNs ||
      last.ctimeNs !== first.ctimeNs
    )
      fail("WORKSPACE_CONFLICT");
    if (used > MAX_FILE_BYTES) fail("WORKSPACE_UNSUPPORTED");
    const exact = buffer.subarray(0, used);
    return {
      content: decode(exact),
      sha256: digest(exact),
      size: used,
      mode: Number(last.mode & 0o777n),
      stats: last,
    };
  } finally {
    await handle.close();
  }
}

async function withFileParent(root, rootStats, relative, signal, visit) {
  const pieces = relative.split("/");
  const name = pieces.pop();
  return withDirectory(
    root,
    rootStats,
    pieces.join("/") || ".",
    signal,
    (directory) => visit(directory, name),
  );
}

// The directory descriptor is held for each recursive walk. Never trust dirent
// type alone, never follow aliases, and bound traversal independently of results.
async function walk(directory, relative, rootStats, signal, state, visit) {
  if (state.truncated) return;
  const reader = await opendir(anchored(directory));
  try {
    while (!state.truncated) {
      signal.throwIfAborted();
      const entry = await reader.read();
      if (entry === null) break;
      if (++state.entries > MAX_ENTRIES) {
        state.truncated = true;
        break;
      }
      const childPath =
        relative === "." ? entry.name : relative + "/" + entry.name;
      if (
        !safeSegment(entry.name) ||
        Buffer.byteLength(childPath) > MAX_PATH ||
        childPath.split("/").length > MAX_DEPTH
      ) {
        state.skipped++;
        continue;
      }
      try {
        const stats = await lstat(anchored(directory, entry.name), {
          bigint: true,
        });
        if (stats.dev !== rootStats.dev || stats.isSymbolicLink()) {
          state.skipped++;
        } else if (stats.isDirectory()) {
          const child = await openDirectory(directory, entry.name, rootStats);
          try {
            await walk(child, childPath, rootStats, signal, state, visit);
          } finally {
            await child.close();
          }
        } else if (
          stats.isFile() &&
          stats.nlink === 1n &&
          stats.size <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          await visit(directory, entry.name, childPath, Number(stats.size));
        } else {
          state.skipped++;
        }
      } catch (error) {
        if (
          error?.code === "ENOENT" ||
          (error instanceof WorkspaceToolError &&
            [
              "WORKSPACE_CONFLICT",
              "WORKSPACE_DENIED",
              "WORKSPACE_UNSUPPORTED",
            ].includes(error.code))
        ) {
          state.skipped++;
        } else {
          throw error;
        }
      }
    }
  } finally {
    await reader.close();
  }
}

function unchangedFile(left, right) {
  return (
    identity(left, right) &&
    left.size === right.size &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeNs === right.mtimeNs
  );
}

// The descriptor stays open until publication. Authority binds to the exact
// bytes staged before the policy callback, not just the temporary pathname.
function verifyStage(handle, temporary, sealed, expected, rootStats) {
  const descriptorStats = fstatSync(handle.fd, { bigint: true });
  const pathStats = lstatSync(temporary, { bigint: true });
  assertFile(descriptorStats, rootStats);
  assertFile(pathStats, rootStats);
  if (
    !unchangedFile(descriptorStats, sealed) ||
    !unchangedFile(pathStats, sealed)
  )
    fail("WORKSPACE_CONFLICT");
  const actual = Buffer.alloc(expected.length + 1);
  let length = 0;
  while (length < actual.length) {
    const count = readSync(
      handle.fd,
      actual,
      length,
      actual.length - length,
      length,
    );
    if (!count) break;
    length += count;
  }
  if (
    length !== expected.length ||
    !expected.equals(actual.subarray(0, length)) ||
    !unchangedFile(fstatSync(handle.fd, { bigint: true }), sealed)
  )
    fail("WORKSPACE_CONFLICT");
}

function cleanupOwnedStage(handle, temporary) {
  let current;
  try {
    current = lstatSync(temporary, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  // An attacker may have replaced our name. Never delete an unrelated inode.
  if (identity(current, fstatSync(handle.fd, { bigint: true })))
    unlinkSync(temporary);
}

function assertExpected(snapshot, expected) {
  if ((snapshot?.sha256 ?? null) !== expected) fail("WORKSPACE_CONFLICT");
}

function applyEdits(content, edits) {
  if (
    edits.reduce(
      (total, { before, after }) =>
        total + Buffer.byteLength(before) + Buffer.byteLength(after),
      0,
    ) >
    MAX_FILE_BYTES * 2
  )
    fail("WORKSPACE_UNSUPPORTED");
  const ranges = edits
    .map(({ before, after }) => {
      const start = content.indexOf(before);
      if (start < 0 || content.indexOf(before, start + 1) !== -1)
        fail("WORKSPACE_CONFLICT");
      return { start, end: start + before.length, after };
    })
    .sort((a, b) => a.start - b.start);
  let offset = 0;
  let result = "";
  for (const range of ranges) {
    if (range.start < offset) fail("WORKSPACE_CONFLICT");
    result += content.slice(offset, range.start) + range.after;
    offset = range.end;
    if (Buffer.byteLength(result) > MAX_FILE_BYTES)
      fail("WORKSPACE_UNSUPPORTED");
  }
  return result + content.slice(offset);
}

const relativePath = z.string().min(1).max(MAX_PATH);
const positive = (cap) => z.number().int().min(1).max(cap);
const revision = z.string().regex(/^[0-9a-f]{64}$/u);
const readResult = z.strictObject({
  path: relativePath,
  sha256: revision,
  content: z.string(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
const fileResult = z.strictObject({
  path: relativePath,
  size: z.number().int().nonnegative(),
});
const matchResult = z.strictObject({
  path: relativePath,
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  excerpt: z.string(),
});
const scanFields = {
  truncated: z.boolean(),
  skipped: z.number().int().nonnegative(),
};
const mutationResult = z.strictObject({
  path: relativePath,
  sha256: revision,
  bytes: z.number().int().nonnegative(),
  created: z.boolean(),
});

// Only the trusted host composes this adapter; the model cannot provide root,
// session binding, grants or authorization. Linux procfs is an explicit requirement.
export async function createWorkspaceTools(options) {
  if (process.platform !== "linux") fail("WORKSPACE_UNSUPPORTED");
  if (
    !options ||
    typeof options.root !== "string" ||
    !path.isAbsolute(options.root) ||
    options.root === "/" ||
    path.normalize(options.root) !== options.root ||
    typeof options.sessionId !== "string" ||
    !options.sessionId.trim() ||
    typeof options.authorize !== "function"
  )
    fail("WORKSPACE_DENIED");

  const root = options.root;
  const sessionId = options.sessionId;
  const authorize = options.authorize;
  const reads = captureGrants(options.readPaths);
  const writes = captureGrants(options.writePaths ?? []);
  if (!writes.every((grant) => reads.some((read) => covers(read, grant))))
    fail("WORKSPACE_DENIED");
  let rootStats;
  try {
    if ((await realpath(root)) !== root) fail("WORKSPACE_DENIED");
    const handle = await open(root, directoryFlags);
    try {
      rootStats = await handle.stat({ bigint: true });
      if (
        !rootStats.isDirectory() ||
        !identity(
          await lstat(anchored(handle, "."), { bigint: true }),
          rootStats,
        )
      ) {
        fail("WORKSPACE_DENIED");
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    safeError(error);
  }
  const mutationKey = rootStats.dev + ":" + rootStats.ino;

  function check(operation, target, context, phase, detail = {}) {
    context.signal.throwIfAborted();
    const writing = operation === "write" || operation === "patch";
    if (
      context.sessionId !== sessionId ||
      !(writing ? writes : reads).some((grant) => covers(grant, target))
    )
      fail("WORKSPACE_DENIED");
    let allowed = false;
    try {
      allowed =
        authorize(
          Object.freeze({
            operation,
            path: target,
            phase,
            sessionId,
            toolCallId: context.toolCallId,
            turnId: context.turnId,
            ...detail,
          }),
        ) === true;
    } catch {
      fail("WORKSPACE_DENIED");
    }
    if (!allowed) fail("WORKSPACE_DENIED");
  }

  function tool(
    name,
    operation,
    description,
    inputSchema,
    outputSchema,
    implementation,
  ) {
    return defineTool({
      name,
      description,
      inputSchema,
      outputSchema,
      risk: operation === "write" || operation === "patch" ? "write" : "read",
      timeoutMs: 15_000,
      execute: async (input, context) => {
        try {
          const target = validatePath(
            input.path,
            operation === "list" || operation === "search",
          );
          check(
            operation,
            target,
            context,
            "start",
            "expectedSha256" in input
              ? { expectedSha256: input.expectedSha256 }
              : {},
          );
          const result = await implementation(input, target, context);
          // Read revocation also blocks returning a result collected earlier.
          if (operation !== "write" && operation !== "patch")
            check(operation, target, context, "result");
          return result;
        } catch (error) {
          safeError(error, context.signal);
        }
      },
    });
  }

  async function mutate(operation, input, target, context) {
    // All instances in this process share one mutation gate per physical root.
    if (activeMutations.has(mutationKey)) fail("WORKSPACE_BUSY");
    activeMutations.add(mutationKey);
    const signal = context.signal;
    try {
      return await withFileParent(
        root,
        rootStats,
        target,
        signal,
        async (directory, name) => {
          const previous = await fileSnapshot(
            directory,
            name,
            rootStats,
            signal,
            true,
          );
          assertExpected(previous, input.expectedSha256);
          const value =
            operation === "patch"
              ? applyEdits(previous.content, input.edits)
              : input.content;
          const buffer = bytes(value);
          const nextSha = digest(buffer);
          const temporary = anchored(directory, TEMP_PREFIX + randomUUID());
          const destination = anchored(directory, name);
          let stageHandle;
          let publishedByRename = false;
          try {
            stageHandle = await open(
              temporary,
              constants.O_RDWR |
                constants.O_CREAT |
                constants.O_EXCL |
                constants.O_NOFOLLOW,
              0o600,
            );
            signal.throwIfAborted();
            await stageHandle.writeFile(buffer);
            if (previous !== null) await stageHandle.chmod(previous.mode);
            await stageHandle.sync();
            const sealed = await stageHandle.stat({ bigint: true });
            assertFile(sealed, rootStats);
            // Recheck target revision immediately before the single atomic commit.
            const confirmed = await fileSnapshot(
              directory,
              name,
              rootStats,
              signal,
              true,
            );
            assertExpected(confirmed, input.expectedSha256);
            check(operation, target, context, "commit", {
              expectedSha256: input.expectedSha256,
              resultSha256: nextSha,
            });
            signal.throwIfAborted();
            // Reject path changes even during the trusted authorization callback.
            // No await separates the final identity check and the publication.
            const expectedParent = path.join(root, path.posix.dirname(target));
            if (readlinkSync(anchored(directory)) !== expectedParent)
              fail("WORKSPACE_CONFLICT");
            verifyStage(stageHandle, temporary, sealed, buffer, rootStats);
            if (confirmed === null) {
              // link is atomic and refuses to replace an unexpected existing target.
              linkSync(temporary, destination);
            } else {
              const latest = lstatSync(destination, { bigint: true });
              assertFile(latest, rootStats);
              if (!unchangedFile(latest, confirmed.stats)) {
                fail("WORKSPACE_CONFLICT");
              }
              renameSync(temporary, destination);
              publishedByRename = true;
            }
            return {
              path: target,
              sha256: nextSha,
              bytes: buffer.length,
              created: previous === null,
            };
          } finally {
            if (stageHandle) {
              try {
                if (!publishedByRename)
                  cleanupOwnedStage(stageHandle, temporary);
              } finally {
                await stageHandle.close();
              }
            }
          }
        },
      );
    } finally {
      activeMutations.delete(mutationKey);
    }
  }

  const listTool = tool(
    "workspace_list",
    "list",
    "List bounded regular file paths under a granted directory; results may be incomplete.",
    z.strictObject({ path: relativePath, limit: positive(200).optional() }),
    z.strictObject({ files: z.array(fileResult), ...scanFields }),
    async (input, target, context) => {
      const state = { entries: 0, skipped: 0, truncated: false };
      const files = [];
      await withDirectory(
        root,
        rootStats,
        target,
        context.signal,
        (directory) =>
          walk(
            directory,
            target,
            rootStats,
            context.signal,
            state,
            async (_directory, _name, filePath, size) => {
              const row = { path: filePath, size };
              if (
                files.length >= (input.limit ?? 100) ||
                !responseFits({
                  files: [...files, row],
                  truncated: true,
                  skipped: MAX_ENTRIES,
                })
              ) {
                state.truncated = true;
              } else {
                files.push(row);
              }
            },
          ),
      );
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { files, truncated: state.truncated, skipped: state.skipped };
    },
  );

  const readTool = tool(
    "workspace_read",
    "read",
    "Read UTF-8 text lines and exact SHA-256 revision in the granted workspace.",
    z.strictObject({
      path: relativePath,
      startLine: positive(MAX_FILE_BYTES).optional(),
      endLine: positive(MAX_FILE_BYTES).optional(),
    }),
    readResult,
    async (input, target, context) =>
      withFileParent(
        root,
        rootStats,
        target,
        context.signal,
        async (directory, name) => {
          const snapshot = await fileSnapshot(
            directory,
            name,
            rootStats,
            context.signal,
          );
          const lines = linesOf(snapshot.content);
          const start = input.startLine ?? 1;
          const end = input.endLine ?? lines.length;
          if (
            (input.endLine !== undefined && end < start) ||
            (start > lines.length && !(lines.length === 0 && start === 1))
          )
            fail("WORKSPACE_UNSUPPORTED");
          const output = {
            path: target,
            sha256: snapshot.sha256,
            content: "",
            startLine: lines.length === 0 ? 0 : start,
            endLine: lines.length === 0 ? 0 : start - 1,
            totalLines: lines.length,
            truncated: false,
          };
          const available =
            MAX_RESPONSE_BYTES -
            Buffer.byteLength(
              JSON.stringify({
                ...output,
                endLine: lines.length,
                truncated: true,
              }),
            );
          let contentBytes = 0;
          for (
            let index = start - 1;
            index < Math.min(end, lines.length);
            index++
          ) {
            context.signal.throwIfAborted();
            const escapedCost =
              Buffer.byteLength(JSON.stringify(lines[index])) - 2;
            if (contentBytes + escapedCost > available) {
              // Preserve the longest safe UTF-16 prefix on an exceptionally long line.
              const characters = Array.from(lines[index]);
              let low = 0;
              let high = characters.length;
              while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                const prefix =
                  output.content + characters.slice(0, mid).join("");
                if (
                  responseFits({
                    ...output,
                    content: prefix,
                    endLine: index + 1,
                    truncated: true,
                  })
                )
                  low = mid;
                else high = mid - 1;
              }
              if (low > 0) {
                output.content += characters.slice(0, low).join("");
                output.endLine = index + 1;
              }
              output.truncated = true;
              break;
            }
            output.content += lines[index];
            contentBytes += escapedCost;
            output.endLine = index + 1;
          }
          return output;
        },
      ),
  );

  const searchTool = tool(
    "workspace_search",
    "search",
    "Search UTF-8 files for a case-sensitive literal (one matching excerpt per line).",
    z.strictObject({
      path: relativePath,
      query: z.string().min(1).max(256),
      limit: positive(200).optional(),
    }),
    z.strictObject({ matches: z.array(matchResult), ...scanFields }),
    async (input, target, context) => {
      if (!input.query.isWellFormed() || /[\0\r\n]/u.test(input.query))
        fail("WORKSPACE_UNSUPPORTED");
      const state = { entries: 0, skipped: 0, truncated: false };
      let scannedBytes = 0;
      const matches = [];
      await withDirectory(
        root,
        rootStats,
        target,
        context.signal,
        (directory) =>
          walk(
            directory,
            target,
            rootStats,
            context.signal,
            state,
            async (parent, name, filePath, size) => {
              if (size > MAX_FILE_BYTES) {
                state.skipped++;
                return;
              }
              // Reserve worst-case bounded read size before opening, then account actual bytes.
              if (scannedBytes + MAX_FILE_BYTES + 1 > MAX_SCAN_BYTES) {
                state.truncated = true;
                return;
              }
              scannedBytes += MAX_FILE_BYTES + 1;
              const snapshot = await fileSnapshot(
                parent,
                name,
                rootStats,
                context.signal,
              );
              scannedBytes -= MAX_FILE_BYTES + 1 - snapshot.size;
              const lines = linesOf(snapshot.content);
              for (let index = 0; index < lines.length; index++) {
                context.signal.throwIfAborted();
                const line = lines[index];
                const found = line.indexOf(input.query);
                if (found < 0) continue;
                const row = {
                  path: filePath,
                  line: index + 1,
                  column: found + 1,
                  excerpt: line
                    .slice(
                      Math.max(0, found - 80),
                      found + input.query.length + 80,
                    )
                    .toWellFormed(),
                };
                if (
                  matches.length >= (input.limit ?? 100) ||
                  !responseFits({
                    matches: [...matches, row],
                    truncated: true,
                    skipped: MAX_ENTRIES,
                  })
                ) {
                  state.truncated = true;
                  return;
                }
                matches.push(row);
              }
            },
          ),
      );
      matches.sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line,
      );
      return { matches, truncated: state.truncated, skipped: state.skipped };
    },
  );

  const result = [];
  if (reads.length) result.push(listTool, readTool, searchTool);
  if (writes.length) {
    result.push(
      tool(
        "workspace_write",
        "write",
        "Create a UTF-8 file with expectedSha256=null or replace exactly the supplied current revision. Existing parent required.",
        z.strictObject({
          path: relativePath,
          expectedSha256: revision.nullable(),
          content: z.string().max(MAX_FILE_BYTES),
        }),
        mutationResult,
        (input, target, context) => mutate("write", input, target, context),
      ),
      tool(
        "workspace_patch",
        "patch",
        "Atomically replace unique nonoverlapping exact text fragments in one file, against its current SHA-256 revision.",
        z.strictObject({
          path: relativePath,
          expectedSha256: revision,
          edits: z
            .array(
              z.strictObject({
                before: z.string().min(1).max(MAX_FILE_BYTES),
                after: z.string().max(MAX_FILE_BYTES),
              }),
            )
            .min(1)
            .max(32),
        }),
        mutationResult,
        (input, target, context) => mutate("patch", input, target, context),
      ),
    );
  }
  return Object.freeze(result);
}
