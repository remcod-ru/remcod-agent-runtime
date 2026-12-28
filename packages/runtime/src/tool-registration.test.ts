import { defineAgent } from "@remcod/core";
import { ProviderRegistry, type ModelProvider } from "@remcod/model-router";
import { createId } from "@remcod/protocol";
import { type AnyTool } from "@remcod/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createInMemoryRuntimeStore, createRuntime } from "./index.js";

function fixture(tool: AnyTool) {
  const provider: ModelProvider = {
    id: "local-test",
    async generate() {
      return {
        kind: "tool_calls",
        calls: [
          { id: createId("ToolCallId", "one"), name: "synthetic", input: {} },
        ],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  };
  const providers = new ProviderRegistry();
  providers.register(provider);
  return createRuntime({
    providers,
    store: createInMemoryRuntimeStore(),
    agents: [
      defineAgent({
        id: "test",
        name: "Test",
        instructions: "test",
        model: { providerId: provider.id, model: "local" },
        tools: [tool],
      }),
    ],
  });
}

function rawTool(risk: AnyTool["risk"], calls: { count: number }): AnyTool {
  return {
    name: "synthetic",
    description: "Synthetic test",
    inputSchema: z.object({}).strict(),
    outputSchema: z.literal("ok"),
    risk,
    timeoutMs: 1000,
    async execute() {
      calls.count += 1;
      return "ok";
    },
  };
}

describe("runtime tool registry", () => {
  it("rejects structurally supplied unknown risk before model execution", () => {
    const calls = { count: 0 };
    expect(() => fixture(rawTool("unknown" as AnyTool["risk"], calls))).toThrow(
      /risk/i,
    );
    expect(calls.count).toBe(0);
  });

  it("does not allow caller mutation to downgrade a registered privileged tool", async () => {
    const calls = { count: 0 };
    const tool = rawTool("privileged", calls);
    const runtime = fixture(tool);
    Object.assign(tool, { risk: "read" });
    const session = await runtime.createSession({
      agentId: createId("AgentId", "test"),
    });
    await expect(
      runtime.runTurn({ sessionId: session.id, input: "test" }),
    ).rejects.toMatchObject({ code: "POLICY_REQUIRED" });
    expect(calls.count).toBe(0);
  });

  it("rejects unknown runtime risk values even if the caller omits risk", () => {
    const calls = { count: 0 };
    for (const risk of [undefined, null, false, "READ"]) {
      expect(() => fixture(rawTool(risk as AnyTool["risk"], calls))).toThrow(
        /risk/i,
      );
    }
    expect(calls.count).toBe(0);
  });
});
