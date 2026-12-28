import { describe, expect, it, vi } from "vitest";
import { createTerminalTool, TerminalToolError } from "./index.js";
import type {
  IsolatedTerminalBoundary,
  TerminalInvocation,
  TerminalExit,
  TerminalOutputSink,
  TerminalToolConfig,
  ToolExecutionContext,
} from "./index.js";

const ROOT = "repo-fixture";
const encoder = new TextEncoder();
const context = (signal = new AbortController().signal) =>
  ({
    signal,
    sessionId: "session",
    turnId: "turn",
    stepId: "step",
    toolCallId: "call",
    idempotencyKey: "fixture:call",
  }) as ToolExecutionContext;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fixture(options: Partial<TerminalToolConfig> = {}) {
  const close = deferred<TerminalExit>();
  const stop = vi.fn(() =>
    close.resolve({ exitCode: null, signal: "SIGKILL" }),
  );
  let sink!: TerminalOutputSink;
  const start = vi.fn(
    (_operation: TerminalInvocation, output: TerminalOutputSink) => {
      sink = output;
      return { closed: close.promise, terminate: stop };
    },
  );
  const authorize = vi.fn(() => "allow" as const);
  const boundary: IsolatedTerminalBoundary = {
    kind: "isolated-process",
    workspaceId: ROOT,
    start,
  };
  const config: TerminalToolConfig = {
    workspaceId: ROOT,
    boundary,
    authorize,
    commands: [
      {
        id: "status",
        executable: "/usr/bin/git",
        allowedArgv: [
          ["status", "--short"],
          ["status", "--short", "--", "a; b.txt"],
          [],
        ],
      },
    ],
    timeoutMs: 200,
    maxOutputBytes: 16,
    terminationGraceMs: 50,
    ...options,
  };
  const tool = createTerminalTool(config);
  const input = {
    workspaceId: ROOT,
    command: "status",
    argv: ["status", "--short"],
  };
  return {
    tool,
    config,
    input,
    start,
    stop,
    authorize,
    close,
    emit: (channel: "stdout" | "stderr", chunk: string | Uint8Array) =>
      sink(channel, typeof chunk === "string" ? encoder.encode(chunk) : chunk),
  };
}

async function untilStarted(start: ReturnType<typeof vi.fn>) {
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1), {
    interval: 1,
  });
}

describe("privileged terminal capability", () => {
  it("fails closed without an explicit workspace-matched isolated driver or policy", () => {
    const { config } = fixture();
    expect(() =>
      createTerminalTool({
        ...config,
        boundary: undefined,
      } as unknown as TerminalToolConfig),
    ).toThrow(TerminalToolError);
    expect(() =>
      createTerminalTool({
        ...config,
        authorize: undefined,
      } as unknown as TerminalToolConfig),
    ).toThrow(TerminalToolError);
    expect(() =>
      createTerminalTool({
        ...config,
        boundary: { ...config.boundary!, workspaceId: "other" },
      }),
    ).toThrow(TerminalToolError);
  });

  it("validates bounded immutable trusted configuration", () => {
    const { config } = fixture();
    for (const invalid of [
      { timeoutMs: Infinity },
      { timeoutMs: null },
      { workspaceId: "fixture\n" },
      {
        commands: [
          { id: "status", executable: "/usr/bin/git\n", allowedArgv: [[]] },
        ],
      },
      {
        commands: [
          {
            id: "status",
            executable: "/usr/bin/git",
            allowedArgv: [["\ud800"]],
          },
        ],
      },
      {
        commands: [
          {
            id: "status",
            executable: "/usr/bin/git",
            allowedArgv: [Array(5).fill("a".repeat(2048))],
          },
        ],
      },
      { timeoutMs: 0 },
      { maxOutputBytes: 1024 * 1024 + 1 },
      { terminationGraceMs: -1 },
      { workspaceId: "../other" },
      { commands: [{ id: "status", executable: "git", allowedArgv: [[]] }] },
      {
        commands: [
          { id: "status", executable: "/usr/bin/../git", allowedArgv: [[]] },
        ],
      },
      {
        commands: [
          { id: "status", executable: "/usr/bin/git", allowedArgv: [["a\0b"]] },
        ],
      },
      { commands: [config.commands[0]!, config.commands[0]!] },
    ]) {
      expect(() =>
        createTerminalTool({ ...config, ...invalid } as TerminalToolConfig),
      ).toThrow(TerminalToolError);
    }
  });

  it("binds exact argv and fixed process settings without inheriting host environment", async () => {
    const f = fixture();
    const argv = ["status", "--short", "--", "a; b.txt"];
    const execution = f.tool.execute({ ...f.input, argv }, context());
    await untilStarted(f.start);
    const invocation = f.start.mock.calls[0]![0];
    expect(invocation).toMatchObject({
      workspaceId: ROOT,
      execution: {
        sessionId: "session",
        turnId: "turn",
        stepId: "step",
        toolCallId: "call",
        idempotencyKey: "fixture:call",
      },
      commandId: "status",
      executable: "/usr/bin/git",
      argv,
      cwd: "/workspace",
      shell: false,
      stdin: "closed",
      network: "denied",
      env: { PATH: "/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8" },
      timeoutMs: 200,
      maxOutputBytes: 16,
    });
    expect(Object.keys(invocation.env).sort()).toEqual([
      "HOME",
      "LANG",
      "PATH",
    ]);
    expect(Object.isFrozen(invocation.argv)).toBe(true);
    expect(Object.isFrozen(invocation.execution)).toBe(true);
    expect(f.authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: ROOT,
        commandId: "status",
        sessionId: "session",
        argv,
      }),
    );
    expect(f.tool.risk).toBe("privileged");
    f.emit("stdout", "ok\n");
    f.emit("stderr", "warn");
    f.close.resolve({ exitCode: 7, signal: null });
    await expect(execution).resolves.toEqual({
      status: "exited",
      exitCode: 7,
      signal: null,
      stdout: "ok\n",
      stderr: "warn",
      capturedBytes: 7,
      outputTrust: "untrusted",
    });
    expect(f.stop).not.toHaveBeenCalled();
  });

  it("blocks unknown commands, workspace crossing, changed argv, excessive input and extra controls", async () => {
    const f = fixture();
    for (const raw of [
      { ...f.input, workspaceId: "other" },
      { ...f.input, workspaceId: ROOT + "\n" },
      { ...f.input, command: "/bin/sh" },
      { ...f.input, command: "missing" },
      { ...f.input, argv: ["status", "--short; env"] },
      { ...f.input, argv: ["status", "--short", "--", "../../outside"] },
      { ...f.input, argv: ["a\0b"] },
      { ...f.input, argv: ["a".repeat(2049)] },
      { ...f.input, argv: Array(33).fill("a") },
      { ...f.input, env: { EXTRA: "value" } },
      { ...f.input, cwd: "/outside" },
      { ...f.input, shell: true },
      { ...f.input, executable: "/bin/sh" },
    ]) {
      await expect(f.tool.execute(raw, context())).rejects.toBeInstanceOf(
        Error,
      );
    }
    expect(f.start).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
  });

  it("does not allow policy denial, failed policy evaluation, or asynchronous/non-explicit approval", async () => {
    for (const authorize of [
      () => "deny",
      () => {
        throw new Error("private diagnostic");
      },
      () => Promise.resolve("allow"),
      () => Promise.reject(new Error("hidden")),
    ]) {
      const f = fixture({
        authorize: authorize as unknown as TerminalToolConfig["authorize"],
      });
      await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
        code: "TERMINAL_POLICY_DENIED",
      });
      expect(f.start).not.toHaveBeenCalled();
    }
  });

  it("snapshots the allowlist and boundary method at configuration time", async () => {
    const allowed = ["status", "--short"];
    const { config, start, close } = fixture();
    const commands = [
      { id: "status", executable: "/usr/bin/git", allowedArgv: [allowed] },
    ];
    const tool = createTerminalTool({ ...config, commands });
    allowed.push("--changed");
    commands[0]!.executable = "/outside";
    const mutableBoundary = config.boundary as {
      start: IsolatedTerminalBoundary["start"];
    };
    mutableBoundary.start = vi.fn(() => {
      throw new Error("must not execute");
    });
    await expect(
      tool.execute(
        { workspaceId: ROOT, command: "status", argv: allowed },
        context(),
      ),
    ).rejects.toMatchObject({ code: "TERMINAL_COMMAND_DENIED" });
    expect(start).not.toHaveBeenCalled();
    const execution = tool.execute(
      { workspaceId: ROOT, command: "status", argv: ["status", "--short"] },
      context(),
    );
    await untilStarted(start);
    expect(start.mock.calls[0]![0].executable).toBe("/usr/bin/git");
    close.resolve({ exitCode: 0, signal: null });
    await expect(execution).resolves.toMatchObject({ status: "exited" });
  });

  it("retains split UTF-8 bytes and caps the combined stdout/stderr, terminating on overflow", async () => {
    const f = fixture({ maxOutputBytes: 5 });
    const execution = f.tool.execute(f.input, context());
    await untilStarted(f.start);
    const emoji = encoder.encode("🙂");
    f.emit("stdout", emoji.subarray(0, 2));
    f.emit("stdout", emoji.subarray(2));
    f.emit("stderr", "abc");
    f.emit("stderr", "ignored");
    await expect(execution).resolves.toEqual({
      status: "output_limit",
      exitCode: null,
      signal: "SIGKILL",
      stdout: "🙂",
      stderr: "a",
      capturedBytes: 5,
      outputTrust: "untrusted",
    });
    expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps an exact output cap without calling it overflow", async () => {
    const f = fixture({ maxOutputBytes: 2 });
    const execution = f.tool.execute(f.input, context());
    await untilStarted(f.start);
    f.emit("stdout", "ab");
    f.close.resolve({ exitCode: 0, signal: null });
    await expect(execution).resolves.toMatchObject({
      status: "exited",
      capturedBytes: 2,
      stdout: "ab",
    });
    expect(f.stop).not.toHaveBeenCalled();
  });

  it("terminates on an independent process deadline and waits for confirmed closure", async () => {
    const f = fixture({ timeoutMs: 30 });
    await expect(f.tool.execute(f.input, context())).resolves.toMatchObject({
      status: "timed_out",
      signal: "SIGKILL",
    });
    expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it("cancels a running call and refuses another while closure is unconfirmed", async () => {
    const f = fixture({ timeoutMs: 1_000 });
    f.stop.mockImplementation(() => undefined);
    const controller = new AbortController();
    const execution = f.tool.execute(f.input, context(controller.signal));
    await untilStarted(f.start);
    controller.abort(new Error("cancel fixture"));
    await expect(execution).rejects.toThrow("cancel fixture");
    expect(f.stop).toHaveBeenCalledTimes(1);
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_BUSY",
    });
    f.close.resolve({ exitCode: null, signal: "SIGKILL" });
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1), {
      interval: 1,
    });
  });

  it("does not launch if caller has already cancelled", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort(new Error("cancel fixture"));
    await expect(
      f.tool.execute(f.input, context(controller.signal)),
    ).rejects.toThrow("cancel fixture");
    expect(f.start).not.toHaveBeenCalled();
  });

  it("never reports success or retries after an unconfirmed termination", async () => {
    const f = fixture({ timeoutMs: 20, terminationGraceMs: 20 });
    f.stop.mockImplementation(() => undefined);
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_TERMINATION_UNCONFIRMED",
    });
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_BUSY",
    });
    expect(f.start).toHaveBeenCalledTimes(1);
    f.close.resolve({ exitCode: null, signal: "SIGKILL" });
    // The late valid closure releases the latch. This one synthetic fixture
    // returns the same already-settled handle for the subsequent invocation.
    await Promise.resolve();
    await expect(f.tool.execute(f.input, context())).resolves.toMatchObject({
      status: "exited",
    });
    expect(f.start).toHaveBeenCalledTimes(2);
  });

  it("treats ambiguous launch/close errors as opaque and latches the capability", async () => {
    for (const stage of ["launch", "close"]) {
      const f = fixture();
      if (stage === "launch")
        f.start.mockImplementation(() => {
          throw new Error("private /host/location");
        });
      const execution = f.tool.execute(f.input, context());
      if (stage === "close") {
        await untilStarted(f.start);
        f.close.reject(new Error("private /host/location"));
      }
      await expect(execution).rejects.toMatchObject({
        code:
          stage === "launch"
            ? "TERMINAL_LAUNCH_UNCONFIRMED"
            : "TERMINAL_TERMINATION_UNCONFIRMED",
      });
      await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
        code: "TERMINAL_BUSY",
      });
      expect(f.start).toHaveBeenCalledTimes(1);
      if (stage === "close") expect(f.stop).toHaveBeenCalledTimes(1);
    }
  });

  it("observes a rejecting close Promise even when the driver handle is malformed", async () => {
    for (const shape of ["missing-terminate", "throwing-terminate-getter"]) {
      const f = fixture();
      f.start.mockImplementationOnce(() => {
        const closed = Promise.reject(
          new Error("synthetic private diagnostic"),
        );
        return (shape === "missing-terminate"
          ? { closed }
          : {
              closed,
              get terminate() {
                throw new Error("malformed fixture");
              },
            }) as unknown as ReturnType<typeof f.start>;
      });
      await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
        code: "TERMINAL_LAUNCH_UNCONFIRMED",
      });
      await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
        code: "TERMINAL_BUSY",
      });
      expect(f.start).toHaveBeenCalledTimes(1);
    }
  });

  it("requests termination when the close accessor itself is malformed", async () => {
    const f = fixture();
    f.start.mockImplementationOnce(() => ({
      terminate: f.stop,
      get closed(): Promise<TerminalExit> {
        throw new Error("malformed close");
      },
    }));
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_LAUNCH_UNCONFIRMED",
    });
    expect(f.stop).toHaveBeenCalledTimes(1);
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_BUSY",
    });
  });

  it("requests termination on malformed output or an impossible close record", async () => {
    const f = fixture();
    const execution = f.tool.execute(f.input, context());
    await untilStarted(f.start);
    f.start.mock.calls[0]![1]("stdout", {} as Uint8Array);
    await expect(execution).rejects.toMatchObject({
      code: "TERMINAL_OUTPUT_INVALID",
    });
    expect(f.stop).toHaveBeenCalledTimes(1);

    const g = fixture();
    const second = g.tool.execute(g.input, context());
    await untilStarted(g.start);
    g.close.resolve({ exitCode: null, signal: null });
    await expect(second).rejects.toMatchObject({
      code: "TERMINAL_TERMINATION_UNCONFIRMED",
    });
    expect(g.stop).toHaveBeenCalledTimes(1);
    await expect(g.tool.execute(g.input, context())).rejects.toMatchObject({
      code: "TERMINAL_BUSY",
    });
  });

  it("terminates once if output overflows synchronously before the driver returns its handle", async () => {
    const f = fixture({ maxOutputBytes: 2 });
    const handle = { closed: f.close.promise, terminate: f.stop };
    f.start.mockImplementation((_operation, output) => {
      output("stdout", encoder.encode("abc"));
      return handle;
    });
    await expect(f.tool.execute(f.input, context())).resolves.toMatchObject({
      status: "output_limit",
      stdout: "ab",
    });
    expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it("never considers a throwing terminate request a confirmed stop", async () => {
    const f = fixture({ timeoutMs: 20, terminationGraceMs: 20 });
    f.stop.mockImplementation(() => {
      throw new Error("private diagnostic");
    });
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_TERMINATION_UNCONFIRMED",
    });
    expect(f.stop).toHaveBeenCalledTimes(1);
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_BUSY",
    });
    f.close.resolve({ exitCode: null, signal: "SIGKILL" });
  });

  it("blocks concurrent invocation until the earlier job is confirmed closed", async () => {
    const f = fixture();
    const first = f.tool.execute(f.input, context());
    await untilStarted(f.start);
    await expect(f.tool.execute(f.input, context())).rejects.toMatchObject({
      code: "TERMINAL_BUSY",
    });
    f.close.resolve({ exitCode: 0, signal: null });
    await first;
    const second = await f.tool.execute(f.input, context());
    expect(second.status).toBe("exited");
    expect(f.start).toHaveBeenCalledTimes(2);
  });
});
