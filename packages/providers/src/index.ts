import type { ModelMessage } from "@remcod/core";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
} from "@remcod/model-router";
import {
  createId,
  type JsonValue,
  type ToolCall,
  type Usage,
} from "@remcod/protocol";

const endpoint = "https://api.anthropic.com/v1/messages";
const defaultBodyBytes = 1024 * 1024;
const maximumBodyBytes = 4 * defaultBodyBytes;
const toolName = /^[A-Za-z0-9_-]{1,64}$/;
const callId = /^[A-Za-z0-9_-]{1,256}$/;

export const anthropicMessagesCapabilities = Object.freeze({
  messages: true,
  clientTools: true,
  structuredOutput: true,
  streaming: false,
  multimodal: false,
  extendedThinking: false,
  serverTools: false,
  fallback: false,
} as const);

export type ProviderErrorKind =
  | "configuration"
  | "cancelled"
  | "budget"
  | "authentication"
  | "rate_limit"
  | "overloaded"
  | "request_rejected"
  | "transport"
  | "invalid_response"
  | "unsupported_response"
  | "invalid_output";

export class AnthropicProviderError extends Error {
  readonly code:
    | "PROVIDER_FAILED"
    | "CANCELLED"
    | "BUDGET_EXCEEDED"
    | "STRUCTURED_OUTPUT_INVALID";
  readonly retryable: boolean;

  constructor(
    readonly kind: ProviderErrorKind,
    readonly status?: number,
  ) {
    // Never propagate provider bodies, credential errors, or transport causes.
    super("Anthropic Messages: " + kind);
    this.name = kind === "cancelled" ? "AbortError" : "AnthropicProviderError";
    this.code =
      kind === "cancelled"
        ? "CANCELLED"
        : kind === "budget"
          ? "BUDGET_EXCEEDED"
          : kind === "invalid_output"
            ? "STRUCTURED_OUTPUT_INVALID"
            : "PROVIDER_FAILED";
    // Only explicit rejection statuses, not ambiguous network failures.
    this.retryable = kind === "rate_limit" || kind === "overloaded";
  }
}

export interface AnthropicMessagesOptions {
  readonly id: string;
  // Supply an authorized, server-side credential resolver at composition time.
  readonly getCredential: (options: {
    signal: AbortSignal;
  }) => string | Promise<string>;
  // No global transport or environment credentials are read by this package.
  readonly fetch: typeof fetch;
  readonly maxResponseBytes?: number;
  readonly maxRequestBytes?: number;
}

function fail(kind: ProviderErrorKind): never {
  throw new AnthropicProviderError(kind);
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) fail("cancelled");
}

// Also stop waiting for an injected implementation that ignores its signal.
// A late fetch response is disposed by the fetch operation below.
function abortable<T>(
  operation: () => T | Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  checkAbort(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new AnthropicProviderError("cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        checkAbort(signal);
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Validate parsed JSON without a deep recursive descent or nonfinite numbers.
function isBoundedJson(value: unknown): value is JsonValue {
  const todo: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 0;
  while (todo.length > 0) {
    const entry = todo.pop()!;
    if (++visited > 100_000 || entry.depth > 64) return false;
    const node = entry.value;
    if (node === null || typeof node === "string" || typeof node === "boolean")
      continue;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) return false;
      continue;
    }
    if (
      !Array.isArray(node) &&
      !(
        isRecord(node) &&
        (Object.getPrototypeOf(node) === Object.prototype ||
          Object.getPrototypeOf(node) === null)
      )
    )
      return false;
    for (const child of Object.values(node))
      todo.push({ value: child, depth: entry.depth + 1 });
  }
  return true;
}

type TextBlock = { type: "text"; text: string };
type ToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: JsonValue;
};
type ToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
};
type Block = TextBlock | ToolUseBlock | ToolResultBlock;
type WireMessage = { role: "user" | "assistant"; content: Block[] };

function textValue(value: JsonValue): string {
  if (!isBoundedJson(value)) fail("configuration");
  return typeof value === "string" && value !== ""
    ? value
    : JSON.stringify(value);
}

function normalizedCall(value: unknown, failure: ProviderErrorKind): ToolCall {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !callId.test(value.id) ||
    typeof value.name !== "string" ||
    !toolName.test(value.name) ||
    !isRecord(value.input) ||
    !isBoundedJson(value.input)
  )
    fail(failure);
  return {
    id: createId("ToolCallId", value.id),
    name: value.name,
    input: value.input,
  };
}

function encodeHistory(
  messages: readonly ModelMessage[],
  names: ReadonlySet<string>,
) {
  const system: TextBlock[] = [];
  const wire: WireMessage[] = [];
  const historyIds = new Set<string>();
  let pending = new Set<string>();
  const append = (role: WireMessage["role"], blocks: Block[]) => {
    const last = wire.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else wire.push({ role, content: blocks });
  };

  for (const message of messages) {
    if (message.role === "tool") {
      if (
        typeof message.toolCallId !== "string" ||
        !pending.delete(message.toolCallId)
      )
        fail("configuration");
      append("user", [
        {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content: textValue(message.content),
        },
      ]);
      continue;
    }
    if (pending.size > 0 || message.toolCallId !== undefined)
      fail("configuration");
    if (message.role === "system") {
      if (wire.length > 0 || typeof message.content !== "string")
        fail("configuration");
      if (message.content !== "")
        system.push({ type: "text", text: message.content });
      continue;
    }
    if (
      message.role === "assistant" &&
      isRecord(message.content) &&
      Object.hasOwn(message.content, "toolCalls")
    ) {
      if (
        Object.keys(message.content).length !== 1 ||
        !Array.isArray(message.content.toolCalls) ||
        message.content.toolCalls.length === 0
      )
        fail("configuration");
      const calls = message.content.toolCalls.map((call) =>
        normalizedCall(call, "configuration"),
      );
      pending = new Set<string>();
      for (const call of calls) {
        if (historyIds.has(call.id) || !names.has(call.name))
          fail("configuration");
        historyIds.add(call.id);
        pending.add(call.id);
      }
      append(
        "assistant",
        calls.map((call) => ({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.input,
        })),
      );
    } else if (message.role === "user" || message.role === "assistant") {
      append(message.role, [
        { type: "text", text: textValue(message.content) },
      ]);
    } else {
      fail("configuration");
    }
  }
  // This portable seam always requests a fresh response, not an assistant prefill.
  if (
    pending.size !== 0 ||
    wire[0]?.role !== "user" ||
    wire.at(-1)?.role !== "user"
  )
    fail("configuration");
  return { system, wire, historyIds };
}

// Deliberately conservative native JSON-output subset. Do not silently relax
// constraints or accept a remote/recursive reference: the portable contract
// carries the original schema, and the runtime is the semantic validator.
function structuredSchema(schema: unknown): JsonValue {
  if (!isRecord(schema) || !isBoundedJson(schema)) fail("configuration");
  const primitive = (value: unknown) =>
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string";

  const scalarType = (type: unknown): boolean =>
    typeof type === "string" &&
    ["string", "number", "integer", "boolean", "null"].includes(type);

  function visit(node: unknown, root = false): JsonValue {
    if (!isRecord(node)) fail("configuration");
    const allowed = new Set(["title", "description"]);
    for (const key of ["title", "description"]) {
      if (Object.hasOwn(node, key) && typeof node[key] !== "string")
        fail("configuration");
    }
    if (root && Object.hasOwn(node, "$schema")) {
      if (node.$schema !== "https://json-schema.org/draft/2020-12/schema")
        fail("configuration");
      allowed.add("$schema");
    }
    let children: Readonly<Record<string, JsonValue>> = {};
    if (Object.hasOwn(node, "anyOf")) {
      allowed.add("anyOf");
      if (
        !Array.isArray(node.anyOf) ||
        node.anyOf.length < 1 ||
        node.anyOf.length > 16
      )
        fail("configuration");
      children = { anyOf: node.anyOf.map((part) => visit(part)) };
    } else {
      allowed.add("type");
      allowed.add("const");
      allowed.add("enum");
      if (Object.hasOwn(node, "const") && !primitive(node.const))
        fail("configuration");
      if (
        Object.hasOwn(node, "enum") &&
        (!Array.isArray(node.enum) ||
          node.enum.length < 1 ||
          !node.enum.every(primitive))
      )
        fail("configuration");
      if (node.type === "object") {
        allowed.add("properties");
        allowed.add("required");
        allowed.add("additionalProperties");
        if (
          node.additionalProperties !== false ||
          (node.properties !== undefined && !isRecord(node.properties))
        )
          fail("configuration");
        const properties = node.properties ?? {};
        if (
          node.required !== undefined &&
          (!Array.isArray(node.required) ||
            !node.required.every(
              (name) =>
                typeof name === "string" && Object.hasOwn(properties, name),
            ) ||
            new Set(node.required).size !== node.required.length)
        )
          fail("configuration");
        children = {
          properties: Object.fromEntries(
            Object.entries(properties).map(([name, child]) => [
              name,
              visit(child),
            ]),
          ),
        };
      } else if (node.type === "array") {
        allowed.add("items");
        allowed.add("minItems");
        if (
          node.minItems !== undefined &&
          node.minItems !== 0 &&
          node.minItems !== 1
        )
          fail("configuration");
        children = { items: visit(node.items) };
      } else if (
        !scalarType(node.type) &&
        !(
          Array.isArray(node.type) &&
          node.type.length > 0 &&
          node.type.length <= 5 &&
          node.type.every(scalarType) &&
          new Set(node.type).size === node.type.length
        )
      ) {
        fail("configuration");
      }
    }
    if (Object.keys(node).some((key) => !allowed.has(key)))
      fail("configuration");
    // Discard only the recognized root dialect annotation, not constraints.
    return {
      ...Object.fromEntries(
        Object.entries(node).filter(([key]) => key !== "$schema"),
      ),
      ...children,
    } as JsonValue;
  }
  return visit(schema, true);
}

function encodeRequest(request: ModelRequest, limit: number) {
  if (typeof request.model !== "string" || !request.model.trim())
    fail("configuration");
  const remaining = request.remaining;
  if (
    !Number.isSafeInteger(remaining.maxOutputTokens) ||
    !Number.isSafeInteger(remaining.maxInputTokens) ||
    !Number.isSafeInteger(remaining.maxToolCalls) ||
    remaining.maxToolCalls < 0
  )
    fail("configuration");
  if (remaining.maxOutputTokens <= 0 || remaining.maxInputTokens <= 0)
    fail("budget");

  const names = new Set<string>();
  const tools = request.tools.map((tool) => {
    if (
      typeof tool.name !== "string" ||
      !toolName.test(tool.name) ||
      names.has(tool.name) ||
      typeof tool.description !== "string" ||
      !isRecord(tool.inputSchema) ||
      tool.inputSchema.type !== "object" ||
      !isBoundedJson(tool.inputSchema)
    )
      fail("configuration");
    names.add(tool.name);
    return {
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    };
  });
  const { system, wire, historyIds } = encodeHistory(request.messages, names);
  const outputSchema =
    request.outputSchema === undefined
      ? undefined
      : structuredSchema(request.outputSchema);
  const maxToolCalls = remaining.maxToolCalls;
  const body = JSON.stringify({
    model: request.model,
    max_tokens: remaining.maxOutputTokens,
    stream: false,
    ...(system.length > 0 ? { system } : {}),
    messages: wire,
    ...(tools.length > 0
      ? {
          tools,
          ...(maxToolCalls === 0 ? { tool_choice: { type: "none" } } : {}),
        }
      : {}),
    ...(outputSchema !== undefined
      ? {
          output_config: {
            format: { type: "json_schema", schema: outputSchema },
          },
        }
      : {}),
  });
  if (new TextEncoder().encode(body).byteLength > limit) fail("configuration");
  return {
    body,
    names,
    historyIds,
    maxToolCalls,
    structured: outputSchema !== undefined,
  };
}

function disposeBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function statusError(status: number): AnthropicProviderError {
  const kind =
    status === 401 || status === 403
      ? "authentication"
      : status === 429
        ? "rate_limit"
        : status === 529
          ? "overloaded"
          : status >= 500 || status === 408
            ? "transport"
            : "request_rejected";
  return new AnthropicProviderError(kind, status);
}

async function readJson(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<unknown> {
  const type = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  const length = response.headers.get("content-length");
  if (
    type !== "application/json" ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) ||
    !response.body ||
    response.bodyUsed ||
    response.body.locked
  ) {
    disposeBody(response);
    fail("invalid_response");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  let count = 0;
  let completed = false;
  try {
    while (true) {
      const item = await abortable(() => reader.read(), signal);
      checkAbort(signal);
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit || ++count > 65_536) fail("invalid_response");
      chunks.push(decoder.decode(item.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    completed = true;
    return JSON.parse(chunks.join(""));
  } catch (error) {
    if (signal.aborted) fail("cancelled");
    if (error instanceof AnthropicProviderError) throw error;
    fail("invalid_response");
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    // An abort race can leave an outstanding read; cancel settles it.
    reader.releaseLock();
  }
}

function counter(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    fail("invalid_response");
  return value;
}

function normalizedUsage(value: unknown): Usage {
  if (!isRecord(value)) fail("invalid_response");
  const inputTokens =
    counter(value.input_tokens) +
    (value.cache_creation_input_tokens == null
      ? 0
      : counter(value.cache_creation_input_tokens)) +
    (value.cache_read_input_tokens == null
      ? 0
      : counter(value.cache_read_input_tokens));
  const outputTokens = counter(value.output_tokens);
  const totalTokens = inputTokens + outputTokens;
  if (!Number.isSafeInteger(totalTokens)) fail("invalid_response");
  return { inputTokens, outputTokens, totalTokens };
}

function decodeResponse(
  value: unknown,
  encoded: ReturnType<typeof encodeRequest>,
): ModelResponse {
  if (
    !isRecord(value) ||
    !isBoundedJson(value) ||
    value.type !== "message" ||
    value.role !== "assistant" ||
    !Array.isArray(value.content)
  )
    fail("invalid_response");
  const usage = normalizedUsage(value.usage);
  const calls: ToolCall[] = [];
  const ids = new Set(encoded.historyIds);
  const texts: string[] = [];
  for (const block of value.content) {
    if (!isRecord(block)) fail("invalid_response");
    if (block.type === "text") {
      if (typeof block.text !== "string") fail("invalid_response");
      texts.push(block.text);
    } else if (block.type === "tool_use") {
      const call = normalizedCall(block, "invalid_response");
      if (ids.has(call.id) || !encoded.names.has(call.name))
        fail("invalid_response");
      ids.add(call.id);
      calls.push(call);
    } else {
      // The portable contract has no field for thinking, server tools or media.
      fail("unsupported_response");
    }
  }
  if (
    value.stop_reason === "tool_use" &&
    calls.length > 0 &&
    encoded.maxToolCalls >= calls.length
  ) {
    // ModelResponse has no simultaneous text + calls form. Only calls cross this seam.
    return { kind: "tool_calls", calls, usage };
  }
  if (value.stop_reason !== "end_turn" || calls.length > 0)
    fail("unsupported_response");
  const text = texts.join("");
  if (!encoded.structured) return { kind: "message", content: text, usage };
  let output: unknown;
  try {
    output = JSON.parse(text);
  } catch {
    fail("invalid_output");
  }
  if (!isBoundedJson(output)) fail("invalid_output");
  // The runtime owns semantic validation against the original agent schema.
  return { kind: "message", content: output, usage };
}

function byteLimit(value: number | undefined): number {
  const limit = value ?? defaultBodyBytes;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximumBodyBytes)
    fail("configuration");
  return limit;
}

export class AnthropicMessagesProvider implements ModelProvider {
  readonly id: string;
  readonly capabilities = anthropicMessagesCapabilities;
  readonly #fetch: typeof fetch;
  readonly #getCredential: AnthropicMessagesOptions["getCredential"];
  readonly #maxResponseBytes: number;
  readonly #maxRequestBytes: number;

  constructor(options: AnthropicMessagesOptions) {
    if (
      typeof options.id !== "string" ||
      !options.id.trim() ||
      typeof options.fetch !== "function" ||
      typeof options.getCredential !== "function"
    )
      fail("configuration");
    this.id = options.id;
    this.#fetch = options.fetch;
    this.#getCredential = options.getCredential;
    this.#maxResponseBytes = byteLimit(options.maxResponseBytes);
    this.#maxRequestBytes = byteLimit(options.maxRequestBytes);
  }

  async generate(
    request: ModelRequest,
    { signal }: { signal: AbortSignal },
  ): Promise<ModelResponse> {
    checkAbort(signal);
    let encoded: ReturnType<typeof encodeRequest>;
    try {
      encoded = encodeRequest(request, this.#maxRequestBytes);
    } catch (error) {
      if (error instanceof AnthropicProviderError) throw error;
      fail("configuration");
    }
    let credential: string;
    try {
      credential = await abortable(
        () => this.#getCredential({ signal }),
        signal,
      );
      checkAbort(signal);
      if (
        typeof credential !== "string" ||
        credential.length === 0 ||
        credential.length > 4096 ||
        !/^[\x21-\x7e]+$/.test(credential)
      )
        fail("authentication");
    } catch {
      if (signal.aborted) fail("cancelled");
      fail("authentication");
    }

    let response: Response;
    try {
      const transport = this.#fetch;
      response = await abortable(async () => {
        const result = await transport(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": credential,
            "anthropic-version": "2023-06-01",
          },
          body: encoded.body,
          redirect: "error",
          signal,
        });
        if (!(result instanceof Response)) fail("transport");
        if (signal.aborted) {
          disposeBody(result);
          fail("cancelled");
        }
        return result;
      }, signal);
      if (signal.aborted) {
        disposeBody(response);
        fail("cancelled");
      }
    } catch {
      if (signal.aborted) fail("cancelled");
      fail("transport");
    }
    if (response.redirected) {
      disposeBody(response);
      fail("transport");
    }
    if (response.status !== 200) {
      disposeBody(response);
      throw statusError(response.status);
    }
    const value = await readJson(response, this.#maxResponseBytes, signal);
    checkAbort(signal);
    return decodeResponse(value, encoded);
  }
}
