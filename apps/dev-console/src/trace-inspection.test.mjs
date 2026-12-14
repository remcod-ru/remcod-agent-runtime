import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import {
  formatTraceDuration,
  summarizeTrace,
  traceEventLabel,
  traceEventMatches,
} from "../web/trace-inspection.mjs";
import { createPlaygroundServer, listenLocal } from "./server.mjs";
import { createPlayground } from "./service.mjs";

async function completed(service, scenario) {
  const started = await service.start({ mode: "demo", scenario });
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const page = await service.inspect(started.id);
    if (page.run.status !== "running") {
      expect(page.run.status).toBe("completed");
      return page;
    }
    await delay(10);
  }
  throw new Error("Demo did not complete");
}

describe("read-only run inspector", () => {
  it.each([
    ["estimate", 1],
    ["projects", 2],
    ["task", 2],
  ])("projects actual demo %s", async (scenario, toolCount) => {
    const service = createPlayground();
    try {
      const page = await completed(service, scenario);
      const snapshot = summarizeTrace(page.events);
      expect(snapshot.schemaVersion).toBe(1);
      expect(snapshot.kind).toBe("remcod.run-inspection");
      expect(summarizeTrace(page.events)).toEqual(snapshot);
      expect(snapshot.integrity).toEqual({
        valid: true,
        cursor: page.events.length,
        error: null,
      });
      expect(snapshot.counts).toEqual({
        steps: 2 + toolCount,
        modelCalls: 2,
        toolCalls: toolCount,
        errorEvents: 0,
        observedInputTokens: 0,
        observedOutputTokens: 0,
      });
      expect(snapshot.steps).toHaveLength(2 + toolCount);
      expect(snapshot.steps.every((step) => step.status === "completed")).toBe(
        true,
      );
      expect(snapshot.steps[0].kind).toBe("model");
      expect(snapshot.steps.at(-1).kind).toBe("model");
      expect(snapshot.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(snapshot.steps.every((step) => step.durationMs >= 0)).toBe(true);

      const partial = summarizeTrace(
        page.events.slice(
          0,
          page.events.findIndex((event) => event.type === "model.completed"),
        ),
      );
      expect(partial.integrity.valid).toBe(true);
      expect(partial.steps.at(-1).status).toBe("running");
      expect(partial.steps.at(-1).durationMs).toBeNull();
      expect(service.list()).toHaveLength(1);
    } finally {
      await service.close();
    }
  });

  it("excludes user payloads, result text and errors from metadata", async () => {
    const service = createPlayground();
    try {
      const page = await completed(service, "estimate");
      const marker = "fixture-private-value";
      const events = page.events.map((event) => {
        if (event.type === "tool.requested") {
          return {
            ...event,
            data: {
              ...event.data,
              call: { ...event.data.call, input: { note: marker } },
            },
          };
        }
        if (
          event.type === "tool.completed" ||
          event.type === "session.completed"
        ) {
          return { ...event, data: { ...event.data, output: marker } };
        }
        return event;
      });
      expect(JSON.stringify(events)).toContain(marker);
      const snapshot = summarizeTrace(events);
      expect(snapshot.integrity.valid).toBe(true);
      expect(JSON.stringify(snapshot)).not.toContain(marker);
      expect(snapshot.steps.map((step) => step.label)).toContain(
        "calculate_estimate",
      );
      const failed = {
        ...events.at(-1),
        type: "session.failed",
        data: { error: { message: marker, code: "PROVIDER_FAILED" } },
      };
      const withFailure = [...events.slice(0, -1), failed];
      const failureSnapshot = summarizeTrace(withFailure);
      expect(failureSnapshot.counts.errorEvents).toBe(1);
      expect(JSON.stringify(failureSnapshot)).not.toContain(marker);
    } finally {
      await service.close();
    }
  });

  it("detects duplicates, cross-session records, gaps and orphan steps", async () => {
    const service = createPlayground();
    try {
      const page = await completed(service, "estimate");
      const original = page.events;
      const duplicate = [
        ...original.slice(0, 2),
        original[1],
        ...original.slice(2),
      ];
      expect(summarizeTrace(duplicate).integrity).toEqual({
        valid: false,
        cursor: 2,
        error: "INVALID_EVENT_SEQUENCE",
      });
      const foreign = [
        { ...original[0] },
        { ...original[1], sessionId: "foreign" },
      ];
      expect(summarizeTrace(foreign).integrity.valid).toBe(false);
      expect(summarizeTrace([original[0], original[2]]).integrity.valid).toBe(
        false,
      );
      const orphan = {
        ...original[1],
        type: "step.completed",
        stepId: "missing",
        data: {},
      };
      expect(summarizeTrace([original[0], orphan]).integrity.error).toBe(
        "INVALID_STEP_TERMINAL",
      );
    } finally {
      await service.close();
    }
  });

  it("filters metadata by category and name, not tool arguments", () => {
    const tool = {
      type: "tool.requested",
      data: { call: { name: "get_project", input: { secret: "hidden" } } },
    };
    expect(traceEventLabel(tool)).toBe("tool.requested · get_project");
    expect(traceEventMatches(tool, "tools", "GET_PROJECT")).toBe(true);
    expect(traceEventMatches(tool, "tools", "hidden")).toBe(false);
    expect(traceEventMatches(tool, "model", "")).toBe(false);
    const failed = { type: "model.failed", data: { message: "private" } };
    expect(traceEventMatches(failed, "errors", "failed")).toBe(true);
    expect(traceEventMatches(failed, "model", "failed")).toBe(true);
    expect(traceEventMatches(failed, "tools", "")).toBe(false);
    expect(traceEventLabel(null)).toBe("invalid-event");
  });

  it("formats observed duration without inventing an ongoing end time", () => {
    expect(formatTraceDuration(null)).toBe("—");
    expect(formatTraceDuration(123)).toBe("123 мс");
    expect(formatTraceDuration(1250)).toBe("1.3 с");
    expect(formatTraceDuration(65000)).toBe("1 мин 5 с");
  });

  it("serves the real inspector module and accessible controls locally", async () => {
    const service = createPlayground();
    const server = createPlaygroundServer(service);
    const origin = await listenLocal(server, 0);
    try {
      const html = await (await fetch(origin)).text();
      for (const id of [
        "trace-timeline",
        "event-filter",
        "event-search",
        "raw-payloads",
        "export-inspection",
        "trace-integrity",
      ]) {
        expect(html).toContain('id="' + id + '"');
      }
      const module = await fetch(origin + "/trace-inspection.mjs");
      expect(module.status).toBe(200);
      expect(module.headers.get("content-type")).toContain("text/javascript");
      expect(await module.text()).toContain("export function summarizeTrace");
    } finally {
      await service.close();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  });
});
