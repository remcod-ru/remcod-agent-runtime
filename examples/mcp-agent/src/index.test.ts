import { describe, expect, it } from "vitest";
import { runMcpAgent } from "./index.js";

describe("external SDK/MCP consumer", () => {
  it("only exposes the trusted binding and carries the MCP result through the existing runtime", async () => {
    const result = await runMcpAgent();
    expect(result.output).toEqual({ answer: "fixture answer" });
    expect(result.calls).toEqual(["initialize", "tools/list", "tools/call"]);
    expect(result.notifications).toEqual(["notifications/initialized"]);
    expect(result.firstRequest?.tools).toHaveLength(1);
    expect(result.firstRequest?.tools?.[0]).toMatchObject({
      name: "mcp.fixture.search",
      description: "Search the approved fixture",
    });
    expect(result.secondMessages).toContainEqual({
      role: "tool",
      toolCallId: "search-1",
      content: { result: "fixture answer" },
    });
  });
});
