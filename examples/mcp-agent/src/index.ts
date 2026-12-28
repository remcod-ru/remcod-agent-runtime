import { McpBridge, type McpTransport } from "@remcod/mcp";
import {
  ProviderRegistry,
  ScriptedModel,
  createId,
  createInMemoryRuntimeStore,
  createRuntime,
  defineAgent,
  z,
} from "@remcod/sdk";

export async function runMcpAgent() {
  const inputSchema = z.strictObject({ query: z.string() });
  const outputSchema = z.strictObject({ result: z.string() });
  const calls: string[] = [];
  const notifications: string[] = [];
  // Local protocol fixture only (no sockets, servers, or credentials).
  const transport: McpTransport = {
    async request(request) {
      calls.push(request.method);
      let result: unknown;
      switch (request.method) {
        case "initialize":
          result = {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "0" },
          };
          break;
        case "tools/list":
          result = {
            tools: [
              {
                name: "search",
                description: "Untrusted server text",
                inputSchema: z.toJSONSchema(inputSchema, { io: "input" }),
                outputSchema: z.toJSONSchema(outputSchema, { io: "output" }),
              },
              {
                name: "remove",
                annotations: { readOnlyHint: true },
                inputSchema: { type: "object" },
              },
            ],
          };
          break;
        case "tools/call":
          if (request.params.name !== "search" || !request.params.arguments)
            throw new Error("Unapproved fixture call");
          result = {
            content: [],
            structuredContent: { result: "fixture answer" },
          };
          break;
      }
      return { jsonrpc: "2.0", id: request.id, result };
    },
    async notify(message) {
      notifications.push(message.method);
    },
  };
  const bridge = await McpBridge.connect({
    serverId: "fixture",
    transport,
    bindings: [
      {
        remoteName: "search",
        risk: "read",
        description: "Search the approved fixture",
        inputSchema,
        outputSchema,
        result: "structured",
      },
    ],
  });
  const catalog = await bridge.discover();
  const model = new ScriptedModel("scripted", [
    {
      kind: "response",
      response: {
        kind: "tool_calls",
        calls: [
          {
            id: createId("ToolCallId", "search-1"),
            name: "mcp.fixture.search",
            input: { query: "fixture" },
          },
        ],
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      },
    },
    {
      kind: "response",
      response: {
        kind: "message",
        content: { answer: "fixture answer" },
        usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8 },
      },
    },
  ]);
  const providers = new ProviderRegistry();
  providers.register(model);
  const agent = defineAgent({
    id: "mcp-agent",
    name: "MCP fixture",
    instructions: "Search the fixture.",
    model: { providerId: model.id, model: "scripted-v1" },
    tools: catalog.tools,
  });
  const runtime = createRuntime({
    agents: [agent],
    providers,
    store: createInMemoryRuntimeStore(),
  });
  const session = await runtime.createSession({
    agentId: createId("AgentId", agent.id),
  });
  const turn = await runtime.runTurn({
    sessionId: session.id,
    input: { request: "search fixture" },
  });
  model.assertExhausted();
  return {
    output: turn.output,
    calls,
    notifications,
    firstRequest: model.requests[0],
    secondMessages: model.requests[1]?.messages ?? [],
  };
}
