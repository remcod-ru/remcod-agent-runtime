import { defaultRuntimeLimits } from "@remcod/core";
import { type ModelRequest } from "@remcod/model-router";
import { createId } from "@remcod/protocol";
import { AnthropicMessagesProvider } from "./index.js";
import { describe, it, expect, vi } from "vitest";
const signal = () => new AbortController().signal;
const usage = { input_tokens: 11, output_tokens: 7 };
const tool = {
  name: "test",
  description: "Synthetic only",
  inputSchema: { type: "object" },
};
function request(): ModelRequest {
  return {
    model: "synthetic",
    messages: [{ role: "user", content: "fixture" }],
    tools: [tool],
    remaining: { ...defaultRuntimeLimits },
  };
}
function reply(content: unknown[], stop_reason = "end_turn") {
  return Response.json({
    type: "message",
    role: "assistant",
    content,
    stop_reason,
    usage,
  });
}
function fixture(fetch: typeof globalThis.fetch) {
  const credential = vi.fn(() => "synthetic-header");
  return {
    credential,
    provider: new AnthropicMessagesProvider({
      id: "review",
      fetch,
      getCredential: credential,
    }),
  };
}

describe("independent provider review", () => {
  it("must reject a tool proposal if the sent snapshot disabled tools, even if caller mutates request while fetch waits", async () => {
    const req = request();
    req.remaining.maxToolCalls = 0;
    const mock = vi.fn(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).tool_choice).toEqual({
        type: "none",
      });
      req.remaining.maxToolCalls = 1;
      return reply(
        [{ type: "tool_use", id: "toolu_fixture", name: "test", input: {} }],
        "tool_use",
      );
    });
    const f = fixture(mock);
    await expect(
      f.provider.generate(req, { signal: signal() }),
    ).rejects.toMatchObject({ retryable: false });
  });

  it("must parse according to the structured-output mode submitted, not live mutable caller state", async () => {
    const req = request();
    req.outputSchema = {
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
      additionalProperties: false,
    };
    const f = fixture(
      vi.fn(async (_url, init) => {
        expect(JSON.parse(String(init?.body)).output_config).toBeDefined();
        delete req.outputSchema;
        return reply([{ type: "text", text: "not JSON" }]);
      }),
    );
    await expect(
      f.provider.generate(req, { signal: signal() }),
    ).rejects.toMatchObject({ code: "STRUCTURED_OUTPUT_INVALID" });
  });

  it("must not send raw output schemas with documented unsupported constraints", async () => {
    const req = request();
    req.outputSchema = {
      type: "object",
      properties: { count: { type: "number", minimum: 1 } },
      required: ["count"],
      additionalProperties: false,
    };
    const sent = vi.fn(async (_url, init) => {
      const schema = JSON.parse(String(init?.body)).output_config.format.schema;
      // Vendor docs: raw JSON schemas containing minimum are rejected. This is a mock of that case.
      if ("minimum" in schema.properties.count)
        return new Response("Unsupported schema feature", { status: 400 });
      return reply([{ type: "text", text: '{"count":5}' }]);
    });
    const f = fixture(sent);
    let response: unknown;
    try {
      response = await f.provider.generate(req, { signal: signal() });
    } catch (error) {
      expect(error).toMatchObject({ kind: "configuration" });
      expect(sent).not.toHaveBeenCalled();
      return;
    }
    expect(response).toMatchObject({ kind: "message", content: { count: 5 } });
    expect(
      JSON.parse(String(sent.mock.calls[0]?.[1]?.body)).output_config.format
        .schema.properties.count,
    ).not.toHaveProperty("minimum");
  });

  it("rejects a provider call ID already present in prior assistant/tool history", async () => {
    const req = request();
    const id = createId("ToolCallId", "old-call");
    req.messages = [
      ...req.messages,
      {
        role: "assistant",
        content: { toolCalls: [{ id, name: "test", input: {} }] },
      },
      { role: "tool", toolCallId: id, content: {} },
    ];
    const f = fixture(
      vi.fn(async () =>
        reply([{ type: "tool_use", id, name: "test", input: {} }], "tool_use"),
      ),
    );
    await expect(
      f.provider.generate(req, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "invalid_response", retryable: false });
  });

  it("disposes a response arriving after cancellation and sanitizes the abort reason", async () => {
    const req = request();
    const caller = new AbortController();
    let contacted = () => {};
    const contact = new Promise<void>((resolve) => {
      contacted = resolve;
    });
    let finish!: (value: Response) => void;
    let disposed = false;
    const f = fixture(
      vi.fn(async () => {
        contacted();
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      }),
    );
    const waiting = f.provider.generate(req, { signal: caller.signal });
    await contact;
    caller.abort("private-reason");
    await expect(waiting).rejects.toMatchObject({
      message: "Anthropic Messages: cancelled",
      retryable: false,
    });
    finish(
      new Response(
        new ReadableStream({
          cancel() {
            disposed = true;
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disposed).toBe(true);
  });

  it("rejects malformed descriptor name without reaching credentials", async () => {
    const req = request();
    req.tools = [{ ...tool, name: 123 as unknown as string }];
    const send = vi.fn(async () => reply([{ type: "text", text: "done" }]));
    const f = fixture(send);
    await expect(
      f.provider.generate(req, { signal: signal() }),
    ).rejects.toMatchObject({ kind: "configuration" });
    expect(f.credential).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
