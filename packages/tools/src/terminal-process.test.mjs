import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTerminalTool } from "./index.js";

// Test-only child-process fixture. Its script is a fixed source constant, and
// no model/argv value reaches spawn. It is not an OS isolation implementation.
const SCRIPT = Object.freeze({
  exit: 'process.stdout.write("abc"); process.stderr.write("err"); process.stdout.write(process.env.REMCOD_TEST_CANARY ? "leak" : "-clean"); process.exitCode = 4;',
  wait: 'process.stdout.write("ready"); setInterval(() => {}, 1000);',
  flood:
    'process.stdout.write("x".repeat(4096)); process.stderr.write("y".repeat(4096)); setInterval(() => {}, 1000);',
});

function context(signal = new AbortController().signal) {
  return {
    signal,
    sessionId: "synthetic-session",
    turnId: "synthetic-turn",
    stepId: "synthetic-step",
    toolCallId: "synthetic-call",
    idempotencyKey: "synthetic",
  };
}

async function withFixture(kind, options, execute) {
  const cwd = await mkdtemp(join(tmpdir(), "remcod-terminal-fixture-"));
  let child;
  let closed;
  let ready;
  const readyPromise = new Promise((resolve) => {
    ready = resolve;
  });
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const workspaceId = "fixture-only";
  const boundary = {
    kind: "isolated-process",
    workspaceId,
    start(invocation, sink) {
      // The fixture driver only accepts the one synthetic command; it never
      // actually launches any executable or argument chosen by tool input.
      expect(invocation.commandId).toBe("fixture");
      expect(invocation.argv).toEqual([]);
      expect(invocation.shell).toBe(false);
      child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", SCRIPT[kind]],
        {
          cwd,
          env: invocation.env,
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        },
      );
      closed = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (exitCode, signal) =>
          resolve({ exitCode, signal }),
        );
      });
      child.stdout.on("data", (chunk) => {
        sink("stdout", chunk);
        ready();
      });
      child.stderr.on("data", (chunk) => sink("stderr", chunk));
      started();
      return {
        closed,
        terminate: () => {
          child.kill("SIGKILL");
        },
      };
    },
  };
  const tool = createTerminalTool({
    workspaceId,
    boundary,
    authorize: () => "allow",
    commands: [
      { id: "fixture", executable: "/synthetic/node", allowedArgv: [[]] },
    ],
    maxOutputBytes: 64,
    timeoutMs: 3000,
    terminationGraceMs: 1000,
    ...options,
  });
  const launch = (signal) =>
    tool.execute(
      { workspaceId, command: "fixture", argv: [] },
      context(signal),
    );
  try {
    await execute({
      launch,
      ready: readyPromise,
      started: startedPromise,
      closed: () => closed,
      pid: () => child.pid,
    });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    if (closed) await closed.catch(() => undefined);
    await rm(cwd, { force: true, recursive: true });
  }
}

describe("trusted synthetic child integration (not sandbox evidence)", () => {
  it("captures real stdout/stderr and exit code without inheriting a host canary", async () => {
    const old = process.env.REMCOD_TEST_CANARY;
    process.env.REMCOD_TEST_CANARY = "fixture-not-a-secret";
    try {
      await withFixture("exit", {}, async ({ launch }) => {
        await expect(launch()).resolves.toMatchObject({
          status: "exited",
          exitCode: 4,
          signal: null,
          stdout: "abc-clean",
          stderr: "err",
          capturedBytes: 12,
          outputTrust: "untrusted",
        });
      });
    } finally {
      if (old === undefined) delete process.env.REMCOD_TEST_CANARY;
      else process.env.REMCOD_TEST_CANARY = old;
    }
  });

  it("does not leave the fixed test child alive after caller cancellation", async () => {
    const controller = new AbortController();
    await withFixture("wait", {}, async ({ launch, ready, closed, pid }) => {
      const result = launch(controller.signal);
      const rejected = expect(result).rejects.toThrow("fixture abort");
      await ready;
      controller.abort(new Error("fixture abort"));
      await rejected;
      await expect(closed()).resolves.toEqual({
        exitCode: null,
        signal: "SIGKILL",
      });
      expect(() => process.kill(pid(), 0)).toThrow();
    });
  });

  it("bounds real process output and waits for close after terminating the fixture", async () => {
    await withFixture(
      "flood",
      { maxOutputBytes: 17 },
      async ({ launch, closed }) => {
        const result = await launch();
        expect(result).toMatchObject({
          status: "output_limit",
          capturedBytes: 17,
          outputTrust: "untrusted",
        });
        expect(result.stdout.length + result.stderr.length).toBe(17);
        await expect(closed()).resolves.toMatchObject({ signal: "SIGKILL" });
      },
    );
  });
});
