import { z } from "zod";
import { defineTool, type ToolExecutionContext } from "./index.js";

const MAX_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 1_048_576;
const MAX_GRACE_MS = 5_000;
const MAX_ARGS = 32;
const MAX_ARG_BYTES = 2_048;
const MAX_ARGV_BYTES = 8_192;
const MAX_COMMANDS = 64;
const MAX_VARIANTS = 64;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$(?![\s\S])/u;
const encoder = new TextEncoder();

const inputSchema = z.strictObject({
  workspaceId: z.string().regex(identifier),
  command: z.string().regex(identifier),
  argv: z.array(z.string().max(MAX_ARG_BYTES)).max(MAX_ARGS),
});

const outputSchema = z.strictObject({
  status: z.enum(["exited", "timed_out", "output_limit"]),
  exitCode: z.number().int().min(0).max(0x7fffffff).nullable(),
  signal: z.string().max(32).nullable(),
  stdout: z.string().max(MAX_OUTPUT_BYTES),
  stderr: z.string().max(MAX_OUTPUT_BYTES),
  capturedBytes: z.number().int().min(0).max(MAX_OUTPUT_BYTES),
  outputTrust: z.literal("untrusted"),
});

const exitSchema = z.strictObject({
  exitCode: z.number().int().min(0).max(0x7fffffff).nullable(),
  signal: z
    .string()
    .regex(/^SIG[A-Z0-9]+$(?![\s\S])/u)
    .max(32)
    .nullable(),
});

export type TerminalExit = z.infer<typeof exitSchema>;
export type TerminalResult = z.infer<typeof outputSchema>;

export interface TerminalCommandRule {
  readonly id: string;
  /** Absolute path inside the trusted runner image, never a host/model path. */
  readonly executable: string;
  /** Exact, trusted argv vectors; no prefix, wildcard, or shell parsing. */
  readonly allowedArgv: readonly (readonly string[])[];
}

/** Opaque host-side execution correlation; never pass this into child env/argv. */
export interface TerminalExecutionIdentity {
  readonly sessionId: ToolExecutionContext["sessionId"];
  readonly turnId: ToolExecutionContext["turnId"];
  readonly stepId: ToolExecutionContext["stepId"];
  readonly toolCallId: ToolExecutionContext["toolCallId"];
  readonly idempotencyKey: string;
}

export interface TerminalInvocation {
  readonly workspaceId: string;
  readonly execution: TerminalExecutionIdentity;
  readonly commandId: string;
  readonly executable: string;
  readonly argv: readonly string[];
  readonly cwd: "/workspace";
  readonly env: Readonly<Record<string, string>>;
  readonly shell: false;
  readonly stdin: "closed";
  readonly network: "denied";
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

/**
 * A trusted, separately provisioned process driver must apply the invocation
 * inside an OS/container isolation boundary. These fields are requirements, not
 * evidence of isolation. In particular, never implement this by directly
 * spawning a process on the runtime host with a different cwd.
 */
export interface IsolatedTerminalBoundary {
  readonly kind: "isolated-process";
  readonly workspaceId: string;
  /**
   * Starts non-blockingly and returns the handle synchronously, including on an
   * eventual spawn error. The driver owns independent time/resource limits and
   * must not emit unbounded chunks or output after closure.
   */
  start(
    invocation: TerminalInvocation,
    output: TerminalOutputSink,
  ): IsolatedTerminalProcess;
}

export type TerminalOutputSink = (
  channel: "stdout" | "stderr",
  chunk: Uint8Array,
) => void;

export interface IsolatedTerminalProcess {
  /** Resolves only after the entire isolated job is dead and streams are closed. */
  readonly closed: Promise<TerminalExit>;
  /** Initiates prompt, idempotent termination of the entire isolated job. */
  terminate(): void | Promise<void>;
}

export interface TerminalAuthorizationRequest extends TerminalExecutionIdentity {
  readonly workspaceId: string;
  readonly commandId: string;
  readonly executable: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface TerminalToolConfig {
  readonly workspaceId: string;
  readonly commands: readonly TerminalCommandRule[];
  /** A host-supplied capability only. Never resolve a runner from model output. */
  readonly boundary: IsolatedTerminalBoundary;
  /** A host-supplied synchronous current-policy decision; absent/unknown denies. */
  readonly authorize: (
    request: TerminalAuthorizationRequest,
  ) => "allow" | "deny";
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly terminationGraceMs?: number;
}

const errorMessages = {
  TERMINAL_CONFIG_INVALID: "Invalid trusted terminal configuration",
  TERMINAL_CAPABILITY_UNAVAILABLE:
    "An explicitly scoped isolated terminal driver is required",
  TERMINAL_POLICY_DENIED:
    "Terminal policy did not explicitly authorize this invocation",
  TERMINAL_WORKSPACE_DENIED:
    "Terminal invocation is outside its configured workspace",
  TERMINAL_COMMAND_DENIED: "Command and argv are not exactly allowlisted",
  TERMINAL_BUSY: "Previous terminal job has not confirmed closure",
  TERMINAL_LAUNCH_UNCONFIRMED:
    "Terminal launch outcome is unknown; capability disabled until operator recovery",
  TERMINAL_TERMINATION_UNCONFIRMED:
    "Terminal job closure is unknown; do not retry until confirmed",
  TERMINAL_OUTPUT_INVALID: "Terminal driver returned invalid output",
  TERMINAL_CANCELLED: "Terminal invocation cancelled",
} as const;

export class TerminalToolError extends Error {
  readonly retryable = false;

  constructor(readonly code: keyof typeof errorMessages) {
    super(errorMessages[code]);
    this.name = "TerminalToolError";
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

function validArgv(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_ARGS) return false;
  let bytes = 0;
  // for-of visits sparse slots as undefined.
  for (const arg of value) {
    if (
      typeof arg !== "string" ||
      arg.length > MAX_ARG_BYTES ||
      !arg.isWellFormed() ||
      /[\u0000-\u001f\u007f]/u.test(arg)
    )
      return false;
    const length = encoder.encode(arg).byteLength;
    if (length > MAX_ARG_BYTES) return false;
    bytes += length;
    if (bytes > MAX_ARGV_BYTES) return false;
  }
  return true;
}

function validExecutable(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    /^\/(?:[A-Za-z0-9._+-]+\/)*[A-Za-z0-9._+-]+$(?![\s\S])/u.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..")
  );
}

function bounded(value: number, max: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new TerminalToolError("TERMINAL_CONFIG_INVALID");
  }
  return value;
}

function sameArgv(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length && left.every((arg, i) => arg === right[i])
  );
}

function snapshotCommands(
  rules: readonly TerminalCommandRule[],
): ReadonlyMap<string, TerminalCommandRule> {
  if (
    !Array.isArray(rules) ||
    rules.length === 0 ||
    rules.length > MAX_COMMANDS
  ) {
    throw new TerminalToolError("TERMINAL_CONFIG_INVALID");
  }
  const commands = new Map<string, TerminalCommandRule>();
  for (const rule of rules) {
    if (
      !rule ||
      !validId(rule.id) ||
      !validExecutable(rule.executable) ||
      !Array.isArray(rule.allowedArgv) ||
      rule.allowedArgv.length === 0 ||
      rule.allowedArgv.length > MAX_VARIANTS ||
      commands.has(rule.id)
    ) {
      throw new TerminalToolError("TERMINAL_CONFIG_INVALID");
    }
    const variants: readonly string[][] = Array.from(
      rule.allowedArgv,
      (argv) => {
        if (!validArgv(argv))
          throw new TerminalToolError("TERMINAL_CONFIG_INVALID");
        return [...argv];
      },
    );
    commands.set(
      rule.id,
      Object.freeze({
        id: rule.id,
        executable: rule.executable,
        allowedArgv: Object.freeze(variants.map((argv) => Object.freeze(argv))),
      }),
    );
  }
  return commands;
}

const environment = Object.freeze({
  PATH: "/usr/bin:/bin",
  HOME: "/tmp",
  LANG: "C.UTF-8",
});

type StopReason = "timed_out" | "output_limit" | "cancelled" | "invalid_output";

async function supervise(
  start: IsolatedTerminalBoundary["start"],
  operation: TerminalInvocation,
  signal: AbortSignal,
  terminationGraceMs: number,
  onClosure: () => void,
): Promise<TerminalResult> {
  const stdout = new Uint8Array(operation.maxOutputBytes);
  const stderr = new Uint8Array(operation.maxOutputBytes);
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stopped: StopReason | undefined;
  let closed = false;
  let terminate: IsolatedTerminalProcess["terminate"] | undefined;
  let terminationRequested = false;
  let notifyStop!: () => void;
  const stop = new Promise<void>((resolve) => {
    notifyStop = resolve;
  });

  function terminateOnce() {
    if (terminationRequested || !terminate || closed || !stopped) return;
    terminationRequested = true;
    try {
      // Termination promises are not closure evidence; only the separate
      // closed promise, with a valid exit record, can release this capability.
      void Promise.resolve(terminate()).catch(() => undefined);
    } catch {
      // A failure to request termination must never be treated as success.
      // The bounded closure wait below still applies.
    }
  }

  function requestStop(reason: StopReason) {
    if (stopped || closed) return;
    stopped = reason;
    notifyStop();
    terminateOnce();
  }

  const output: TerminalOutputSink = (channel, chunk) => {
    if (stopped || closed) return;
    if (
      (channel !== "stdout" && channel !== "stderr") ||
      !(chunk instanceof Uint8Array)
    ) {
      requestStop("invalid_output");
      return;
    }
    try {
      const take = Math.min(
        chunk.byteLength,
        operation.maxOutputBytes - stdoutBytes - stderrBytes,
      );
      if (channel === "stdout") {
        stdout.set(chunk.subarray(0, take), stdoutBytes);
        stdoutBytes += take;
      } else {
        stderr.set(chunk.subarray(0, take), stderrBytes);
        stderrBytes += take;
      }
      if (take !== chunk.byteLength) requestStop("output_limit");
    } catch {
      requestStop("invalid_output");
    }
  };

  const abort = () => requestStop("cancelled");
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timeout = setTimeout(
    () => requestStop("timed_out"),
    operation.timeoutMs,
  );
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) {
      // No process was started; this is the only pre-launch release path.
      onClosure();
      throw new TerminalToolError("TERMINAL_CANCELLED");
    }

    let pendingClosure: Promise<TerminalExit>;
    try {
      const process = start(operation, output);
      // A malformed JS driver might return a rejected Promise instead of a
      // synchronous handle. Observe it, but never accept it as launch evidence.
      void Promise.resolve(process).catch(() => undefined);

      let observedClosure: Promise<TerminalExit> | undefined;
      try {
        const closure = process?.closed;
        if (closure) {
          const observed = Promise.resolve(closure);
          // Observe the closure immediately, even if the remaining handle
          // validation fails. A malformed driver must not crash the runtime
          // with an unhandled rejection or release this latched capability.
          void observed.catch(() => undefined);
          if (typeof closure.then === "function") observedClosure = observed;
        }
      } catch {
        // A bad closure accessor does not prevent requesting termination if
        // the independently supplied termination handle is still usable.
      }
      const terminateMethod = process?.terminate;
      if (typeof terminateMethod === "function") {
        terminate = terminateMethod.bind(process);
      }
      if (!terminate || !observedClosure) {
        throw new Error("Missing driver handle");
      }
      pendingClosure = observedClosure;
    } catch {
      requestStop("invalid_output");
      terminateOnce();
      // A thrown start has an unknown process outcome. Never retry.
      throw new TerminalToolError("TERMINAL_LAUNCH_UNCONFIRMED");
    }

    // A synchronous output/abort event may have requested cancellation before
    // the driver returned the process handle.
    terminateOnce();
    const completion = Promise.resolve(pendingClosure).then(
      (exit): TerminalExit => {
        let parsed: ReturnType<typeof exitSchema.safeParse>;
        try {
          parsed = exitSchema.safeParse(exit);
        } catch {
          requestStop("invalid_output");
          throw new TerminalToolError("TERMINAL_TERMINATION_UNCONFIRMED");
        }
        if (
          !parsed.success ||
          (parsed.data.exitCode === null) === (parsed.data.signal === null)
        ) {
          requestStop("invalid_output");
          throw new TerminalToolError("TERMINAL_TERMINATION_UNCONFIRMED");
        }
        closed = true;
        onClosure();
        return parsed.data;
      },
      () => {
        requestStop("invalid_output");
        throw new TerminalToolError("TERMINAL_TERMINATION_UNCONFIRMED");
      },
    );

    const first = await Promise.race([
      completion.then((exit) => ({ kind: "closed" as const, exit })),
      stop.then(() => ({ kind: "stopped" as const })),
    ]);
    const exit =
      first.kind === "closed"
        ? first.exit
        : await Promise.race([
            completion,
            new Promise<never>((_resolve, reject) => {
              graceTimer = setTimeout(
                () =>
                  reject(
                    new TerminalToolError("TERMINAL_TERMINATION_UNCONFIRMED"),
                  ),
                terminationGraceMs,
              );
            }),
          ]);
    if (stopped === "cancelled")
      throw new TerminalToolError("TERMINAL_CANCELLED");
    if (stopped === "invalid_output")
      throw new TerminalToolError("TERMINAL_OUTPUT_INVALID");
    return {
      status: stopped ?? "exited",
      ...exit,
      stdout: new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        stdout.subarray(0, stdoutBytes),
      ),
      stderr: new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        stderr.subarray(0, stderrBytes),
      ),
      capturedBytes: stdoutBytes + stderrBytes,
      outputTrust: "untrusted",
    };
  } finally {
    clearTimeout(timeout);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    signal.removeEventListener("abort", abort);
  }
}

/**
 * Creates a root-bound, privileged terminal tool. It deliberately ships no
 * host-spawn fallback and is rejected by the current runtime's policy gate.
 */
export function createTerminalTool(config: TerminalToolConfig) {
  if (!config || !validId(config.workspaceId)) {
    throw new TerminalToolError("TERMINAL_CONFIG_INVALID");
  }
  const workspaceId = config.workspaceId;
  const boundary = config.boundary;
  if (
    !boundary ||
    boundary.kind !== "isolated-process" ||
    boundary.workspaceId !== workspaceId ||
    typeof boundary.start !== "function"
  ) {
    throw new TerminalToolError("TERMINAL_CAPABILITY_UNAVAILABLE");
  }
  const authorize = config.authorize;
  if (typeof authorize !== "function") {
    throw new TerminalToolError("TERMINAL_POLICY_DENIED");
  }
  const start = boundary.start.bind(boundary);
  const commands = snapshotCommands(config.commands);
  const timeoutMs = bounded(
    config.timeoutMs === undefined ? 30_000 : config.timeoutMs,
    MAX_TIMEOUT_MS,
  );
  const maxOutputBytes = bounded(
    config.maxOutputBytes === undefined ? 65_536 : config.maxOutputBytes,
    MAX_OUTPUT_BYTES,
  );
  const terminationGraceMs = bounded(
    config.terminationGraceMs === undefined ? 1_000 : config.terminationGraceMs,
    MAX_GRACE_MS,
  );
  // One invocation at a time; unknown closure latches this instance until a
  // trusted late confirmation, or manual recovery after independent inspection.
  let active = false;

  return defineTool({
    name: "terminal_run",
    description:
      "Run an exact allowlisted argv vector in the configured isolated workspace.",
    inputSchema,
    outputSchema,
    risk: "privileged",
    // The supervisor applies its process deadline first, with bounded time to
    // obtain a close record; the generic outer envelope is a last-resort timer.
    timeoutMs: timeoutMs + terminationGraceMs + 100,
    async execute(input, context) {
      if (input.workspaceId !== workspaceId)
        throw new TerminalToolError("TERMINAL_WORKSPACE_DENIED");
      const command = commands.get(input.command);
      if (
        !command ||
        !validArgv(input.argv) ||
        !command.allowedArgv.some((allowed) => sameArgv(allowed, input.argv))
      ) {
        throw new TerminalToolError("TERMINAL_COMMAND_DENIED");
      }
      if (active) throw new TerminalToolError("TERMINAL_BUSY");
      const argv = Object.freeze([...input.argv]);
      const execution = Object.freeze({
        sessionId: context.sessionId,
        turnId: context.turnId,
        stepId: context.stepId,
        toolCallId: context.toolCallId,
        idempotencyKey: context.idempotencyKey,
      });
      const authorization = Object.freeze({
        workspaceId,
        commandId: command.id,
        executable: command.executable,
        argv,
        ...execution,
        timeoutMs,
        maxOutputBytes,
      });
      try {
        const decision: unknown = authorize(authorization);
        if (decision !== "allow") {
          // A mistakenly asynchronous policy is a denial, not an unhandled
          // rejection or an instruction to await a mutable approval.
          void Promise.resolve(decision).catch(() => undefined);
          throw new Error("Not approved");
        }
      } catch {
        throw new TerminalToolError("TERMINAL_POLICY_DENIED");
      }
      if (context.signal.aborted)
        throw new TerminalToolError("TERMINAL_CANCELLED");
      active = true;
      return supervise(
        start,
        Object.freeze({
          workspaceId,
          execution,
          commandId: command.id,
          executable: command.executable,
          argv,
          cwd: "/workspace",
          env: environment,
          shell: false,
          stdin: "closed",
          network: "denied",
          timeoutMs,
          maxOutputBytes,
        }),
        context.signal,
        terminationGraceMs,
        () => {
          active = false;
        },
      );
    },
  });
}
