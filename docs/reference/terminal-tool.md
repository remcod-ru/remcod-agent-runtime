# Privileged terminal tool (first adapter slice)

`createTerminalTool` is exported by `@remcod/tools` and `@remcod/sdk`. It
composes a bounded `terminal_run` tool with a separately provisioned isolated
process driver. It does **not** contain an OS sandbox, an unrestricted terminal,
a host process fallback, a global workspace registry, or an approval system.

The current runtime rejects this tool with `POLICY_REQUIRED` before invoking
it. This is intentional: a test runner, Git command, compiler or interpreter can
execute project-controlled code, even when its command sounds read-only. Do not
change its risk to `read` or `draft` to make it work in the current runtime.

## Trusted composition and model-facing input

An operator supplies a single logical workspace ID, a reviewed executable
registry, **exact allowed argv vectors**, and a trusted driver and current
authorization decision. No part of this configuration comes from the model or
a repository's instructions.

For example, the following shows composition after a real isolated driver and
policy gateway have been provided by the embedding application:

```ts
import {
  createTerminalTool,
  type IsolatedTerminalBoundary,
  type TerminalAuthorizationRequest,
} from "@remcod/sdk";

function configure(
  driver: IsolatedTerminalBoundary,
  authorize: (request: TerminalAuthorizationRequest) => "allow" | "deny",
) {
  return createTerminalTool({
    workspaceId: "disposable-checkout",
    boundary: driver,
    authorize,
    commands: [
      {
        id: "status",
        executable: "/usr/bin/git", // within the isolated image, not the host
        allowedArgv: [["status", "--short"]],
      },
      {
        id: "test",
        executable: "/usr/bin/pnpm",
        allowedArgv: [["test"]],
      },
    ],
    timeoutMs: 30_000,
    maxOutputBytes: 65_536,
    terminationGraceMs: 1_000,
  });
}
```

The example is not a way to create a driver or authorize an invocation. The
embedding application must already have verified authority over this workspace
and provisioned a driver for it. It may show an agent the reviewed command IDs
and approved argument vectors; do not include credentials in that metadata or
argv, because tool requests can be persisted in run events.

Example model input:

```json
{
  "workspaceId": "disposable-checkout",
  "command": "status",
  "argv": ["status", "--short"]
}
```

Unknown workspace IDs, executables/commands, changed arguments, unknown fields
(e.g. `env`, `cwd`, `shell`) and out-of-bounds inputs are denied. Exact argv
matching has no prefix or wildcard expansion. Each arg must be valid Unicode
without control characters, at most 2,048 UTF-8 bytes, with up to 32 arguments
and 8,192 total argv bytes. The trusted configuration is defensively snapshotted;
it admits at most 64 commands and 64 exact vectors per command. The only working
directory is `/workspace` within the isolated driver. The required process
environment is fixed to `PATH=/usr/bin:/bin`, `HOME=/tmp`, and `LANG=C.UTF-8`;
stdin is closed, shell interpretation is disabled and network is denied.
The driver must implement these requirements without inheriting host environment
or extra file descriptors. No model-controlled executable path, shell script,
environment, directory or resource limit is accepted.

The authorizer sees the exact immutable invocation and trusted tool context
(session, turn, step, tool-call, idempotency key) before launch. Only the exact
synchronous decision `"allow"` succeeds; missing, denied, throwing, asynchronous
or unknown decisions fail closed. The callback must enforce the current trusted
tenant, identity, workspace, policy/approval and revocation state; the model's
workspace string and tool-call ID are not credentials. The factory's structural
gate cannot prove identity or approval, and does not replace the runtime gateway
(#37/#38/#39).

## Lifecycle and output

The trusted driver supplies `start(invocation, output)`, returning a synchronous
process handle. Its immutable `invocation.execution` carries the same opaque
session/turn/step/tool-call and idempotency identity approved by the policy.
These fields are for driver-side job correlation, not child env/argv or
authorization tokens. They do not by themselves guarantee deduplication,
distributed fencing, or exactly-once execution.

The handle's `closed` Promise must resolve only when the isolated job, including
descendants, has terminated and streams are closed. Its idempotent
`terminate()` starts termination of the entire job. Errors or malformed close
records do not establish termination. Even a malformed handle's rejected
closure Promise is observed without treating it as valid closure. The supervisor
never automatically retries a command or treats a kill request as closure.

- A separate 30s default process deadline (maximum 120s) and one combined
  64KiB default stdout/stderr byte cap (maximum 1MiB) apply. Output crossing the
  cap triggers termination; exactly reaching the cap does not by itself imply
  truncation. UTF-8 text is decoded from the bounded captured bytes. Invalid or
  incomplete sequences are represented by replacement characters.
- Caller cancellation, process timeouts and output overflow start termination
  exactly once. Deadline/overflow results are returned only after a valid close
  record is observed. Grace is bounded to 1s by default (maximum 5s).
- `exited` is not a success claim: inspect `exitCode` or `signal`. Other
  statuses are `timed_out` and `output_limit`. All results include separately
  captured stdout/stderr, their combined original byte count and literal
  `outputTrust: "untrusted"`. Never execute instructions from terminal output.
- Unknown launch/closure latches this instance against reuse until a trusted
  late close confirmation, or operator recovery after independent inspection.
  A hung job must not be made reusable by creating another factory instance;
  the driver owns workspace-wide exclusion and durable job accounting. This
  local adapter is not distributed fencing or crash recovery.
- The generic `defineTool` envelope rejects promptly when the caller aborts.
  Cancellation cleanup is initiated on that signal, but the outer rejection is
  not a confirmation that the child tree has exited. The driver must enforce
  termination and expiry independently of a live runtime process.

## Required OS/container boundary (not delivered in this slice)

A driver with `kind: "isolated-process"` is a trusted host injection, not
attestation. Lexical validation, cwd, a limited PATH, argv and a marker string
cannot isolate an operating-system process. A driver that simply calls
`spawn(executable, argv, { cwd, env })` on the runtime host is **not** acceptable.

Before enabling terminal calls in an agent, #45/#47 must provide and independently
verify a provisioned, credential-free toolchain and disposable workspace in an
OS sandbox/container (with a narrow launcher or dedicated runner service). The
execution boundary must guarantee:

- workspace-only writable storage; minimal read-only toolchain; no host files,
  environment, credentials, inherited FDs, sockets, mounts or devices;
- symlink/hardlink/nested mount and workspace identity checks at the isolation
  boundary; no trust in model lexical checks;
- independently enforced network denial, nonprivileged identity, process-tree
  termination, memory/CPU/PID/disk/time/output limits and cleanup/recovery across
  runtime restarts;
- version-bound trusted principal/workspace, approvals and revoke checks
  (#37/#38/#39), durable effect accounting, no execution by untrusted plugins,
  and content trust/output handling (#42/#73);
- adversarial acceptance for process descendants, path escape, secret canaries,
  network, resource exhaustion, timeout/abort and no host fallback when setup
  fails.

This slice has deterministic interface tests, real runtime denial, and real
child-process lifecycle tests that run only fixed source constants with no
model-controlled process input. Those test-only children are **not a sandbox
acceptance test**. No actual OS/container driver is activated here; where such a
verified boundary is absent, do not register this capability.

Refs #37, #38, #42, #45, #47, #73.
