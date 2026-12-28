# MCP agent (synthetic integration example)

A local MCP transport fixture supplies a pinned read-only tool to the existing
runtime SDK. An unconfigured tool is omitted regardless of its remote read-only
hint. No live MCP endpoint, credentials, network or model billing are involved.

From the workspace root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @remcod/example-mcp-agent start
```

Expected output: `{"answer":"fixture answer"}`.

This example is private and demonstrates only the initial tool bridge, not
production authentication, tasks, resources, prompts or reconnect recovery.
