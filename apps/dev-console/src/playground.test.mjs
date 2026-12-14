import { get } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import { createOpenAIProvider } from "./openai.mjs";
import { createPlaygroundServer, listenLocal } from "./server.mjs";
import { createPlayground } from "./service.mjs";

const fixtureCredential = "example-test-only-credential";
const model = "test-responses-model";
const usage = { input_tokens: 40, output_tokens: 10, total_tokens: 50 };

function reply(output, other = {}) {
  return new Response(
    JSON.stringify({ status: "completed", output, usage, ...other }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function finalMessage(text) {
  return {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

function functionCall(callId = "call_fixture", args = "{}") {
  return {
    type: "function_call",
    id: "fc_fixture",
    call_id: callId,
    name: "calculate_estimate",
    arguments: args,
    status: "completed",
  };
}

function live(fetchImpl) {
  return createPlayground({
    apiKey: fixtureCredential,
    model,
    fetchImpl,
  });
}

async function finish(service, id) {
  for (let i = 0; i < 250; i += 1) {
    const page = await service.inspect(id);
    if (page.run.status !== "running") return page;
    await delay(10);
  }
  throw new Error("Run did not reach a terminal state");
}

async function httpFixture(service, work) {
  const server = createPlaygroundServer(service);
  const base = await listenLocal(server, 0);
  try {
    await work(base);
  } finally {
    await service.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}

function post(base, path, value, headers = {}) {
  return fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(value),
  });
}

describe("local agent playground", () => {
  it("executes all demo scenarios through the actual runtime", async () => {
    const service = createPlayground();
    try {
      expect(service.config().liveEnabled).toBe(false);
      for (const scenario of ["estimate", "projects", "task"]) {
        const run = await service.start({ mode: "demo", scenario });
        const page = await finish(service, run.id);
        expect(page.run.status).toBe("completed");
        expect(page.run.usage.totalTokens).toBe(0);
        const types = page.events.map((event) => event.type);
        expect(types).toContain("tool.completed");
        expect(types.at(-1)).toBe("session.completed");
        expect(page.events.map((event) => event.cursor)).toEqual(
          page.events.map((_, index) => index + 1),
        );
        if (scenario === "estimate") {
          expect(page.run.output.results[0]).toEqual({
            currency: "RUB",
            base: 1300000,
            markup: 156000,
            total: 1456000,
          });
        }
        if (scenario === "projects") {
          expect(page.run.output.results[0]).toHaveLength(2);
          expect(page.run.output.results[1].id).toBe("demo-01");
        }
        if (scenario === "task") {
          expect(page.run.output.results[1]).toMatchObject({
            projectId: "demo-01",
            status: "draft",
            draftOnly: true,
          });
        }
        const tail = await service.inspect(run.id, 3);
        expect(tail.events).toEqual(page.events.slice(3));
      }
      expect(service.list()).toHaveLength(3);
    } finally {
      await service.close();
    }
  });

  it("round-trips Responses items and actual tool output", async () => {
    const requests = [];
    const reasoning = {
      type: "reasoning",
      id: "rs_fixture",
      summary: [],
      encrypted_content: "opaque-test-reasoning",
    };
    const call = functionCall(
      "call_fixture",
      JSON.stringify({ area: 10, unitPrice: 2000, markupPercent: 10 }),
    );
    const service = live(async (url, options) => {
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(options.redirect).toBe("error");
      const auth = options.headers.Authorization;
      expect(auth).toBe("Bearer " + fixtureCredential);
      const body = JSON.parse(options.body);
      requests.push(body);
      expect(body.store).toBe(false);
      expect(body.model).toBe(model);
      expect(body.parallel_tool_calls).toBe(false);
      expect(body.tools).toHaveLength(4);
      expect(body.input[0].role).toBe("developer");
      expect(body.input[1]).toEqual({ role: "user", content: "Calculate." });
      if (requests.length === 1) return reply([reasoning, call]);
      expect(body.input.slice(2, 4)).toEqual([reasoning, call]);
      const result = body.input[4];
      expect(result.type).toBe("function_call_output");
      expect(result.call_id).toBe("call_fixture");
      expect(JSON.parse(result.output)).toEqual({
        currency: "RUB",
        base: 20000,
        markup: 2000,
        total: 22000,
      });
      return reply([finalMessage("22 000 RUB")]);
    });
    try {
      const run = await service.start({
        mode: "openai",
        prompt: "Calculate.",
      });
      const page = await finish(service, run.id);
      expect(page.run.status).toBe("completed");
      expect(page.run.output).toBe("22 000 RUB");
      expect(page.run.usage).toEqual({
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
      });
      expect(requests).toHaveLength(2);
      const exported = JSON.stringify({ page, config: service.config() });
      expect(exported).not.toContain(fixtureCredential);
      expect(exported).not.toContain(reasoning.encrypted_content);
    } finally {
      await service.close();
    }
  });

  it("rejects malformed or unavailable live input", async () => {
    const service = createPlayground();
    await expect(
      service.start({ mode: "openai", prompt: "test" }),
    ).rejects.toMatchObject({ code: "OPENAI_NOT_CONFIGURED" });
    await expect(
      service.start({ mode: "demo", scenario: "invalid" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      service.start({ mode: "demo", scenario: "estimate", command: "write" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(service.list()).toHaveLength(0);
    await service.close();
  });

  it("serializes runs and propagates cancellation", async () => {
    let entered;
    const called = new Promise((resolve) => {
      entered = resolve;
    });
    const service = live(async (_url, { signal }) => {
      entered();
      return new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
        } else {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }
      });
    });
    try {
      const run = await service.start({
        mode: "openai",
        prompt: "Cancel test",
      });
      await called;
      await expect(
        service.start({ mode: "demo", scenario: "estimate" }),
      ).rejects.toMatchObject({ code: "RUN_ALREADY_ACTIVE" });
      expect(service.cancel(run.id).cancellationRequested).toBe(true);
      const page = await finish(service, run.id);
      expect(page.run.status).toBe("cancelled");
      expect(page.events.at(-1).type).toBe("session.cancelled");
      const next = await service.start({
        mode: "demo",
        scenario: "estimate",
      });
      expect((await finish(service, next.id)).run.status).toBe("completed");
    } finally {
      await service.close();
    }
  });

  it("sanitizes failures and avoids automatic paid retries", async () => {
    let calls = 0;
    const service = live(async () => {
      calls += 1;
      return new Response("private response " + fixtureCredential, {
        status: 401,
      });
    });
    try {
      const run = await service.start({ mode: "openai", prompt: "Test" });
      const page = await finish(service, run.id);
      expect(page.run.status).toBe("failed");
      expect(page.run.error).toEqual({
        code: "PROVIDER_FAILED",
        providerCode: "OPENAI_HTTP_401",
      });
      expect(calls).toBe(1);
      expect(JSON.stringify(page)).not.toContain(fixtureCredential);
    } finally {
      await service.close();
    }
  });

  it("rejects malformed tool arguments before execution", async () => {
    const service = live(async () => reply([functionCall("call_bad", "{")]));
    try {
      const run = await service.start({ mode: "openai", prompt: "Test" });
      const page = await finish(service, run.id);
      expect(page.run.status).toBe("failed");
      expect(page.run.error.providerCode).toBe("OPENAI_INVALID_TOOL_ARGUMENTS");
      const started = page.events.some(
        (event) => event.type === "tool.started",
      );
      expect(started).toBe(false);
    } finally {
      await service.close();
    }
  });

  it("bounds retained history and supports repeat launches", async () => {
    const service = createPlayground();
    try {
      const ids = [];
      for (let i = 0; i < 21; i += 1) {
        const input = { mode: "demo", scenario: "estimate" };
        const run = await service.start(input);
        ids.push(run.id);
        expect((await finish(service, run.id)).run.status).toBe("completed");
      }
      expect(service.list()).toHaveLength(20);
      await expect(service.inspect(ids[0])).rejects.toMatchObject({
        code: "RUN_NOT_FOUND",
      });
    } finally {
      await service.close();
    }
  });

  it("serves loopback UI, run API and event history", async () => {
    const service = createPlayground();
    await httpFixture(service, async (base) => {
      const html = await fetch(base);
      expect(html.status).toBe(200);
      expect(html.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(await html.text()).toContain("REMCOD Agent Playground");
      expect((await fetch(base + "/app.mjs")).status).toBe(200);
      expect((await fetch(base + "/style.css")).status).toBe(200);
      const configuration = await (await fetch(base + "/api/config")).json();
      expect(configuration.liveEnabled).toBe(false);
      const created = await post(base, "/api/runs", {
        mode: "demo",
        scenario: "estimate",
      });
      expect(created.status).toBe(202);
      const run = await created.json();
      await finish(service, run.id);
      const response = await fetch(base + "/api/runs/" + run.id + "?after=0");
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page.run.status).toBe("completed");
      expect(page.run.output.results[0].total).toBe(1456000);
      const list = await (await fetch(base + "/api/runs")).json();
      expect(list[0].id).toBe(run.id);
      const invalid = await fetch(
        base + "/api/runs/" + run.id + "?after=1&after=2",
      );
      expect(invalid.status).toBe(400);
      const cancel = await post(base, "/api/runs/" + run.id + "/cancel", []);
      expect(cancel.status).toBe(400);
    });
  });

  it("rejects foreign origins, hosts and invalid bodies", async () => {
    const service = createPlayground();
    await httpFixture(service, async (base) => {
      const foreign = await post(
        base,
        "/api/runs",
        { mode: "demo", scenario: "estimate" },
        { Origin: "https://foreign.example" },
      );
      expect(foreign.status).toBe(403);
      // Fetch may replace Host. Exercise the exact wire header with node:http.
      const rebinding = await new Promise((resolve, reject) => {
        const request = get(
          base + "/api/config",
          { headers: { Host: "foreign.example" } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.on("error", reject);
      });
      expect(rebinding).toBe(403);
      const invalid = await fetch(base + "/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      });
      expect(invalid.status).toBe(400);
      const oversized = await post(base, "/api/runs", {
        mode: "openai",
        prompt: "x".repeat(17000),
      });
      expect(oversized.status).toBe(413);
      expect(service.list()).toHaveLength(0);
    });
  });
});

describe("Responses adapter fail-closed boundaries", () => {
  const request = {
    model,
    messages: [{ role: "user", content: "Test" }],
    tools: [
      {
        name: "calculate_estimate",
        description: "Test",
        inputSchema: { type: "object" },
      },
    ],
    remaining: { maxOutputTokens: 1000, maxToolCalls: 1 },
  };

  function adapter(response) {
    return createOpenAIProvider({
      apiKey: fixtureCredential,
      fetchImpl: async () => response,
    });
  }

  it("rejects refusal, incomplete and missing reasoning state", async () => {
    const signal = new AbortController().signal;
    const refusal = {
      ...finalMessage(""),
      content: [{ type: "refusal", refusal: "Refused" }],
    };
    await expect(
      adapter(reply([refusal])).generate(request, { signal }),
    ).rejects.toThrow("OPENAI_REFUSAL");
    await expect(
      adapter(reply([], { status: "incomplete" })).generate(request, {
        signal,
      }),
    ).rejects.toThrow("OPENAI_INCOMPLETE_RESPONSE");
    await expect(
      adapter(reply([{ type: "reasoning" }, functionCall()])).generate(
        request,
        { signal },
      ),
    ).rejects.toThrow("OPENAI_MISSING_REASONING_STATE");
  });

  it("rejects over-budget calls and duplicate IDs", async () => {
    const signal = new AbortController().signal;
    const noBudget = {
      ...request,
      remaining: { ...request.remaining, maxToolCalls: 0 },
    };
    await expect(
      adapter(reply([functionCall()])).generate(noBudget, { signal }),
    ).rejects.toThrow("OPENAI_TOOL_BUDGET_EXHAUSTED");
    await expect(
      adapter(reply([functionCall(), functionCall()])).generate(request, {
        signal,
      }),
    ).rejects.toThrow("OPENAI_INVALID_TOOL_CALL");
  });
});
