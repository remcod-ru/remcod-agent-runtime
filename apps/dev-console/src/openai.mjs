import { createId } from "@remcod/sdk";

const ENDPOINT = "https://api.openai.com/v1/responses";
const RESPONSE_LIMIT = 2 * 1024 * 1024;

function fail(code) {
  const error = new Error(code);
  error.retryable = false;
  return error;
}

function text(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function batchKey(calls) {
  return JSON.stringify(calls.map((call) => call.id));
}

function stableJson(value) {
  if (Array.isArray(value)) {
    return "[" + value.map(stableJson).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + stableJson(value[key]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

function usageOf(value) {
  const inputTokens = value?.input_tokens;
  const outputTokens = value?.output_tokens;
  const totalTokens = value?.total_tokens;
  const counts = [inputTokens, outputTokens, totalTokens];
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)) {
    throw fail("OPENAI_INVALID_USAGE");
  }
  return { inputTokens, outputTokens, totalTokens };
}

async function readJson(response) {
  if (!response.body) throw fail("OPENAI_INVALID_RESPONSE");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let content = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > RESPONSE_LIMIT) throw fail("OPENAI_RESPONSE_TOO_LARGE");
      content += decoder.decode(value, { stream: true });
    }
    content += decoder.decode();
    return JSON.parse(content);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * One provider instance per run. Original output items, including encrypted
 * reasoning, stay in this closure and are replayed only to the same API.
 * No encrypted reasoning or credentials enter RuntimeEvent payloads.
 */
export function createOpenAIProvider({ apiKey, fetchImpl = globalThis.fetch }) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw fail("OPENAI_NOT_CONFIGURED");
  }
  const batches = new Map();
  const seenIds = new Set();

  function buildInput(messages) {
    const input = [];
    let pending = [];
    for (const message of messages) {
      if (pending.length && message.role !== "tool") {
        throw fail("OPENAI_INVALID_TRANSCRIPT");
      }
      if (message.role === "system" || message.role === "user") {
        input.push({
          role: message.role === "system" ? "developer" : "user",
          content: text(message.content),
        });
      } else if (message.role === "assistant") {
        const calls = message.content?.toolCalls;
        if (!Array.isArray(calls) || calls.length === 0) {
          throw fail("OPENAI_UNSUPPORTED_TRANSCRIPT");
        }
        const batch = batches.get(batchKey(calls));
        if (!batch || batch.signature !== stableJson(calls)) {
          throw fail("OPENAI_MISSING_TOOL_BATCH");
        }
        input.push(...batch.items);
        pending = calls.map((call) => call.id);
      } else if (message.role === "tool") {
        if (!pending.length || pending.shift() !== message.toolCallId) {
          throw fail("OPENAI_INVALID_TOOL_RESULT");
        }
        input.push({
          type: "function_call_output",
          call_id: message.toolCallId,
          output: JSON.stringify(message.content),
        });
      } else {
        throw fail("OPENAI_INVALID_TRANSCRIPT");
      }
    }
    if (pending.length) throw fail("OPENAI_MISSING_TOOL_RESULT");
    return input;
  }

  return {
    id: "openai-responses",
    async generate(request, { signal }) {
      signal.throwIfAborted();
      if (request.outputSchema !== undefined) {
        throw fail("OPENAI_UNSUPPORTED_OUTPUT_SCHEMA");
      }
      if (request.remaining.maxOutputTokens < 16) {
        throw fail("OPENAI_OUTPUT_BUDGET_EXHAUSTED");
      }
      const tools = request.tools.map((tool) => {
        const { $schema, ...parameters } = tool.inputSchema;
        return {
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters,
          // Runtime validates the actual input against its Zod schema.
          strict: false,
        };
      });
      const body = {
        model: request.model,
        input: buildInput(request.messages),
        store: false,
        include: ["reasoning.encrypted_content"],
        max_output_tokens: Math.min(4096, request.remaining.maxOutputTokens),
        tools,
        tool_choice: request.remaining.maxToolCalls > 0 ? "auto" : "none",
        parallel_tool_calls: false,
      };
      const deadline = AbortSignal.timeout(60_000);
      const combined = AbortSignal.any([signal, deadline]);
      let response;
      let payload;
      try {
        response = await fetchImpl(ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: combined,
          redirect: "error",
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw fail("OPENAI_HTTP_" + response.status);
        }
        payload = await readJson(response);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (deadline.aborted) throw fail("OPENAI_TIMEOUT");
        if (
          error instanceof Error &&
          /^OPENAI_(HTTP_\d{3}|RESPONSE_TOO_LARGE|INVALID_RESPONSE)$/.test(
            error.message,
          )
        ) {
          throw error;
        }
        throw fail("OPENAI_REQUEST_FAILED");
      }
      signal.throwIfAborted();
      if (payload?.status !== "completed" || !Array.isArray(payload.output)) {
        throw fail("OPENAI_INCOMPLETE_RESPONSE");
      }
      const usage = usageOf(payload.usage);
      const calls = [];
      const chunks = [];
      const currentIds = new Set();
      for (const item of payload.output) {
        if (item.type === "reasoning") {
          if (!item.encrypted_content) {
            throw fail("OPENAI_MISSING_REASONING_STATE");
          }
        } else if (item.type === "function_call") {
          if (
            typeof item.call_id !== "string" ||
            !/\S/.test(item.call_id) ||
            item.call_id.length > 128 ||
            typeof item.name !== "string" ||
            !/^[a-zA-Z0-9_-]{1,64}$/.test(item.name) ||
            typeof item.arguments !== "string" ||
            seenIds.has(item.call_id) ||
            currentIds.has(item.call_id)
          ) {
            throw fail("OPENAI_INVALID_TOOL_CALL");
          }
          let input;
          try {
            input = JSON.parse(item.arguments);
          } catch {
            throw fail("OPENAI_INVALID_TOOL_ARGUMENTS");
          }
          currentIds.add(item.call_id);
          calls.push({
            id: createId("ToolCallId", item.call_id),
            name: item.name,
            input,
          });
        } else if (item.type === "message") {
          if (item.role !== "assistant" || !Array.isArray(item.content)) {
            throw fail("OPENAI_INVALID_MESSAGE");
          }
          for (const part of item.content) {
            if (part.type === "refusal") throw fail("OPENAI_REFUSAL");
            if (part.type !== "output_text" || typeof part.text !== "string") {
              throw fail("OPENAI_INVALID_MESSAGE");
            }
            chunks.push(part.text);
          }
        } else {
          throw fail("OPENAI_UNSUPPORTED_OUTPUT_ITEM");
        }
      }
      if (calls.length > 0) {
        if (calls.length > request.remaining.maxToolCalls) {
          throw fail("OPENAI_TOOL_BUDGET_EXHAUSTED");
        }
        for (const call of calls) seenIds.add(call.id);
        batches.set(batchKey(calls), {
          signature: stableJson(calls),
          items: structuredClone(payload.output),
        });
        return { kind: "tool_calls", calls, usage };
      }
      if (chunks.length === 0) throw fail("OPENAI_EMPTY_OUTPUT");
      return { kind: "message", content: chunks.join("\n"), usage };
    },
  };
}
