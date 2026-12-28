# MCP tool bridge (initial R6.7 slice)

Private, transport-neutral adapter for the MCP **core** tool lifecycle. This is
not an MCP server implementation, transport SDK, authorization gateway or
long-running task implementation. Its only supported executable bindings are
explicitly configured read-only tools.

## Compatibility matrix

| Protocol edition | Initialize/initialized | Bounded tools/list + tools/call | Tasks |
| ---------------- | ---------------------- | ------------------------------- | ----- |
| 2025-06-18       | Yes                    | Yes                             | No    |
| 2025-11-25       | Yes                    | Yes                             | No    |
| Anything else    | Rejected               | No                              | No    |

Independent implementation based on the official, dated
[MCP lifecycle (2025-06-18)](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle),
[MCP lifecycle (2025-11-25)](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
and [tools (2025-11-25)](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
specification pages (accessed 2026-12-28). The task extension is not negotiated or
silently simulated.

## Composition

```ts
import { McpBridge, type McpTransport } from "@remcod/mcp";
import { defineAgent, z } from "@remcod/sdk";

// Implement this trusted transport per deployment; no implicit URLs, tokens,
// environment discovery or network requests by the adapter.
declare const transport: McpTransport;
const bridge = await McpBridge.connect({
  serverId: "index",
  transport,
  bindings: [
    {
      remoteName: "search",
      description: "Search the approved read-only index",
      risk: "read",
      inputSchema: z.strictObject({ query: z.string().min(1) }),
      outputSchema: z.strictObject({ result: z.string() }),
      result: "structured",
    },
  ],
});
const catalog = await bridge.discover();
const agent = defineAgent({
  id: "index-agent",
  name: "Index agent",
  instructions: "Search the approved index.",
  model: { providerId: "configured-provider", model: "configured-model" },
  tools: catalog.tools,
});
```

The catalog carries a protocol version, local revision and expiry timestamp in
the injected monotonic clock's milliseconds. Refresh replaces the catalog and
revokes old tool references, even if refresh fails. The transport owner must
call `invalidate()` on list-change notifications or connection loss, and create
a new bridge on reconnect; never automatically replay an ambiguous call.
Configuration must use distinct server IDs across bridges. Available tools are
named `mcp.<serverId>.<remoteName>`. The runtime still enforces its own exact tool
names and idempotency boundary.

Remote descriptions are clearly labeled **untrusted** in inspection metadata;
the model-visible description and risk come solely from local configuration.
Unconfigured tools, write/privileged/draft tools, task-required tools and schema
mismatches are never exposed as runtime tools. The binding compares the remote
object-shaped JSON Schema with the canonical schema emitted by the trusted local
Zod validators (2020-12 dialect, optional root dialect marker). This deliberately
restricted profile does not support arbitrary third-party JSON Schema, remote
refs, custom schema translation, non-text unstructured blocks or task handles.
For one plain text result, choose `result: "text"` with a trusted string output
validator and require the remote tool to omit a structured output schema.

Discovery is all-or-nothing, limited to 8 pages and 128 tools; each decoded
message is bounded to 128 KiB, tool arguments to 32 KiB, tree depth to 32 and
node count to 12,000. The injected transport must independently enforce a byte
limit before decoding, correlate JSON-RPC IDs, propagate cancellation, close
incompatible connections, and, for HTTP, apply the negotiated protocol header.
The bridge times out the complete operation; all bridge errors are non-retryable
and remote diagnostic strings are never forwarded as errors.

A matching schema and local read classification don't prove server behavior.
Use only reviewed, isolated server deployments and operation-level permissions;
remote hints and a successful handshake confer no authorization. No discovery
results should be interpreted as instructions. This slice does not provide
Credential Handles, Capability Gateway, resource/prompt catalog, real HTTP or
stdio transports, session recovery or long-running Universal Task Handles.
Those remain separate acceptance criteria of #43 and dependencies #32/#37/#40.
