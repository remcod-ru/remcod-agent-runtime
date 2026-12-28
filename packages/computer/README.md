# Computer and browser driver contracts (R7.1 draft)

Private package `@remcod/computer` provides the shared versioned `ComputeHandle`,
separate `BrowserDriver` and `ComputerDriver` interfaces, strict Zod request and
result schemas, and an in-memory `createComputeSession` coordinator. The
`@remcod/computer/fake` subpath contains deterministic synthetic drivers only.
The shared conformance helper is in `src/conformance.test-helper.ts`.

A trusted application supplies scope, correlation IDs, the driver instance and
a capability gateway. No default allow, ambient credentials, raw filesystem
paths, arbitrary script evaluation or external network access are implemented.
The session does not provide durable execution, actual browser/desktop isolation,
production approval policy, artifact storage or a takeover flow.

Run `pnpm --filter @remcod/computer typecheck` and
`pnpm --filter @remcod/computer test`. See
[ADR 0013](../../docs/adr/0013-browser-computer-driver-contract.md) for action,
evidence, cancellation, and reference-driver obligations.
