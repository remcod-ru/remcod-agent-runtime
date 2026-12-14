import {
  ProviderRegistry,
  RuntimeFailure,
  createId,
  createInMemoryRuntimeStore,
  createRuntime,
  defineAgent,
  z,
} from "@remcod/sdk";

import {
  createDemoProvider,
  createDemoTools,
  demoPrompt,
  scenarioInfo,
} from "./demo.mjs";
import { createOpenAIProvider } from "./openai.mjs";

const inputSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("demo"),
      scenario: z.enum(["estimate", "projects", "task"]),
    })
    .strict(),
  z
    .object({
      mode: z.literal("openai"),
      prompt: z.string().trim().min(1).max(4000),
    })
    .strict(),
]);

const limits = Object.freeze({
  maxSteps: 16,
  maxModelCalls: 6,
  maxToolCalls: 5,
  maxInputTokens: 24000,
  maxOutputTokens: 8192,
});

export class PlaygroundError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function summary(run) {
  return structuredClone({
    id: run.id,
    mode: run.mode,
    prompt: run.prompt,
    createdAt: run.createdAt,
    status: run.status,
    cancellationRequested: run.controller.signal.aborted,
    output: run.output,
    usage: run.usage,
    error: run.error,
  });
}

function safeError(error) {
  if (error instanceof RuntimeFailure) {
    const message = error.message;
    return {
      code: error.code,
      ...(typeof message === "string" && /^OPENAI_[A-Z0-9_]+$/.test(message)
        ? { providerCode: message }
        : {}),
    };
  }
  return { code: "EXECUTION_FAILED" };
}

/** A local single-owner, bounded, in-memory sandbox. Not a multi-tenant API. */
export function createPlayground({
  apiKey,
  model,
  fetchImpl,
  deadlineMs = 120_000,
} = {}) {
  const liveEnabled = Boolean(apiKey?.trim() && model?.trim());
  const runs = new Map();
  let active = null;
  let closed = false;

  function find(id) {
    const run = runs.get(id);
    if (!run) throw new PlaygroundError(404, "RUN_NOT_FOUND");
    return run;
  }

  async function execute(run) {
    const timeout = setTimeout(() => {
      run.controller.abort(
        new RuntimeFailure("CANCELLED", "Run deadline reached", false),
      );
    }, deadlineMs);
    try {
      const result = await run.runtime.runTurn(
        { sessionId: run.id, input: run.prompt },
        { signal: run.controller.signal },
      );
      run.output = result.output ?? null;
      run.usage = result.usage;
      run.status = result.session.status;
    } catch (error) {
      const persisted = await run.store.getSession(run.id);
      run.status = persisted?.status === "cancelled" ? "cancelled" : "failed";
      run.error = safeError(error);
    } finally {
      clearTimeout(timeout);
      active = null;
    }
  }

  return {
    config() {
      return {
        liveEnabled,
        model: liveEnabled ? model : null,
        storage: "in-memory",
        limits,
        scenarios: scenarioInfo(),
        tools: [
          "list_projects",
          "get_project",
          "calculate_estimate",
          "draft_task",
        ],
      };
    },
    list() {
      return [...runs.values()].reverse().map(summary);
    },
    async start(input) {
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) throw new PlaygroundError(400, "INVALID_REQUEST");
      if (closed) throw new PlaygroundError(503, "SERVER_CLOSING");
      if (active) throw new PlaygroundError(409, "RUN_ALREADY_ACTIVE");
      const data = parsed.data;
      if (data.mode === "openai" && !liveEnabled) {
        throw new PlaygroundError(400, "OPENAI_NOT_CONFIGURED");
      }
      active = Symbol("starting");
      try {
        const isDemo = data.mode === "demo";
        const prompt = isDemo ? demoPrompt(data.scenario) : data.prompt;
        const provider = isDemo
          ? createDemoProvider(data.scenario)
          : createOpenAIProvider({ apiKey, fetchImpl });
        const providers = new ProviderRegistry();
        providers.register(provider);
        const store = createInMemoryRuntimeStore();
        const agent = defineAgent({
          id: "playground",
          name: "REMCOD Playground",
          instructions:
            "You are a sandbox construction assistant. Use only supplied " +
            "fictional project data and tools. Reply in the user's language. " +
            "Calculate with tools and clearly label task drafts as not saved. " +
            "Never claim access to real projects or execute external actions.",
          model: { providerId: provider.id, model: isDemo ? "demo" : model },
          tools: createDemoTools(),
          limits,
        });
        const runtime = createRuntime({ agents: [agent], providers, store });
        const session = await runtime.createSession({
          agentId: createId("AgentId", agent.id),
        });
        if (closed) throw new PlaygroundError(503, "SERVER_CLOSING");
        const run = {
          id: session.id,
          mode: data.mode,
          prompt,
          createdAt: session.createdAt,
          status: "running",
          controller: new AbortController(),
          runtime,
          store,
          output: null,
          usage: null,
          error: null,
        };
        // At most 20 completed/active run records survive in this process.
        while (runs.size >= 20) runs.delete(runs.keys().next().value);
        runs.set(run.id, run);
        active = run.id;
        run.done = execute(run);
        return summary(run);
      } catch (error) {
        active = null;
        throw error;
      }
    },
    async inspect(id, afterCursor = 0) {
      if (!Number.isSafeInteger(afterCursor) || afterCursor < 0) {
        throw new PlaygroundError(400, "INVALID_CURSOR");
      }
      const run = find(id);
      // Snapshot status before the event read; terminal status cannot hide
      // an append that was still in progress at the time of this read.
      const current = summary(run);
      const page = await run.store.readEvents({
        sessionId: run.id,
        afterCursor,
        limit: 100,
      });
      return { run: current, ...page };
    },
    cancel(id) {
      const run = find(id);
      if (run.status === "running") {
        run.controller.abort(
          new RuntimeFailure("CANCELLED", "Stopped by user", false),
        );
      }
      return summary(run);
    },
    async close() {
      closed = true;
      for (const run of runs.values()) {
        if (run.status === "running") run.controller.abort();
      }
      await Promise.all([...runs.values()].map((run) => run.done));
    },
  };
}
