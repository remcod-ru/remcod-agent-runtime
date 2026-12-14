import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import { encodeEveFixture, projectEveFixture } from "./eve-replay.mjs";
import { createPlaygroundServer, listenLocal } from "./server.mjs";
import { createPlayground } from "./service.mjs";

async function completed(service, scenario = "estimate") {
  const started = await service.start({ mode: "demo", scenario });
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const page = await service.inspect(started.id);
    if (page.run.status !== "running") {
      expect(page.run.status).toBe("completed");
      return { id: started.id, page };
    }
    await delay(10);
  }
  throw new Error("Demo did not complete");
}

function rows(body) {
  return body.split("\n").filter(Boolean).map(JSON.parse);
}

function fixtureSession(page) {
  const first = page.events[0].data.session;
  return {
    ...first,
    status: "completed",
    version: 2,
    lastEventCursor: page.events.length,
  };
}

describe("source-derived Eve replay fixture", () => {
  it.each([
    ["estimate", ["calculate_estimate"]],
    ["projects", ["list_projects", "get_project"]],
    ["task", ["get_project", "draft_task"]],
  ])("projects actual demo %s", async (scenario, toolNames) => {
    const service = createPlayground();
    try {
      const { id, page } = await completed(service, scenario);
      const exported = await service.eveReplay(id);
      const records = rows(exported.body);
      const facts = records.flatMap((row) => row.facts);
      const requested = facts.filter((item) => item.type === "call.requested");
      const settled = facts.filter((item) => item.type === "call.settled");
      const usage = facts.filter((item) => item.type === "usage.recorded");

      expect(records).toHaveLength(page.events.length);
      expect(exported.tailIndex).toBe(records.length);
      expect(requested.map((item) => item.data.capability.name)).toEqual(
        toolNames,
      );
      expect(settled.map((item) => item.data.callId)).toEqual(
        requested.map((item) => item.data.callId),
      );
      const nativeResults = page.events.filter(
        (event) => event.type === "tool.completed",
      );
      expect(settled.map((item) => item.data.output)).toEqual(
        nativeResults.map((event) => event.data.output),
      );
      expect(usage).toHaveLength(2);
      expect(facts.at(-2)).toEqual({
        type: "content.completed",
        data: {
          kind: "text",
          phase: "reply",
          partId: "reply-fixture-1",
          value: JSON.stringify(page.run.output),
        },
      });
      expect(facts.at(-1)).toEqual({
        type: "session.ended",
        data: { outcome: "completed" },
      });
      expect(exported.body).not.toContain(id);
      expect(await service.eveReplay(id)).toEqual(exported);

      for (let index = 0; index <= records.length; index += 1) {
        const suffix = await service.eveReplay(id, index);
        expect(rows(suffix.body)).toEqual(records.slice(index));
        expect(suffix.tailIndex).toBe(records.length);
      }
      await expect(
        service.eveReplay(id, records.length + 1),
      ).rejects.toMatchObject({ code: "REPLAY_INVALID_INDEX", status: 400 });
      expect(service.list()).toHaveLength(1);
    } finally {
      await service.close();
    }
  });

  it("rejects malformed, missing, duplicate and foreign native records", async () => {
    const service = createPlayground();
    try {
      const { page } = await completed(service);
      const session = fixtureSession(page);
      const events = page.events;
      expect(projectEveFixture(session, events)).toHaveLength(events.length);
      const invalid = [
        events.slice(0, -1),
        [events[0], events[0], ...events.slice(2)],
        [events[0], { ...events[1], sessionId: "foreign" }, ...events.slice(2)],
        [events[0], { ...events[1], cursor: 9 }, ...events.slice(2)],
        [...events.slice(0, -1), { ...events.at(-1), type: "unknown" }],
      ];
      for (const history of invalid) {
        expect(() => projectEveFixture(session, history)).toThrow(
          "REPLAY_INVALID_HISTORY",
        );
      }
      const records = projectEveFixture(session, events);
      for (const cursor of [-1, 0.1, NaN, records.length + 1]) {
        expect(() => encodeEveFixture(records, cursor)).toThrow(
          "REPLAY_INVALID_INDEX",
        );
      }
    } finally {
      await service.close();
    }
  });

  it("does not simulate unsupported interactions or null tool results", async () => {
    const service = createPlayground();
    try {
      const { page } = await completed(service);
      const session = fixtureSession(page);
      const events = page.events;
      const interaction = events.map((event) =>
        event.type === "model.requested"
          ? {
              protocolVersion: event.protocolVersion,
              id: event.id,
              cursor: event.cursor,
              sessionId: event.sessionId,
              turnId: event.turnId,
              stepId: event.stepId,
              correlationId: event.correlationId,
              occurredAt: event.occurredAt,
              type: "input.requested",
              data: { requestId: "fixture", prompt: "Fixture?" },
            }
          : event,
      );
      expect(() => projectEveFixture(session, interaction)).toThrow(
        "REPLAY_UNSUPPORTED_EVENT",
      );
      const nullTool = events.map((event) =>
        event.type === "tool.completed"
          ? { ...event, data: { ...event.data, output: null } }
          : event,
      );
      expect(() => projectEveFixture(session, nullTool)).toThrow(
        "REPLAY_UNSUPPORTED_EVENT",
      );
    } finally {
      await service.close();
    }
  });

  it("never exports live model runs, even with synthetic mock responses", async () => {
    const service = createPlayground({
      apiKey: "example-fixture-key",
      model: "fixture-model",
      fetchImpl: async () =>
        Response.json({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "fixture only" }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }),
    });
    try {
      const run = await service.start({ mode: "openai", prompt: "Test" });
      await expect(service.eveReplay(run.id)).rejects.toMatchObject({
        status: 409,
        code: "REPLAY_DEMO_COMPLETED_ONLY",
      });
      for (let attempt = 0; attempt < 250; attempt += 1) {
        const page = await service.inspect(run.id);
        if (page.run.status !== "running") break;
        await delay(10);
      }
      expect((await service.inspect(run.id)).run.status).toBe("completed");
      await expect(service.eveReplay(run.id)).rejects.toMatchObject({
        status: 409,
        code: "REPLAY_DEMO_COMPLETED_ONLY",
      });
    } finally {
      await service.close();
    }
  });

  it("serves NDJSON fixture and exact suffix with no write endpoint", async () => {
    const service = createPlayground();
    const server = createPlaygroundServer(service);
    const origin = await listenLocal(server, 0);
    try {
      const { id } = await completed(service);
      const url = origin + "/api/runs/" + id + "/eve-replay";
      const full = await fetch(url);
      expect(full.status).toBe(200);
      expect(full.headers.get("content-type")).toContain(
        "application/x-ndjson",
      );
      expect(full.headers.get("x-remcod-replay-contract")).toBe(
        "eve-v27-fixture-1",
      );
      const records = rows(await full.text());
      expect(full.headers.get("x-eve-stream-tail-index")).toBe(
        String(records.length),
      );
      const suffix = await fetch(url + "?startIndex=3");
      expect(rows(await suffix.text())).toEqual(records.slice(3));
      const empty = await fetch(url + "?startIndex=" + records.length);
      expect(await empty.text()).toBe("");
      const malformed = await fetch(url + "?startIndex=0&startIndex=1");
      expect(malformed.status).toBe(400);
      const write = await fetch(url, { method: "POST" });
      expect(write.status).toBe(404);
      const foreign = await fetch(url, {
        headers: { Origin: "https://foreign.example" },
      });
      expect(foreign.status).toBe(403);
      expect(service.list()).toHaveLength(1);
    } finally {
      await service.close();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  });
});
