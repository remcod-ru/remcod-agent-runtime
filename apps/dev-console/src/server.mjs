import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { EVE_FIXTURE_CONTRACT } from "./eve-replay.mjs";
import { createPlayground, PlaygroundError } from "./service.mjs";

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  [
    "/trace-inspection.mjs",
    ["trace-inspection.mjs", "text/javascript; charset=utf-8"],
  ],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
]);

function send(
  response,
  status,
  value,
  type = "application/json",
  extraHeaders = {},
) {
  response.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "connect-src 'self'; form-action 'none'; frame-ancestors 'none'; " +
      "base-uri 'none'",
    ...extraHeaders,
  });
  response.end(type === "application/json" ? JSON.stringify(value) : value);
}

async function readJson(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new PlaygroundError(415, "JSON_REQUIRED");
  }
  if (Number(request.headers["content-length"]) > 16384) {
    throw new PlaygroundError(413, "BODY_TOO_LARGE");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16384) throw new PlaygroundError(413, "BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new PlaygroundError(400, "INVALID_JSON");
  }
}

function cursorOf(url, keyName = "after") {
  const values = url.searchParams.getAll(keyName);
  if (
    values.length > 1 ||
    [...url.searchParams.keys()].some((key) => key !== keyName) ||
    (values.length === 1 && !/^(0|[1-9]\d*)$/.test(values[0]))
  ) {
    throw new PlaygroundError(400, "INVALID_CURSOR");
  }
  return Number(values[0] ?? 0);
}

export function createPlaygroundServer(service) {
  const server = createServer(async (request, response) => {
    try {
      const address = server.address();
      const host = "127.0.0.1:" + address.port;
      const origin = "http://" + host;
      if (
        request.headers.host !== host ||
        (request.headers.origin && request.headers.origin !== origin) ||
        request.headers["sec-fetch-site"] === "cross-site"
      ) {
        throw new PlaygroundError(403, "LOCAL_ORIGIN_REQUIRED");
      }
      const url = new URL(request.url, origin);
      if (url.origin !== origin) {
        throw new PlaygroundError(403, "LOCAL_ORIGIN_REQUIRED");
      }
      const { pathname } = url;
      const method = request.method;
      if (method === "GET" && assets.has(pathname)) {
        const [file, type] = assets.get(pathname);
        const asset = new URL("../web/" + file, import.meta.url);
        const content = await readFile(asset);
        return send(response, 200, content, type);
      }
      if (method === "GET" && pathname === "/api/config") {
        return send(response, 200, service.config());
      }
      if (pathname === "/api/runs") {
        if (method === "GET") return send(response, 200, service.list());
        if (method === "POST") {
          const run = await service.start(await readJson(request));
          return send(response, 202, run);
        }
      }
      const replay = /^\/api\/runs\/([0-9a-f-]{36})\/eve-replay$/.exec(
        pathname,
      );
      if (method === "GET" && replay) {
        const result = await service.eveReplay(
          replay[1],
          cursorOf(url, "startIndex"),
        );
        return send(response, 200, result.body, "application/x-ndjson", {
          "Content-Disposition": 'attachment; filename="eve-demo.ndjson"',
          "X-REMCOD-Replay-Contract": EVE_FIXTURE_CONTRACT,
          "X-Eve-Stream-Tail-Index": String(result.tailIndex),
        });
      }
      const match = /^\/api\/runs\/([0-9a-f-]{36})(\/cancel)?$/.exec(pathname);
      if (match) {
        const [, id, cancel] = match;
        if (method === "GET" && !cancel) {
          const result = await service.inspect(id, cursorOf(url));
          return send(response, 200, result);
        }
        if (method === "POST" && cancel) {
          const body = await readJson(request);
          if (
            !body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            Object.keys(body).length
          ) {
            throw new PlaygroundError(400, "INVALID_REQUEST");
          }
          return send(response, 200, service.cancel(id));
        }
      }
      throw new PlaygroundError(404, "NOT_FOUND");
    } catch (error) {
      if (response.destroyed || response.headersSent) return;
      const known = error instanceof PlaygroundError;
      send(response, known ? error.status : 500, {
        error: known ? error.code : "INTERNAL_ERROR",
      });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  return server;
}

export async function listenLocal(server, port) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new TypeError("Invalid playground port");
  }
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return "http://127.0.0.1:" + server.address().port;
}

async function main() {
  const service = createPlayground({
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL,
  });
  const server = createPlaygroundServer(service);
  const port = Number(process.env.REMCOD_PLAYGROUND_PORT ?? 8787);
  const url = await listenLocal(server, port);
  console.log("REMCOD Agent Playground: " + url);
  console.log("Loopback only. No production data. Runs are kept in memory.");
  const stop = async () => {
    server.close();
    server.closeAllConnections();
    await service.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  main().catch(() => {
    console.error("Playground startup failed. Check port and configuration.");
    process.exitCode = 1;
  });
}
