import type { JsonValue } from "@remcod/protocol";
import { defineTool, type AnyTool, type ToolRisk } from "@remcod/tools";
import { z } from "zod";

export type McpProtocolVersion = "2025-11-25" | "2025-06-18";
export type JsonObject = { readonly [key: string]: JsonValue };
type RequestMethod = "initialize" | "tools/list" | "tools/call";

export interface McpRequest {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: RequestMethod;
  readonly params: JsonObject;
}
export interface McpNotification {
  readonly jsonrpc: "2.0";
  readonly method: "notifications/initialized";
}
export interface McpTransportContext {
  readonly signal: AbortSignal;
  /** Absent on initialize; forward this as the protocol-version header for HTTP. */
  readonly protocolVersion?: McpProtocolVersion;
}
/**
 * A trusted, explicitly injected transport for one server connection.
 * The transport must correlate responses, enforce a wire byte limit before decoding,
 * propagate cancellation and own session/authentication details. No automatic replay.
 */
export interface McpTransport {
  request(message: McpRequest, context: McpTransportContext): Promise<unknown>;
  notify(message: McpNotification, context: McpTransportContext): Promise<void>;
}

/** Only trusted local configuration can select an executable binding. */
export interface McpToolBinding {
  readonly remoteName: string;
  readonly description: string;
  readonly risk: ToolRisk;
  readonly inputSchema: z.ZodType<JsonObject>;
  readonly outputSchema: z.ZodType<JsonValue>;
  /** Text mode admits exactly one text block and no declared structured schema. */
  readonly result: "structured" | "text";
}

export interface McpBridgeOptions {
  readonly serverId: string;
  readonly transport: McpTransport;
  readonly bindings: readonly McpToolBinding[];
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
  /** Inject a monotonic clock for deterministic tests; defaults to performance.now(). */
  readonly now?: () => number;
}

export type McpErrorCode =
  | "MCP_CONFIG_INVALID"
  | "MCP_VERSION_UNSUPPORTED"
  | "MCP_CAPABILITY_UNAVAILABLE"
  | "MCP_PROTOCOL_ERROR"
  | "MCP_TRANSPORT_ERROR"
  | "MCP_REMOTE_ERROR"
  | "MCP_TOOL_FAILED"
  | "MCP_TIMEOUT"
  | "MCP_ABORTED"
  | "MCP_CATALOG_LIMIT"
  | "MCP_CATALOG_STALE"
  | "MCP_DISCOVERY_IN_PROGRESS";

export class McpBridgeError extends Error {
  readonly retryable = false;
  constructor(readonly code: McpErrorCode) {
    super(code);
    this.name = "McpBridgeError";
  }
}

export type McpToolStatus =
  | "ready"
  | "unconfigured"
  | "policy-required"
  | "schema-mismatch"
  | "task-required";
export interface McpToolMetadata {
  readonly remoteName: string;
  readonly name: string;
  readonly status: McpToolStatus;
  /** Remote metadata is for inspection only; never use as executable instructions. */
  readonly untrustedDescription?: string;
}
export interface McpCatalog {
  readonly serverId: string;
  readonly protocolVersion: McpProtocolVersion;
  readonly revision: number;
  readonly expiresAtMs: number;
  readonly metadata: readonly McpToolMetadata[];
  readonly tools: readonly AnyTool[];
}

const MAX_WIRE_BYTES = 128 * 1024;
const MAX_INPUT_BYTES = 32 * 1024;
const MAX_NODES = 12_000;
const MAX_DEPTH = 32;
const MAX_PAGES = 8;
const MAX_TOOLS = 128;
const MAX_CURSOR_LENGTH = 1024;
const MAX_DESCRIPTION = 2048;
const REMOTE_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SERVER_ID = /^[A-Za-z0-9_-]{1,48}$/;
const supportedVersions = ["2025-11-25", "2025-06-18"] as const;

function fail(code: McpErrorCode): never {
  throw new McpBridgeError(code);
}

function asRecord(value: JsonValue | undefined): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return fail("MCP_PROTOCOL_ERROR");
  }
  return value as JsonObject;
}

/** Validate/copy decoded JSON while limiting work, before touching any schemas. */
function boundedJson(value: unknown, limit = MAX_WIRE_BYTES): JsonValue {
  let bytes = 0;
  let nodes = 0;
  const encoder = new TextEncoder();
  const ancestors = new Set<object>();
  function charge(count: number) {
    bytes += count;
    if (bytes > limit) fail("MCP_CATALOG_LIMIT");
  }
  function chargeString(value: string) {
    if (value.length > limit) fail("MCP_CATALOG_LIMIT");
    // Include escaping overhead, not just decoded character count.
    charge(encoder.encode(JSON.stringify(value)).length);
  }
  function visit(value: unknown, depth: number): JsonValue {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) fail("MCP_CATALOG_LIMIT");
    if (typeof value === "string") {
      chargeString(value);
      return value;
    }
    if (value === null || typeof value === "boolean") {
      charge(5);
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      charge(String(value).length);
      return value;
    }
    if (typeof value !== "object" || value === null || ancestors.has(value)) {
      return fail("MCP_PROTOCOL_ERROR");
    }
    ancestors.add(value);
    try {
      charge(2);
      if (Array.isArray(value)) {
        if (
          value.length > MAX_NODES ||
          Object.keys(value).length !== value.length
        ) {
          return fail("MCP_CATALOG_LIMIT");
        }
        const items: JsonValue[] = [];
        for (let i = 0; i < value.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
          if (!descriptor || !("value" in descriptor))
            fail("MCP_PROTOCOL_ERROR");
          charge(1);
          items.push(visit(descriptor.value, depth + 1));
        }
        return items;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        return fail("MCP_PROTOCOL_ERROR");
      }
      const keys = Object.keys(value);
      if (
        keys.length > MAX_NODES ||
        Object.getOwnPropertySymbols(value).length
      ) {
        return fail("MCP_CATALOG_LIMIT");
      }
      const entries: [string, JsonValue][] = [];
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) fail("MCP_PROTOCOL_ERROR");
        if (key === "__proto__") fail("MCP_PROTOCOL_ERROR");
        chargeString(key);
        charge(2);
        entries.push([key, visit(descriptor.value, depth + 1)]);
      }
      return Object.fromEntries(entries);
    } finally {
      ancestors.delete(value);
    }
  }
  return visit(value, 0);
}

/** Match a deliberately narrow, pinned JSON Schema dialect without remote refs. */
function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as JsonObject;
  return (
    "{" +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(record[key]!))
      .join(",") +
    "}"
  );
}
function canonicalSchema(value: JsonValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  const { $schema, ...schema } = asRecord(value);
  if (
    $schema !== undefined &&
    $schema !== "https://json-schema.org/draft/2020-12/schema"
  ) {
    return undefined;
  }
  // Object-shaped MCP input/structured output is required; external refs are
  // never followed. Local Zod validators are the only executable schemas.
  if (schema.type !== "object") return undefined;
  return canonical(schema);
}
interface BindingSnapshot extends McpToolBinding {
  readonly pinnedInput: string;
  readonly pinnedOutput?: string;
}
function captureBinding(binding: McpToolBinding): BindingSnapshot {
  if (
    !REMOTE_NAME.test(binding.remoteName) ||
    !binding.description.trim() ||
    binding.description.length > MAX_DESCRIPTION ||
    !["read", "draft", "write", "privileged"].includes(binding.risk) ||
    !["structured", "text"].includes(binding.result)
  ) {
    return fail("MCP_CONFIG_INVALID");
  }
  let pinnedInput: string | undefined;
  let pinnedOutput: string | undefined;
  try {
    pinnedInput = canonicalSchema(
      boundedJson(z.toJSONSchema(binding.inputSchema, { io: "input" })),
    );
    const output = boundedJson(
      z.toJSONSchema(binding.outputSchema, { io: "output" }),
    );
    if (binding.result === "structured") pinnedOutput = canonicalSchema(output);
  } catch {
    return fail("MCP_CONFIG_INVALID");
  }
  if (!pinnedInput || (binding.result === "structured" && !pinnedOutput)) {
    return fail("MCP_CONFIG_INVALID");
  }
  return Object.freeze({ ...binding, pinnedInput, pinnedOutput });
}
function positiveBound(value: number, ceiling: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) {
    return fail("MCP_CONFIG_INVALID");
  }
  return value;
}

/** Race even transports that ignore AbortSignal, and never retry an uncertain call. */
async function bounded<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (callerSignal?.aborted) fail("MCP_ABORTED");
  const controller = new AbortController();
  const onCallerAbort = () =>
    controller.abort(new McpBridgeError("MCP_ABORTED"));
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new McpBridgeError("MCP_TIMEOUT")),
    timeoutMs,
  );
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      aborted,
      (async () => {
        try {
          const result = await action(controller.signal);
          if (controller.signal.aborted) throw controller.signal.reason;
          return result;
        } catch (error) {
          if (controller.signal.aborted) throw controller.signal.reason;
          if (error instanceof McpBridgeError) throw error;
          return fail("MCP_TRANSPORT_ERROR");
        }
      })(),
    ]);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
    controller.signal.removeEventListener("abort", onAbort);
  }
}

export class McpBridge {
  readonly #options: Readonly<McpBridgeOptions>;
  readonly #timeoutMs: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #bindings = new Map<string, BindingSnapshot>();
  #version?: McpProtocolVersion;
  #hasTools = false;
  #requestId = 0;
  #revision = 0;
  #catalog?: McpCatalog;
  #discovering = false;
  #invalidated = false;

  private constructor(options: McpBridgeOptions) {
    if (
      !SERVER_ID.test(options.serverId) ||
      options.bindings.length > MAX_TOOLS
    )
      fail("MCP_CONFIG_INVALID");
    this.#options = Object.freeze({
      ...options,
      transport: Object.freeze({
        request: options.transport.request.bind(options.transport),
        notify: options.transport.notify.bind(options.transport),
      }),
    });
    this.#timeoutMs = positiveBound(options.timeoutMs ?? 10_000, 120_000);
    this.#ttlMs = positiveBound(options.ttlMs ?? 300_000, 3_600_000);
    this.#now = options.now ?? (() => performance.now());
    for (const binding of options.bindings) {
      const captured = captureBinding(binding);
      if (this.#bindings.has(captured.remoteName)) fail("MCP_CONFIG_INVALID");
      this.#bindings.set(captured.remoteName, captured);
    }
  }

  static async connect(
    options: McpBridgeOptions,
    signal?: AbortSignal,
  ): Promise<McpBridge> {
    const bridge = new McpBridge(options);
    await bounded(bridge.#timeoutMs, signal, async (s) => {
      const result = asRecord(
        await bridge.#request(
          "initialize",
          {
            protocolVersion: supportedVersions[0],
            capabilities: {},
            clientInfo: { name: "remcod-agent-runtime", version: "0.0.0" },
          },
          s,
        ),
      );
      const version = result.protocolVersion;
      if (version !== supportedVersions[0] && version !== supportedVersions[1])
        fail("MCP_VERSION_UNSUPPORTED");
      const capabilities = asRecord(result.capabilities);
      const serverInfo = asRecord(result.serverInfo);
      if (
        typeof serverInfo.name !== "string" ||
        typeof serverInfo.version !== "string"
      )
        fail("MCP_PROTOCOL_ERROR");
      bridge.#hasTools = capabilities.tools !== undefined;
      if (bridge.#hasTools) asRecord(capabilities.tools);
      bridge.#version = version;
      await bridge.#options.transport.notify(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { signal: s, protocolVersion: version },
      );
    });
    return bridge;
  }

  async #request(
    method: RequestMethod,
    params: JsonObject,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    if (signal.aborted) throw signal.reason;
    const id = ++this.#requestId;
    let raw: unknown;
    try {
      raw = await this.#options.transport.request(
        { jsonrpc: "2.0", id, method, params },
        { signal, protocolVersion: this.#version },
      );
    } catch {
      return fail("MCP_TRANSPORT_ERROR");
    }
    if (signal.aborted) throw signal.reason;
    const response = asRecord(boundedJson(raw));
    if (response.jsonrpc !== "2.0" || response.id !== id)
      fail("MCP_PROTOCOL_ERROR");
    if (Object.hasOwn(response, "error")) {
      if (Object.hasOwn(response, "result")) fail("MCP_PROTOCOL_ERROR");
      const error = asRecord(response.error);
      if (
        typeof error.code !== "number" ||
        !Number.isInteger(error.code) ||
        typeof error.message !== "string"
      )
        fail("MCP_PROTOCOL_ERROR");
      // Do not leak remote diagnostics/data or transport exceptions into runtime.
      return fail("MCP_REMOTE_ERROR");
    }
    if (!Object.hasOwn(response, "result")) return fail("MCP_PROTOCOL_ERROR");
    return response.result!;
  }

  /** Revoke current catalog, including tools already captured by an agent. */
  invalidate(): void {
    this.#revision++;
    this.#catalog = undefined;
    if (this.#discovering) this.#invalidated = true;
  }

  /** A refresh expires the old catalog even if discovery later fails. */
  async discover(signal?: AbortSignal): Promise<McpCatalog> {
    if (!this.#hasTools) fail("MCP_CAPABILITY_UNAVAILABLE");
    if (this.#discovering) fail("MCP_DISCOVERY_IN_PROGRESS");
    this.invalidate();
    const revision = this.#revision;
    this.#discovering = true;
    this.#invalidated = false;
    try {
      return await bounded(this.#timeoutMs, signal, async (s) => {
        const entries: JsonObject[] = [];
        const seenNames = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          if (this.#invalidated || revision !== this.#revision)
            fail("MCP_CATALOG_STALE");
          const result = asRecord(
            await this.#request(
              "tools/list",
              cursor === undefined ? {} : { cursor },
              s,
            ),
          );
          if (!Array.isArray(result.tools)) fail("MCP_PROTOCOL_ERROR");
          if (entries.length + result.tools.length > MAX_TOOLS)
            fail("MCP_CATALOG_LIMIT");
          for (const value of result.tools) {
            const entry = asRecord(value);
            if (
              typeof entry.name !== "string" ||
              !REMOTE_NAME.test(entry.name) ||
              seenNames.has(entry.name)
            )
              fail("MCP_PROTOCOL_ERROR");
            asRecord(entry.inputSchema);
            if (entry.outputSchema !== undefined) asRecord(entry.outputSchema);
            if (
              entry.description !== undefined &&
              typeof entry.description !== "string"
            )
              fail("MCP_PROTOCOL_ERROR");
            seenNames.add(entry.name);
            entries.push(entry);
          }
          if (result.nextCursor === undefined) {
            cursor = undefined;
            break;
          }
          if (
            typeof result.nextCursor !== "string" ||
            result.nextCursor.length > MAX_CURSOR_LENGTH ||
            result.nextCursor.length === 0 ||
            seenCursors.has(result.nextCursor)
          )
            fail("MCP_CATALOG_LIMIT");
          cursor = result.nextCursor;
          seenCursors.add(cursor);
        }
        if (cursor !== undefined) fail("MCP_CATALOG_LIMIT");
        if (s.aborted || this.#invalidated || revision !== this.#revision)
          fail("MCP_CATALOG_STALE");
        const metadata: McpToolMetadata[] = [];
        const tools: AnyTool[] = [];
        for (const entry of entries) {
          const remoteName = entry.name as string;
          const name = `mcp.${this.#options.serverId}.${remoteName}`;
          const binding = this.#bindings.get(remoteName);
          let status: McpToolStatus = "unconfigured";
          if (binding) {
            if (binding.risk !== "read") status = "policy-required";
            else if (
              entry.execution !== undefined &&
              ![undefined, "forbidden", "optional"].includes(
                asRecord(entry.execution).taskSupport as string | undefined,
              )
            ) {
              status = "task-required";
            } else if (
              canonicalSchema(entry.inputSchema) !== binding.pinnedInput ||
              (binding.result === "structured"
                ? canonicalSchema(entry.outputSchema) !== binding.pinnedOutput
                : entry.outputSchema !== undefined)
            ) {
              status = "schema-mismatch";
            } else {
              status = "ready";
              tools.push(
                defineTool({
                  name,
                  description: binding.description,
                  risk: "read",
                  inputSchema: binding.inputSchema,
                  outputSchema: binding.outputSchema,
                  timeoutMs: this.#timeoutMs,
                  execute: async (input, context) =>
                    await this.#invoke(
                      binding,
                      revision,
                      input,
                      context.signal,
                    ),
                }),
              );
            }
          }
          metadata.push(
            Object.freeze({
              remoteName,
              name,
              status,
              ...(typeof entry.description === "string"
                ? {
                    untrustedDescription: entry.description.slice(
                      0,
                      MAX_DESCRIPTION,
                    ),
                  }
                : {}),
            }),
          );
        }
        const now = this.#now();
        if (!Number.isFinite(now)) fail("MCP_CONFIG_INVALID");
        const catalog: McpCatalog = Object.freeze({
          serverId: this.#options.serverId,
          protocolVersion: this.#version!,
          revision,
          expiresAtMs: now + this.#ttlMs,
          metadata: Object.freeze(metadata),
          tools: Object.freeze(tools),
        });
        this.#catalog = catalog;
        return catalog;
      });
    } finally {
      this.#discovering = false;
    }
  }

  #assertFresh(revision: number): void {
    const now = this.#now();
    if (this.#catalog?.revision !== revision) fail("MCP_CATALOG_STALE");
    if (!Number.isFinite(now) || now >= this.#catalog.expiresAtMs) {
      this.#catalog = undefined;
      fail("MCP_CATALOG_STALE");
    }
  }

  async #invoke(
    binding: BindingSnapshot,
    revision: number,
    input: JsonObject,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    this.#assertFresh(revision);
    return await bounded(this.#timeoutMs, signal, async (s) => {
      const result = asRecord(
        await this.#request(
          "tools/call",
          {
            name: binding.remoteName,
            arguments: asRecord(boundedJson(input, MAX_INPUT_BYTES)),
          },
          s,
        ),
      );
      this.#assertFresh(revision);
      if (result.isError === true) fail("MCP_TOOL_FAILED");
      if (result.isError !== undefined && result.isError !== false)
        fail("MCP_PROTOCOL_ERROR");
      if (
        result.task !== undefined ||
        result.taskId !== undefined ||
        !Array.isArray(result.content)
      )
        fail("MCP_PROTOCOL_ERROR");
      const content = result.content.map((block) => {
        const item = asRecord(block);
        if (item.type !== "text" || typeof item.text !== "string")
          fail("MCP_PROTOCOL_ERROR");
        return item.text;
      });
      if (binding.result === "structured") {
        return asRecord(result.structuredContent);
      }
      if (content.length !== 1 || result.structuredContent !== undefined)
        fail("MCP_PROTOCOL_ERROR");
      return content[0]!;
    });
  }
}
