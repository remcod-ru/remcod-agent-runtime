import { defineAgent } from "@remcod/core";
import { ProviderRegistry, type ModelProvider } from "@remcod/model-router";
import { createId } from "@remcod/protocol";
import { createTerminalTool } from "@remcod/tools";
import { expect, it, vi } from "vitest";
import { createRuntime, createInMemoryRuntimeStore } from "./index.js";

it("keeps terminal_run privileged at the actual model-facing runtime boundary", async () => {
  const authorize = vi.fn(() => "allow" as const);
  const start = vi.fn(() => {
    throw new Error("never launch");
  });
  const tool = createTerminalTool({
    workspaceId: "fixture",
    commands: [
      { id: "status", executable: "/usr/bin/git", allowedArgv: [["status"]] },
    ],
    authorize,
    boundary: { kind: "isolated-process", workspaceId: "fixture", start },
  });
  const provider: ModelProvider = {
    id: "synthetic-provider",
    async generate() {
      return {
        kind: "tool_calls",
        calls: [
          {
            id: createId("ToolCallId", "terminal-call"),
            name: tool.name,
            input: {
              workspaceId: "fixture",
              command: "status",
              argv: ["status"],
            },
          },
        ],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  };
  const providers = new ProviderRegistry();
  providers.register(provider);
  const store = createInMemoryRuntimeStore();
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: "synthetic-agent",
        name: "Synthetic agent",
        instructions: "Use the tool.",
        model: { providerId: provider.id, model: "synthetic" },
        tools: [tool],
      }),
    ],
    providers,
    store,
  });
  const session = await runtime.createSession({
    agentId: createId("AgentId", "synthetic-agent"),
  });
  await expect(
    runtime.runTurn({
      sessionId: session.id,
      input: { task: "status" },
    }),
  ).rejects.toMatchObject({ code: "POLICY_REQUIRED" });
  expect(authorize).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  const events = await store.readEvents({
    sessionId: session.id,
    afterCursor: 0,
    limit: 100,
  });
  expect(JSON.stringify(events)).toContain("POLICY_REQUIRED");
});
