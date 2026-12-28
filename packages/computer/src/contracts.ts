import { z } from "zod";

export const DRIVER_PROTOCOL_VERSION = "1" as const;
export const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
export const MAX_OBSERVATION_NODES = 128;
export const MAX_TEXT_LENGTH = 512;

const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const smallText = z.string().max(MAX_TEXT_LENGTH);
const dimension = z.number().int().min(1).max(16384);
const coordinate = z.number().int().min(0).max(16383);
const webUrl = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }, "Expected HTTP(S) URL without credentials");

const webOrigin = webUrl.refine((value) => {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}, "Expected canonical exact origin");
const key = z.enum([
  "Tab",
  "Enter",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Space",
]);
const observationId = identifier;
const element = { observationId, target: identifier };

const lifecycle = [
  z.strictObject({ type: z.literal("provision") }),
  z.strictObject({ type: z.literal("start") }),
  z.strictObject({ type: z.literal("checkpoint") }),
  z.strictObject({ type: z.literal("suspend") }),
  z.strictObject({
    type: z.literal("resume"),
    checkpointRef: identifier.optional(),
  }),
  z.strictObject({ type: z.literal("terminate") }),
] as const;
const screenshot = z.strictObject({
  type: z.literal("observe"),
  view: z.literal("screenshot"),
});
const browser = [
  z.strictObject({ type: z.literal("navigate"), url: webUrl }),
  z.strictObject({ type: z.literal("click"), ...element }),
  z.strictObject({
    type: z.literal("type"),
    ...element,
    text: z.string().max(4096),
  }),
  z.strictObject({ type: z.literal("press"), ...element, key }),
  z.strictObject({
    type: z.literal("download"),
    ...element,
    maxBytes: z.number().int().min(1).max(MAX_ARTIFACT_BYTES),
  }),
] as const;
const computer = [
  z.strictObject({
    type: z.literal("pointer"),
    observationId,
    x: coordinate,
    y: coordinate,
    button: z.enum(["left", "right"]),
  }),
  z.strictObject({
    type: z.literal("type"),
    observationId,
    text: z.string().max(4096),
  }),
  z.strictObject({ type: z.literal("press"), observationId, key }),
  z.strictObject({
    type: z.literal("transfer"),
    direction: z.enum(["import", "export"]),
    artifactId: identifier,
    maxBytes: z.number().int().min(1).max(MAX_ARTIFACT_BYTES),
  }),
] as const;

export const BrowserOperationSchema = z.discriminatedUnion("type", [
  ...lifecycle,
  z.strictObject({
    type: z.literal("observe"),
    view: z.enum(["dom", "accessibility", "screenshot"]),
  }),
  ...browser,
]);
export const ComputerOperationSchema = z.discriminatedUnion("type", [
  ...lifecycle,
  screenshot,
  ...computer,
]);
export const BrowserRequestSchema = z.strictObject({
  version: z.literal(DRIVER_PROTOCOL_VERSION),
  operation: BrowserOperationSchema,
});
export const ComputerRequestSchema = z.strictObject({
  version: z.literal(DRIVER_PROTOCOL_VERSION),
  operation: ComputerOperationSchema,
});

export type BrowserOperation = z.infer<typeof BrowserOperationSchema>;
export type ComputerOperation = z.infer<typeof ComputerOperationSchema>;
export type DriverOperation = BrowserOperation | ComputerOperation;

const lifecycleCapabilities = [
  "provision",
  "start",
  "checkpoint",
  "suspend",
  "resume",
  "terminate",
] as const;
export const browserCapabilities = Object.freeze([
  ...lifecycleCapabilities,
  "observe.dom",
  "observe.accessibility",
  "observe.screenshot",
  "navigate",
  "click",
  "type",
  "press",
  "download",
] as const);
export const computerCapabilities = Object.freeze([
  ...lifecycleCapabilities,
  "observe.screenshot",
  "pointer",
  "type",
  "press",
  "transfer",
] as const);
const capability = z.enum([...browserCapabilities, "pointer", "transfer"]);
export type DriverCapability = z.infer<typeof capability>;

export const DriverDeclarationSchema = z
  .strictObject({
    protocolVersions: z
      .array(z.string().regex(/^[1-9][0-9]{0,3}$/))
      .min(1)
      .max(16),
    capabilities: z.array(capability).min(1).max(32),
  })
  .refine(
    (value) =>
      new Set(value.protocolVersions).size === value.protocolVersions.length &&
      new Set(value.capabilities).size === value.capabilities.length,
    "Duplicate declaration entries",
  );
export type DriverDeclaration = z.infer<typeof DriverDeclarationSchema>;

export const TrustedScopeSchema = z.strictObject({
  workspaceId: identifier,
  sessionId: identifier,
  workerId: identifier,
  allowedOrigins: z.array(webOrigin).max(32),
  importArtifacts: z.array(identifier).max(128),
  exportArtifacts: z.array(identifier).max(128),
});
export type TrustedScope = z.infer<typeof TrustedScopeSchema>;
export type ComputeHandle = Readonly<{
  workspaceId: string;
  sessionId: string;
  workerId: string;
  kind: "browser" | "computer";
  version: typeof DRIVER_PROTOCOL_VERSION;
}>;

export const CorrelationIdSchema = identifier;
export const GatewayDecisionSchema = z.strictObject({
  decision: z.enum(["allow", "deny"]),
  evidenceRef: identifier,
});
export type GatewayDecision = z.infer<typeof GatewayDecisionSchema>;

const artifact = z.strictObject({
  id: identifier,
  mediaType: z.enum(["image/png", "image/jpeg", "application/octet-stream"]),
  bytes: z.number().int().min(1).max(MAX_ARTIFACT_BYTES),
});
const node = z.strictObject({
  id: identifier,
  role: z.string().min(1).max(64),
  name: smallText,
});
const nodes = z
  .array(node)
  .max(MAX_OBSERVATION_NODES)
  .refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
    "Duplicate element IDs",
  );

export const DriverResultSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ack"), origin: webOrigin.optional() }),
  z.strictObject({ type: z.literal("checkpoint"), checkpointRef: identifier }),
  z.strictObject({
    type: z.literal("dom"),
    observationId,
    origin: webOrigin,
    nodes,
  }),
  z.strictObject({
    type: z.literal("accessibility"),
    observationId,
    origin: webOrigin,
    nodes,
  }),
  z.strictObject({
    type: z.literal("screenshot"),
    observationId,
    origin: webOrigin.optional(),
    width: dimension,
    height: dimension,
    artifact,
  }),
  z.strictObject({ type: z.literal("artifact"), artifact }),
]);
export type DriverResult = z.infer<typeof DriverResultSchema>;
export type Observation = Extract<DriverResult, { observationId: string }>;
export type ObservationTrust = "EXTERNAL_WEB" | "COMPUTER_SCREEN";
export type CheckedDriverResult =
  | Exclude<DriverResult, Observation>
  | (Observation & { trust: ObservationTrust });

export type ReadonlyScope = Readonly<
  Omit<TrustedScope, "allowedOrigins" | "importArtifacts" | "exportArtifacts">
> & {
  readonly allowedOrigins: readonly string[];
  readonly importArtifacts: readonly string[];
  readonly exportArtifacts: readonly string[];
};
export interface DriverContext {
  readonly handle: ComputeHandle;
  readonly scope: ReadonlyScope;
  readonly correlationId: string;
  readonly evidenceRef: string;
  readonly signal: AbortSignal;
}
export interface BrowserDriver {
  readonly kind: "browser";
  readonly declaration: DriverDeclaration;
  execute(
    operation: Readonly<BrowserOperation>,
    context: DriverContext,
  ): Promise<DriverResult>;
}
export interface ComputerDriver {
  readonly kind: "computer";
  readonly declaration: DriverDeclaration;
  execute(
    operation: Readonly<ComputerOperation>,
    context: DriverContext,
  ): Promise<DriverResult>;
}
export type ComputeDriver = BrowserDriver | ComputerDriver;

export interface DriverIntent {
  readonly handle: ComputeHandle;
  readonly scope: ReadonlyScope;
  readonly correlationId: string;
  readonly capability: DriverCapability;
  readonly operation: Readonly<DriverOperation>;
}
export interface DriverOutcome {
  readonly handle: ComputeHandle;
  readonly correlationId: string;
  readonly evidenceRef: string;
  readonly capability: DriverCapability;
  readonly status: "completed" | "not_dispatched" | "uncertain";
}
/** Trusted application port. Authorize must durably record the exact intent before returning allow.
 * recordOutcome completes that audit entry. The runtime adapter is responsible for policy,
 * confirmation, tenant permissions, credentials, fencing, and durable storage. */
export interface CapabilityGateway {
  authorize(
    intent: DriverIntent,
    signal: AbortSignal,
  ): Promise<GatewayDecision>;
  recordOutcome(outcome: DriverOutcome, signal: AbortSignal): Promise<void>;
}
export interface ExecutionContext {
  /** Supplied by trusted runtime, not by the model/tool input. */
  readonly correlationId: string;
  readonly signal?: AbortSignal;
}
export interface DriverExecutionResult {
  readonly correlationId: string;
  readonly evidenceRef: string;
  readonly result: CheckedDriverResult;
}

export type DriverState =
  "new" | "provisioned" | "running" | "suspended" | "uncertain" | "terminated";
export type DriverErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_SCOPE"
  | "INCOMPATIBLE_VERSION"
  | "INVALID_DECLARATION"
  | "UNDECLARED_CAPABILITY"
  | "INVALID_STATE"
  | "SCOPE_DENIED"
  | "POLICY_DENIED"
  | "POLICY_FAILED"
  | "BUSY"
  | "DUPLICATE_CORRELATION"
  | "REQUEST_LIMIT"
  | "CANCELLED"
  | "TIMEOUT"
  | "DRIVER_TRANSIENT"
  | "DRIVER_PERMANENT"
  | "INVALID_RESULT"
  | "AUDIT_FAILED";

export class DriverFailure extends Error {
  constructor(readonly classification: "transient" | "permanent") {
    super(classification);
  }
}
export class DriverContractError extends Error {
  readonly retryable = false;
  constructor(
    readonly code: DriverErrorCode,
    readonly effect: "not_dispatched" | "uncertain" = "not_dispatched",
    readonly correlationId?: string,
    readonly evidenceRef?: string,
  ) {
    super(code);
    this.name = "DriverContractError";
  }
}
