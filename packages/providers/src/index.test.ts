import { defineAgent, defaultRuntimeLimits } from "@remcod/core";
import { ProviderRegistry, type ModelRequest } from "@remcod/model-router";
import { createId } from "@remcod/protocol";
import { createInMemoryRuntimeStore, createRuntime } from "@remcod/runtime";
import { defineTool } from "@remcod/tools";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { AnthropicMessagesProvider } from "./index.js";

const signal = () => new AbortController().signal;
const usage = { input_tokens: 11, output_tokens: 7 };
const tool = {
  name: "add",
  description: "Adds two numbers",
  inputSchema: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
  },
} as const;
const request: ModelRequest = {
  model: "synthetic-claude",
  messages: [
    { role: "system", content: "Use the tool when asked." },
    { role: "user", content: { question: "2+3" } },
  ],
  tools: [tool],
  remaining: { ...defaultRuntimeLimits, maxOutputTokens: 123 },
};

const response = (
  content: unknown[],
  stop_reason = "end_turn",
  tokenUsage: unknown = usage,
) =>
  Response.json({
    type: "message",
    role: "assistant",
    content,
    stop_reason,
    usage: tokenUsage,
  });
const text = (value: string) => ({ type: "text", text: value });
const call = (
  id = "toolu_fixture",
  input: unknown = { a: 2, b: 3 },
  name = "add",
) => ({ type: "tool_use", id, name, input });

function fixture(
  respond: (...args: Parameters<typeof fetch>) => Response | Promise<Response>,
  overrides: Partial<
    ConstructorParameters<typeof AnthropicMessagesProvider>[0]
  > = {},
) {
  const transport = vi.fn(async (...args: Parameters<typeof fetch>) =>
    respond(...args),
  );
  const resolveCredential = vi.fn(() => "synthetic-secret");
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-test",
    fetch: transport,
    getCredential: resolveCredential,
    ...overrides,
  });
  return { provider, transport, resolveCredential };
}

function transmitted(f: ReturnType<typeof fixture>, index = 0) {
  const [url, options] = f.transport.mock.calls[index];
  return { url, options, body: JSON.parse(String(options?.body)) };
}

describe("Anthropic Messages provider seam", () => {
  it("uses injected credentials and fixed destination; normalizes text and cached token usage", async () => {
    const f = fixture(() =>
      response([text("hello"), text(" world")], "end_turn", {
        input_tokens: 3,
        cache_creation_input_tokens: 4,
        cache_read_input_tokens: 5,
        output_tokens: 6,
      }),
    );
    const callerSignal = signal();
    expect(
      await f.provider.generate(request, { signal: callerSignal }),
    ).toEqual({
      kind: "message",
      content: "hello world",
      usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
    });
    const sent = transmitted(f);
    expect(sent.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent.options).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: callerSignal,
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "synthetic-secret",
      },
    });
    expect(sent.body).toEqual({
      model: "synthetic-claude",
      max_tokens: 123,
      stream: false,
      system: [{ type: "text", text: "Use the tool when asked." }],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: '{"question":"2+3"}' }],
        },
      ],
      tools: [
        {
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema,
        },
      ],
    });
    expect(f.resolveCredential).toHaveBeenCalledWith({ signal: callerSignal });
    expect(JSON.stringify(sent.body)).not.toContain("synthetic-secret");
    expect(f.provider.capabilities).toMatchObject({
      clientTools: true,
      streaming: false,
      fallback: false,
    });
  });

  it("maps multiple calls and immediately groups correlated results, including null", async () => {
    const f = fixture(() =>
      response(
        [
          text("Using tools"),
          call("toolu_one"),
          call("toolu_two", { a: 8, b: 1 }),
        ],
        "tool_use",
      ),
    );
    const result = await f.provider.generate(request, { signal: signal() });
    expect(result).toEqual({
      kind: "tool_calls",
      calls: [
        { id: "toolu_one", name: "add", input: { a: 2, b: 3 } },
        { id: "toolu_two", name: "add", input: { a: 8, b: 1 } },
      ],
      usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
    });
    if (result.kind !== "tool_calls") throw Error("expected calls");
    f.transport.mockImplementationOnce(async () => response([text("done")]));
    const next: ModelRequest = {
      ...request,
      messages: [
        ...request.messages,
        { role: "assistant" as const, content: { toolCalls: result.calls } },
        {
          role: "tool" as const,
          toolCallId: result.calls[0].id,
          content: null,
        },
        {
          role: "tool" as const,
          toolCallId: result.calls[1].id,
          content: { sum: 9 },
        },
      ],
    };
    expect(await f.provider.generate(next, { signal: signal() })).toMatchObject(
      { kind: "message", content: "done" },
    );
    expect(transmitted(f, 1).body.messages.slice(-2)).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_one",
            name: "add",
            input: { a: 2, b: 3 },
          },
          {
            type: "tool_use",
            id: "toolu_two",
            name: "add",
            input: { a: 8, b: 1 },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_one", content: "null" },
          {
            type: "tool_result",
            tool_use_id: "toolu_two",
            content: '{"sum":9}',
          },
        ],
      },
    ]);
  });

  it("requests native structured output, returns parsed JSON, and rejects prose instead of guessing", async () => {
    const schema = {
      type: "object",
      properties: { answer: { type: "number" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const f = fixture(() => response([text('{"answer":5}')]));
    const structured = { ...request, outputSchema: schema };
    expect(
      await f.provider.generate(structured, { signal: signal() }),
    ).toMatchObject({ content: { answer: 5 } });
    expect(transmitted(f).body.output_config).toEqual({
      format: { type: "json_schema", schema },
    });
    f.transport.mockImplementationOnce(async () =>
      response([text("not JSON")]),
    );
    await expect(
      f.provider.generate(structured, { signal: signal() }),
    ).rejects.toMatchObject({
      code: "STRUCTURED_OUTPUT_INVALID",
      retryable: false,
    });
  });

  it("uses the exact transmitted tool budget and output mode after async request mutation", async () => {
    const noTools = {
      ...request,
      remaining: { ...request.remaining, maxToolCalls: 0 },
    };
    const f = fixture(() => {
      noTools.remaining.maxToolCalls = 5;
      return response([call()], "tool_use");
    });
    await expect(
      f.provider.generate(noTools, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "unsupported_response" });
    expect(transmitted(f).body.tool_choice).toEqual({ type: "none" });

    const schema = {
      type: "object",
      properties: { answer: { type: "number" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const structured: ModelRequest = { ...request, outputSchema: schema };
    const g = fixture(() => {
      delete structured.outputSchema;
      return response([text('{"answer":5}')]);
    });
    expect(
      await g.provider.generate(structured, { signal: signal() }),
    ).toMatchObject({ content: { answer: 5 } });
    expect(transmitted(g).body.output_config).toBeDefined();
    const plain: ModelRequest = { ...request };
    const h = fixture(() => {
      plain.outputSchema = schema;
      return response([text("plain reply")]);
    });
    expect(
      await h.provider.generate(plain, { signal: signal() }),
    ).toMatchObject({ content: "plain reply" });
    expect(transmitted(h).body.output_config).toBeUndefined();
  });

  it("rejects unsupported output schemas before resolving credentials; preserves nested closed shapes", async () => {
    const f = fixture(() => response([text("not sent")]));
    const unsupported = [
      { type: "object", properties: { answer: { type: "number" } } },
      {
        type: "object",
        additionalProperties: false,
        properties: { nested: { type: "object", additionalProperties: true } },
      },
      {
        type: "object",
        additionalProperties: false,
        properties: { answer: { type: "number", minimum: 1 } },
      },
      {
        type: "object",
        additionalProperties: false,
        properties: {
          answer: { oneOf: [{ type: "string" }, { type: "number" }] },
        },
      },
      { $ref: "https://example.invalid/schema" },
      { type: "array", items: { type: "string" }, minItems: 2 },
      { type: "string", "x-order": 1 },
    ] as const;
    for (const outputSchema of unsupported) {
      await expect(
        f.provider.generate({ ...request, outputSchema }, { signal: signal() }),
      ).rejects.toMatchObject({ kind: "configuration", retryable: false });
    }
    expect(f.resolveCredential).not.toHaveBeenCalled();
    expect(f.transport).not.toHaveBeenCalled();

    const shape = z
      .object({
        rows: z.array(
          z
            .object({
              name: z.string(),
              value: z.union([z.string(), z.null()]),
            })
            .strict(),
        ),
      })
      .strict();
    const generated = z.toJSONSchema(shape);
    const original = JSON.stringify(generated);
    const value = { rows: [{ name: "fixture", value: null }] };
    const g = fixture(() => response([text(JSON.stringify(value))]));
    expect(
      await g.provider.generate(
        { ...request, outputSchema: generated as never },
        { signal: signal() },
      ),
    ).toMatchObject({ content: value });
    expect(JSON.stringify(generated)).toBe(original);
    const sent = transmitted(g).body.output_config.format.schema;
    expect(sent).not.toHaveProperty("$schema");
    expect(sent).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        rows: {
          type: "array",
          items: { type: "object", additionalProperties: false },
        },
      },
    });
  });

  it("executes a real public runtime tool roundtrip without vendor code in the agent", async () => {
    const add = defineTool({
      name: "add",
      description: "Adds numbers",
      risk: "read",
      timeoutMs: 1_000,
      inputSchema: z.object({ a: z.number(), b: z.number() }).strict(),
      outputSchema: z.number(),
      async execute({ a, b }) {
        return a + b;
      },
    });
    let count = 0;
    const f = fixture(() =>
      ++count === 1
        ? response([call()], "tool_use")
        : response([text('{"answer":5}')]),
    );
    const providers = new ProviderRegistry();
    providers.register(f.provider);
    const agent = defineAgent({
      id: "integration",
      name: "Calculator",
      instructions: "Calculate with add.",
      model: { providerId: f.provider.id, model: "synthetic-claude" },
      tools: [add],
      outputSchema: z.object({ answer: z.number() }).strict(),
    });
    const runtime = createRuntime({
      providers,
      agents: [agent],
      store: createInMemoryRuntimeStore(),
    });
    const session = await runtime.createSession({
      agentId: createId("AgentId", agent.id),
    });
    const result = await runtime.runTurn({
      sessionId: session.id,
      input: { a: 2, b: 3 },
    });
    expect(result.output).toEqual({ answer: 5 });
    expect(result.usage).toEqual({
      inputTokens: 22,
      outputTokens: 14,
      totalTokens: 36,
    });
    expect(count).toBe(2);
    expect(transmitted(f, 1).body.messages.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_fixture", content: "5" },
      ],
    });
  });

  it("rejects orphan, incomplete, duplicate, or interleaved results before credentials or transport", async () => {
    const f = fixture(() => response([text("not sent")]));
    const id = createId("ToolCallId", "toolu_fixture");
    const assistant = {
      role: "assistant" as const,
      content: { toolCalls: [{ id, name: "add", input: {} }] },
    };
    const result = { role: "tool" as const, toolCallId: id, content: 0 };
    for (const suffix of [
      [result],
      [assistant],
      [assistant, result, result],
      [assistant, { role: "user" as const, content: "interrupt" }, result],
    ]) {
      await expect(
        f.provider.generate(
          { ...request, messages: [...request.messages, ...suffix] },
          { signal: signal() },
        ),
      ).rejects.toMatchObject({ kind: "configuration", retryable: false });
    }
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.resolveCredential).not.toHaveBeenCalled();
  });

  it("rejects duplicate tool declarations and nonobject schema, and honors zero budgets", async () => {
    const f = fixture(() => response([text("not sent")]));
    for (const tools of [
      [tool, tool],
      [{ ...tool, inputSchema: { type: "number" } }],
    ]) {
      await expect(
        f.provider.generate({ ...request, tools }, { signal: signal() }),
      ).rejects.toMatchObject({ kind: "configuration" });
    }
    await expect(
      f.provider.generate(
        { ...request, remaining: { ...request.remaining, maxOutputTokens: 0 } },
        { signal: signal() },
      ),
    ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(f.resolveCredential).not.toHaveBeenCalled();
    await f.provider.generate(
      { ...request, remaining: { ...request.remaining, maxToolCalls: 0 } },
      { signal: signal() },
    );
    expect(transmitted(f).body.tool_choice).toEqual({ type: "none" });
  });

  it.each([
    [401, "authentication", false],
    [403, "authentication", false],
    [400, "request_rejected", false],
    [429, "rate_limit", true],
    [529, "overloaded", true],
    [503, "transport", false],
  ])(
    "classifies HTTP %s without propagating body or retrying internally",
    async (status, kind, retryable) => {
      const f = fixture(
        () => new Response("sensitive provider message", { status }),
      );
      await expect(
        f.provider.generate(request, { signal: signal() }),
      ).rejects.toMatchObject({
        kind,
        status,
        retryable,
        message: "Anthropic Messages: " + kind,
      });
      expect(f.transport).toHaveBeenCalledTimes(1);
    },
  );

  it("does not expose credential getter or transport errors; avoids retry after uncertain network state", async () => {
    const a = fixture(() => response([text("not sent")]), {
      getCredential: () => {
        throw Error("secret credential detail");
      },
    });
    await expect(
      a.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({
      kind: "authentication",
      message: "Anthropic Messages: authentication",
      retryable: false,
    });
    expect(a.transport).not.toHaveBeenCalled();
    const b = fixture(() => {
      throw Error("network exception with synthetic-secret");
    });
    await expect(
      b.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({
      kind: "transport",
      message: "Anthropic Messages: transport",
      retryable: false,
    });
  });

  it.each([
    [[call("toolu_x"), call("toolu_x")], "tool_use", usage],
    [[call("toolu_x", "bad")], "tool_use", usage],
    [[call("toolu_x", {}, "unknown")], "tool_use", usage],
    [[call()], "end_turn", usage],
    [[text("truncated")], "max_tokens", usage],
    [[text("no call")], "tool_use", usage],
    [[{ type: "thinking", thinking: "unsupported" }], "end_turn", usage],
    [[text("bad usage")], "end_turn", { input_tokens: -1, output_tokens: 2 }],
    [[text("missing usage")], "end_turn", { input_tokens: 1 }],
    [
      [text("overflow")],
      "end_turn",
      { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 },
    ],
  ])(
    "fails closed for malformed or unsupported messages",
    async (content, stop, tokenUsage) => {
      const f = fixture(() => response(content, stop, tokenUsage));
      await expect(
        f.provider.generate(request, { signal: signal() }),
      ).rejects.toMatchObject({ retryable: false, code: "PROVIDER_FAILED" });
    },
  );

  it("bounds bytes even without Content-Length and never reads an error body", async () => {
    const f = fixture(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(33));
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      { maxResponseBytes: 32 },
    );
    await expect(
      f.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    let cancelled = false;
    f.transport.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          {
            headers: {
              "content-type": "application/json",
              "content-length": "500",
            },
          },
        ),
    );
    await expect(
      f.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    expect(cancelled).toBe(true);
    const bounded = fixture(() => response([text("not sent")]), {
      maxRequestBytes: 10,
    });
    await expect(
      bounded.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "configuration" });
    expect(bounded.resolveCredential).not.toHaveBeenCalled();
  });

  it("rejects partial success responses and locked bodies", async () => {
    const f = fixture(
      () =>
        new Response("{}", {
          status: 206,
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(
      f.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "request_rejected", status: 206 });
    const locked = response([text("locked")]);
    const reader = locked.body!.getReader();
    f.transport.mockImplementationOnce(async () => locked);
    await expect(
      f.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "invalid_response", retryable: false });
    await reader.cancel();
  });

  it("rejects malformed or non-UTF8 JSON and detects excessive nesting", async () => {
    const f = fixture(
      () =>
        new Response("{bad", {
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(
      f.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    f.transport.mockImplementationOnce(
      async () =>
        new Response(new Uint8Array([0xff]), {
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(
      f.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    let nested: unknown = {};
    for (let i = 0; i < 80; i++) nested = { next: nested };
    f.transport.mockImplementationOnce(async () =>
      response([call("toolu_x", nested)], "tool_use"),
    );
    await expect(
      f.provider.generate(request, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("cancels before credential resolution and during ignored credential/transport waits", async () => {
    const f = fixture(() => response([text("not sent")]));
    const already = new AbortController();
    already.abort("private reason");
    await expect(
      f.provider.generate(request, { signal: already.signal }),
    ).rejects.toMatchObject({ name: "AbortError", code: "CANCELLED" });
    expect(f.resolveCredential).not.toHaveBeenCalled();

    const credential = new AbortController();
    const g = fixture(() => response([text("not sent")]), {
      getCredential: () => new Promise(() => {}),
    });
    const waitCredential = g.provider.generate(request, {
      signal: credential.signal,
    });
    credential.abort();
    await expect(waitCredential).rejects.toMatchObject({ code: "CANCELLED" });
    expect(g.transport).not.toHaveBeenCalled();

    const network = new AbortController();
    let contacted: () => void = () => {};
    const contact = new Promise<void>((resolve) => {
      contacted = resolve;
    });
    const h = fixture(() => {
      contacted();
      return new Promise(() => {});
    });
    const waitNetwork = h.provider.generate(request, {
      signal: network.signal,
    });
    await contact;
    network.abort();
    await expect(waitNetwork).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("cancels a stuck body read and does not leak the abort reason", async () => {
    const controller = new AbortController();
    let read: () => void = () => {};
    const reading = new Promise<void>((resolve) => {
      read = resolve;
    });
    let cancelled = false;
    const f = fixture(
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                read();
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const waiting = f.provider.generate(request, { signal: controller.signal });
    await reading;
    controller.abort("do not log this reason");
    await expect(waiting).rejects.toMatchObject({
      name: "AbortError",
      message: "Anthropic Messages: cancelled",
      retryable: false,
    });
    expect(cancelled).toBe(true);
  });
});
