import {
  BrowserRequestSchema,
  ComputerRequestSchema,
  TrustedScopeSchema,
  DriverDeclarationSchema,
  DriverResultSchema,
  GatewayDecisionSchema,
  CorrelationIdSchema,
  DRIVER_PROTOCOL_VERSION,
  MAX_OBSERVATION_NODES,
  browserCapabilities,
  computerCapabilities,
  DriverContractError,
  DriverFailure,
  type CheckedDriverResult,
  type CapabilityGateway,
  type ComputeDriver,
  type ComputeHandle,
  type DriverCapability,
  type DriverContext,
  type DriverErrorCode,
  type DriverExecutionResult,
  type DriverOperation,
  type DriverOutcome,
  type DriverResult,
  type DriverState,
  type ExecutionContext,
  type Observation,
  type ReadonlyScope,
  type TrustedScope,
} from "./contracts.js";

export * from "./contracts.js";

const MAX_OPERATIONS = 4096;
const MAX_TIMEOUT_MS = 60_000;
const AUDIT_TIMEOUT_MS = 5000;

function abortCode(caller: AbortSignal | undefined): DriverErrorCode {
  return caller?.aborted ? "CANCELLED" : "TIMEOUT";
}

function raceSignal<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        if (signal.aborted) throw new Error("aborted");
        return work();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function capabilityOf(operation: DriverOperation): DriverCapability {
  return operation.type === "observe"
    ? `observe.${operation.view}`
    : operation.type;
}

function nextState(
  state: DriverState,
  operation: DriverOperation,
): DriverState | undefined {
  switch (operation.type) {
    case "provision":
      return state === "new" ? "provisioned" : undefined;
    case "start":
      return state === "provisioned" ? "running" : undefined;
    case "suspend":
      return state === "running" ? "suspended" : undefined;
    case "resume":
      return state === "suspended" ? "running" : undefined;
    case "terminate":
      return state !== "terminated" && state !== "new"
        ? "terminated"
        : undefined;
    default:
      return state === "running" ? "running" : undefined;
  }
}

function expectedResult(
  operation: DriverOperation,
  result: DriverResult,
): boolean {
  switch (operation.type) {
    case "observe":
      return result.type === operation.view;
    case "checkpoint":
      return result.type === "checkpoint";
    case "download":
      return (
        result.type === "artifact" &&
        result.artifact.bytes <= operation.maxBytes
      );
    case "transfer":
      return operation.direction === "export"
        ? result.type === "artifact" &&
            result.artifact.bytes <= operation.maxBytes
        : result.type === "ack";
    default:
      return result.type === "ack";
  }
}

function inScope(
  operation: DriverOperation,
  scope: ReadonlyScope,
  lastObservation: Observation | undefined,
  checkpointRef: string | undefined,
): boolean {
  if (operation.type === "navigate")
    return scope.allowedOrigins.includes(new URL(operation.url).origin);
  if (operation.type === "resume" && operation.checkpointRef !== undefined)
    return operation.checkpointRef === checkpointRef;
  if (operation.type === "transfer")
    return (
      operation.direction === "import"
        ? scope.importArtifacts
        : scope.exportArtifacts
    ).includes(operation.artifactId);
  if ("observationId" in operation) {
    if (
      !lastObservation ||
      operation.observationId !== lastObservation.observationId
    )
      return false;
    if ("target" in operation) {
      return (
        (lastObservation.type === "dom" ||
          lastObservation.type === "accessibility") &&
        lastObservation.nodes.some(({ id }) => id === operation.target)
      );
    }
    if (operation.type === "pointer") {
      return (
        lastObservation.type === "screenshot" &&
        operation.x < lastObservation.width &&
        operation.y < lastObservation.height
      );
    }
  }
  return true;
}

function checkedResult(
  raw: unknown,
  operation: DriverOperation,
  scope: ReadonlyScope,
  kind: ComputeDriver["kind"],
): CheckedDriverResult | undefined {
  // Avoid iterating a huge array in schema validation. Provider adapters must cap
  // content at collection time too (before allocating or base64-encoding it).
  if (
    raw &&
    typeof raw === "object" &&
    "nodes" in raw &&
    Array.isArray(raw.nodes) &&
    raw.nodes.length > MAX_OBSERVATION_NODES
  )
    return undefined;
  const parsed = DriverResultSchema.safeParse(raw);
  if (!parsed.success || !expectedResult(operation, parsed.data))
    return undefined;
  const result = parsed.data;
  if (result.type === "ack") {
    const browserPageAction =
      kind === "browser" &&
      ["navigate", "click", "type", "press"].includes(operation.type);
    if (browserPageAction) {
      if (!result.origin || !scope.allowedOrigins.includes(result.origin))
        return undefined;
    } else if (result.origin !== undefined) return undefined;
  }
  if ("observationId" in result) {
    if (kind === "browser") {
      if (!result.origin || !scope.allowedOrigins.includes(result.origin))
        return undefined;
    } else if (result.type !== "screenshot" || result.origin !== undefined)
      return undefined;
    if (
      result.type === "screenshot" &&
      !["image/png", "image/jpeg"].includes(result.artifact.mediaType)
    )
      return undefined;
    return {
      ...result,
      trust: kind === "browser" ? "EXTERNAL_WEB" : "COMPUTER_SCREEN",
    };
  }
  return result;
}

export interface ComputeSession {
  readonly handle: ComputeHandle;
  readonly state: DriverState;
  execute(
    request: unknown,
    context: ExecutionContext,
  ): Promise<DriverExecutionResult>;
}

/** One in-memory session bound to trusted scope. Not a real compute provider or durable lock. */
export function createComputeSession(config: {
  readonly driver: ComputeDriver;
  readonly scope: TrustedScope;
  readonly gateway: CapabilityGateway;
  readonly timeoutMs?: number;
}): ComputeSession {
  const { driver, gateway } = config;
  const kind = driver.kind;
  const declaration = DriverDeclarationSchema.safeParse(driver.declaration);
  if (!declaration.success || (kind !== "browser" && kind !== "computer"))
    throw new DriverContractError("INVALID_DECLARATION");
  if (!declaration.data.protocolVersions.includes(DRIVER_PROTOCOL_VERSION))
    throw new DriverContractError("INCOMPATIBLE_VERSION");
  const supported: readonly DriverCapability[] =
    kind === "browser" ? browserCapabilities : computerCapabilities;
  if (declaration.data.capabilities.some((cap) => !supported.includes(cap)))
    throw new DriverContractError("INVALID_DECLARATION");
  const capabilities = new Set(declaration.data.capabilities);
  const scopeParse = TrustedScopeSchema.safeParse(config.scope);
  if (!scopeParse.success) throw new DriverContractError("INVALID_SCOPE");
  const verified = scopeParse.data;
  const scope: ReadonlyScope = Object.freeze({
    ...verified,
    allowedOrigins: Object.freeze(verified.allowedOrigins),
    importArtifacts: Object.freeze(verified.importArtifacts),
    exportArtifacts: Object.freeze(verified.exportArtifacts),
  });
  const handle: ComputeHandle = Object.freeze({
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    workerId: scope.workerId,
    kind,
    version: DRIVER_PROTOCOL_VERSION,
  });
  const timeoutMs = config.timeoutMs ?? 30_000;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_TIMEOUT_MS
  )
    throw new DriverContractError("INVALID_REQUEST");
  if (
    typeof gateway?.authorize !== "function" ||
    typeof gateway?.recordOutcome !== "function"
  )
    throw new DriverContractError("POLICY_FAILED");

  let state: DriverState = "new";
  let busy = false;
  let lastObservation: Observation | undefined;
  let checkpointRef: string | undefined;
  const correlations = new Set<string>();
  const observationIds = new Set<string>();
  const evidenceRefs = new Set<string>();

  async function record(outcome: DriverOutcome): Promise<boolean> {
    const signal = AbortSignal.timeout(AUDIT_TIMEOUT_MS);
    try {
      await raceSignal(signal, () =>
        gateway.recordOutcome(Object.freeze(outcome), signal),
      );
      return true;
    } catch {
      return false;
    }
  }

  return {
    handle,
    get state() {
      return state;
    },
    async execute(rawRequest, context) {
      const cid = CorrelationIdSchema.safeParse(context.correlationId);
      if (!cid.success) throw new DriverContractError("INVALID_REQUEST");
      const correlationId = cid.data;
      function fail(
        code: DriverErrorCode,
        effect: "not_dispatched" | "uncertain" = "not_dispatched",
        evidenceRef?: string,
      ): never {
        throw new DriverContractError(code, effect, correlationId, evidenceRef);
      }
      if (busy) fail("BUSY");
      const callerSignal = context.signal;
      if (callerSignal?.aborted) fail("CANCELLED");
      if (correlations.has(correlationId)) fail("DUPLICATE_CORRELATION");

      const parsed =
        kind === "browser"
          ? BrowserRequestSchema.safeParse(rawRequest)
          : ComputerRequestSchema.safeParse(rawRequest);
      if (!parsed.success) return fail("INVALID_REQUEST");
      const operation = Object.freeze(
        parsed.data.operation.type === "navigate"
          ? {
              ...parsed.data.operation,
              url: new URL(parsed.data.operation.url).href,
            }
          : parsed.data.operation,
      );
      if (
        correlations.size >= MAX_OPERATIONS ||
        (correlations.size >= MAX_OPERATIONS - 1 &&
          operation.type !== "terminate")
      )
        fail("REQUEST_LIMIT");
      const capability = capabilityOf(operation);
      if (!capabilities.has(capability)) fail("UNDECLARED_CAPABILITY");
      const transition = nextState(state, operation);
      if (!transition) return fail("INVALID_STATE");
      if (!inScope(operation, scope, lastObservation, checkpointRef))
        fail("SCOPE_DENIED");

      busy = true;
      correlations.add(correlationId);
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = callerSignal
        ? AbortSignal.any([timeout, callerSignal])
        : timeout;
      let evidenceRef: string | undefined;
      try {
        let decision: unknown;
        try {
          decision = await raceSignal(signal, () =>
            gateway.authorize(
              Object.freeze({
                handle,
                scope,
                correlationId,
                capability,
                operation,
              }),
              signal,
            ),
          );
        } catch {
          return fail(
            signal.aborted ? abortCode(callerSignal) : "POLICY_FAILED",
          );
        }
        const checked = GatewayDecisionSchema.safeParse(decision);
        if (!checked.success || evidenceRefs.has(checked.data.evidenceRef))
          return fail("POLICY_FAILED");
        evidenceRef = checked.data.evidenceRef;
        evidenceRefs.add(evidenceRef);
        if (checked.data.decision !== "allow")
          return fail("POLICY_DENIED", "not_dispatched", evidenceRef);

        const outcome = { handle, correlationId, evidenceRef, capability };
        if (signal.aborted) {
          await record({ ...outcome, status: "not_dispatched" });
          return fail(abortCode(callerSignal), "not_dispatched", evidenceRef);
        }

        let dispatched = false;
        let result: CheckedDriverResult | undefined;
        let errorCode: DriverErrorCode = "INVALID_RESULT";
        try {
          const driverContext: DriverContext = Object.freeze({
            handle,
            scope,
            correlationId,
            evidenceRef,
            signal,
          });
          const raw = await raceSignal(signal, () => {
            dispatched = true;
            // Each concrete schema above limits operations to the corresponding kind.
            // Revalidate the discriminated union before crossing the provider boundary.
            if (driver.kind === "browser" && kind === "browser") {
              return driver.execute(
                Object.freeze(
                  BrowserRequestSchema.parse({
                    version: DRIVER_PROTOCOL_VERSION,
                    operation,
                  }).operation,
                ),
                driverContext,
              );
            }
            if (driver.kind === "computer" && kind === "computer") {
              return driver.execute(
                Object.freeze(
                  ComputerRequestSchema.parse({
                    version: DRIVER_PROTOCOL_VERSION,
                    operation,
                  }).operation,
                ),
                driverContext,
              );
            }
            throw new DriverFailure("permanent");
          });
          result = checkedResult(raw, operation, scope, kind);
          if (
            result &&
            "observationId" in result &&
            observationIds.has(result.observationId)
          )
            result = undefined;
          if (signal.aborted) {
            result = undefined;
            errorCode = abortCode(callerSignal);
          }
        } catch (error) {
          errorCode = signal.aborted
            ? abortCode(callerSignal)
            : error instanceof DriverFailure &&
                error.classification === "transient"
              ? "DRIVER_TRANSIENT"
              : "DRIVER_PERMANENT";
        }
        if (!result) {
          if (dispatched) {
            state = "uncertain";
            lastObservation = undefined;
          }
          await record({
            ...outcome,
            status: dispatched ? "uncertain" : "not_dispatched",
          });
          return fail(
            errorCode,
            dispatched ? "uncertain" : "not_dispatched",
            evidenceRef,
          );
        }
        if (!(await record({ ...outcome, status: "completed" }))) {
          state = "uncertain";
          lastObservation = undefined;
          return fail("AUDIT_FAILED", "uncertain", evidenceRef);
        }
        state = transition;
        if ("observationId" in result) {
          observationIds.add(result.observationId);
          // Keep the internal target list independent of callers modifying output.
          lastObservation = structuredClone(result);
        } else {
          lastObservation = undefined;
        }
        if (result.type === "checkpoint") checkpointRef = result.checkpointRef;
        return { correlationId, evidenceRef, result };
      } finally {
        busy = false;
      }
    },
  };
}
