import { defineAgent } from "@remcod/core";
import {
  ProviderRegistry,
  type ModelProvider,
  type ModelResponse,
} from "@remcod/model-router";
import { createId, type ToolCall } from "@remcod/protocol";
import { createInMemoryTaskPlanTools } from "@remcod/tools";
import { describe, expect, it } from "vitest";

import { createInMemoryRuntimeStore, createRuntime } from "./index.js";

const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

function toolCalls(
  ...calls: Array<Omit<ToolCall, "id"> & { id: string }>
): ModelResponse {
  return {
    kind: "tool_calls",
    calls: calls.map((call) => ({
      ...call,
      id: createId("ToolCallId", call.id),
    })),
    usage,
  };
}

describe("task plan tools through the native runtime", () => {
  it("uses actual typed tool results, retains CAS conflicts and unblocks a dependent task", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "local-planning-fixture",
      async generate(request) {
        const toolMessages = request.messages.filter(
          (message) => message.role === "tool",
        );
        switch (calls++) {
          case 0:
            expect(request.tools.map((tool) => tool.name)).toEqual([
              "task_plan_create",
              "task_plan_list",
              "task_plan_update",
            ]);
            return toolCalls({
              id: "plan-create",
              name: "task_plan_create",
              input: {
                tasks: [
                  {
                    id: "inspect",
                    title: "Inspect test file",
                    priority: "P0",
                    dependsOn: [],
                  },
                  {
                    id: "review",
                    title: "Review findings",
                    priority: "P1",
                    dependsOn: ["inspect"],
                  },
                ],
              },
            });
          case 1:
            expect(toolMessages.at(-1)?.content).toMatchObject({
              ok: true,
              revision: 1,
              readyTaskIds: ["inspect"],
            });
            return toolCalls(
              {
                id: "start",
                name: "task_plan_update",
                input: {
                  expectedRevision: 1,
                  change: {
                    kind: "transition",
                    taskId: "inspect",
                    status: "in_progress",
                  },
                },
              },
              {
                id: "complete",
                name: "task_plan_update",
                input: {
                  expectedRevision: 2,
                  change: {
                    kind: "transition",
                    taskId: "inspect",
                    status: "completed",
                  },
                },
              },
            );
          case 2:
            expect(toolMessages.at(-1)?.content).toMatchObject({
              ok: true,
              revision: 3,
              readyTaskIds: ["review"],
            });
            return toolCalls(
              {
                id: "stale",
                name: "task_plan_update",
                input: {
                  expectedRevision: 1,
                  change: {
                    kind: "transition",
                    taskId: "review",
                    status: "cancelled",
                  },
                },
              },
              {
                id: "list",
                name: "task_plan_list",
                input: { expectedRevision: 3 },
              },
            );
          case 3: {
            expect(toolMessages.at(-2)?.content).toEqual({
              ok: false,
              code: "REVISION_CONFLICT",
              currentRevision: 3,
            });
            const snapshot = toolMessages.at(-1)?.content;
            expect(snapshot).toMatchObject({
              ok: true,
              revision: 3,
              readyTaskIds: ["review"],
              draftOnly: true,
              durability: "process-local",
            });
            if (snapshot === undefined) throw new Error("Missing tool result");
            return { kind: "message", content: snapshot, usage };
          }
          default:
            throw new Error("Unexpected model call");
        }
      },
    };
    const providers = new ProviderRegistry();
    providers.register(provider);
    const agent = defineAgent({
      id: "plan-agent",
      name: "Planning fixture",
      instructions: "Track a draft plan; do not execute external work.",
      model: { providerId: provider.id, model: "scripted" },
      tools: createInMemoryTaskPlanTools(),
    });
    const runtime = createRuntime({
      agents: [agent],
      providers,
      store: createInMemoryRuntimeStore(),
    });
    const session = await runtime.createSession({
      agentId: createId("AgentId", agent.id),
    });
    const result = await runtime.runTurn({
      sessionId: session.id,
      input: "Plan the inspection and review",
    });
    expect(result.session.status).toBe("completed");
    expect(result.output).toMatchObject({
      revision: 3,
      readyTaskIds: ["review"],
      tasks: [
        { id: "inspect", status: "completed" },
        { id: "review", status: "pending" },
      ],
    });
    expect(calls).toBe(4);
    const succeeded = [];
    for await (const event of runtime.events({
      sessionId: session.id,
      afterCursor: 0,
    })) {
      if (event.type === "tool.completed") succeeded.push(event);
    }
    expect(succeeded).toHaveLength(5);
  });
});
