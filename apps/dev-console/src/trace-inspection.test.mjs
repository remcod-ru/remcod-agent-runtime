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

  it("counts usage once and rejects a second completion with a fresh ID and cursor", async () => {
    const service = createPlayground();
    try {
      const { events } = await completed(service, "estimate");
      const index = events.findIndex(
        (event) => event.type === "model.completed",
      );
      const completion = events[index];
      completion.data.usage = {
        inputTokens: 40,
        outputTokens: 10,
        totalTokens: 50,
      };
      const prefix = events.slice(0, index + 1);
      expect(summarizeTrace(prefix).integrity.valid).toBe(true);
      const snapshot = summarizeTrace([
        ...prefix,
        { ...completion, id: "another-completion", cursor: prefix.length + 1 },
      ]);
      expect(snapshot.integrity).toEqual({
        valid: false,
        cursor: prefix.length,
        error: "INVALID_MODEL_STEP",
      });
      expect(snapshot.counts.observedInputTokens).toBe(40);
      expect(snapshot.counts.observedOutputTokens).toBe(10);
    } finally {
      await service.close();
    }
  });

  it("keeps a legitimate retry but rejects missing requests and overlapping attempts", async () => {
    const service = createPlayground();
    try {
      const { events } = await completed(service, "estimate");
      const index = events.findIndex(
        (event) => event.type === "model.requested",
      );
      const request = events[index];
      const completion = events[index + 1];
      const failed = {
        ...request,
        type: "model.failed",
        id: "failed-attempt",
        data: {
          attempt: 1,
          error: {
            code: "PROVIDER_FAILED",
            message: "private",
            retryable: true,
          },
        },
      };
      const retry = {
        ...request,
        id: "retry",
        data: { ...request.data, attempt: 2 },
      };
      const prefix = events.slice(0, index);
      const inspect = (...tail) =>
        summarizeTrace([
          ...prefix,
          ...tail.map((event, i) => ({ ...event, cursor: index + i + 1 })),
        ]);
      const retried = inspect(
        request,
        failed,
        retry,
        completion,
        events[index + 2],
      );
      expect(retried.integrity.valid).toBe(true);
      expect(retried.counts.modelCalls).toBe(2);
      expect(retried.counts.errorEvents).toBe(1);
      expect(retried.steps[0].status).toBe("completed");
      expect(JSON.stringify(retried)).not.toContain("private");
      for (const tail of [
        [completion],
        [retry],
        [request, retry],
        [request, failed, completion],
        [request, events[index + 2]],
      ]) {
        expect(inspect(...tail).integrity.valid).toBe(false);
      }
    } finally {
      await service.close();
    }
  });

  it("rejects foreign turns in step events and duplicate tool requests", async () => {
    const service = createPlayground();
    try {
      const { events } = await completed(service, "projects");
      for (const type of [
        "model.completed",
        "step.completed",
        "tool.requested",
        "tool.completed",
      ]) {
        const index = events.findIndex((event) => event.type === type);
        const wrongTurn = { ...events[index], turnId: "foreign-turn" };
        expect(
          summarizeTrace([...events.slice(0, index), wrongTurn]).integrity,
        ).toEqual({
          valid: false,
          cursor: index,
          error: "INVALID_STEP_TURN",
        });
      }
      const index = events.findIndex(
        (event) => event.type === "tool.requested",
      );
      const duplicate = {
        ...events[index],
        id: "another-request",
        cursor: index + 2,
      };
      const snapshot = summarizeTrace([
        ...events.slice(0, index + 1),
        duplicate,
      ]);
      expect(snapshot.integrity.error).toBe("INVALID_TOOL_STEP");
      expect(snapshot.counts.toolCalls).toBe(1);
    } finally {
      await service.close();
    }
  });

  it("binds tools to their request without requiring a start for cached results", async () => {
    const service = createPlayground();
    try {
      const { events } = await completed(service, "estimate");
      const start = events.findIndex((event) => event.type === "tool.started");
      const cached = events
        .filter((_, i) => i !== start)
        .map((event, i) => ({
          ...event,
          cursor: i + 1,
        }));
      const snapshot = summarizeTrace(cached);
      expect(snapshot.integrity.valid).toBe(true);
      expect(snapshot.counts.toolCalls).toBe(1);
      expect(JSON.stringify(snapshot)).not.toContain(events[start].turnId);
      expect(JSON.stringify(snapshot)).not.toContain(
        events[start].data.toolCallId,
      );

      const result = cached[start];
      const wrongCall = {
        ...result,
        data: { ...result.data, toolCallId: "foreign-call" },
      };
      expect(
        summarizeTrace([...cached.slice(0, start), wrongCall]).integrity.error,
      ).toBe("INVALID_TOOL_STEP");
      const failed = {
        ...result,
        type: "tool.failed",
        data: {
          toolCallId: result.data.toolCallId,
          error: {
            code: "TOOL_FAILED",
            message: "private",
            retryable: false,
          },
        },
      };
      const prefix = [...cached.slice(0, start), failed];
      expect(summarizeTrace(prefix).integrity.valid).toBe(true);
      expect(
        summarizeTrace([...prefix, cached[start + 1]]).integrity.valid,
      ).toBe(false);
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
