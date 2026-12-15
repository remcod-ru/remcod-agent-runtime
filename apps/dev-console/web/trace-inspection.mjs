// Read-only trace metadata. Never copy user input, tool arguments, tool
// results, model text, error messages, credentials, or reasoning payloads.
const failureTypes = new Set([
  "session.failed",
  "step.failed",
  "model.failed",
  "tool.failed",
]);

const terminalSteps = new Map([
  ["step.completed", "completed"],
  ["step.failed", "failed"],
  ["step.cancelled", "cancelled"],
]);

function timestamp(value) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function duration(start, end) {
  return start !== null && end !== null && end >= start ? end - start : null;
}

function label(value) {
  return typeof value === "string" ? value.slice(0, 160) : "";
}

export function traceEventLabel(event) {
  if (!event || typeof event.type !== "string") return "invalid-event";
  const data = event.data ?? {};
  let detail = "";
  if (event.type === "step.started") detail = label(data.step?.kind);
  if (event.type === "model.requested") detail = label(data.model);
  if (event.type === "tool.requested") detail = label(data.call?.name);
  if (event.type === "tool.started") detail = label(data.toolName);
  return detail ? event.type + " · " + detail : event.type;
}

export function traceEventMatches(event, filter, search = "") {
  const type = typeof event?.type === "string" ? event.type : "invalid-event";
  const matches =
    filter === "all" ||
    (filter === "errors" && failureTypes.has(type)) ||
    (filter === "model" && type.startsWith("model.")) ||
    (filter === "tools" && type.startsWith("tool.")) ||
    (filter === "interaction" && type.startsWith("input.")) ||
    (filter === "lifecycle" && /^(session|turn|step)\./.test(type));
  return (
    matches &&
    traceEventLabel(event)
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase())
  );
}

/** Projection of an observed contiguous prefix, never executable state. */
export function summarizeTrace(events) {
  const steps = new Map();
  // Keep correlation and attempt state out of the exported metadata.
  const progress = new Map();
  const turns = new Set();
  const ids = new Set();
  const counts = {
    steps: 0,
    modelCalls: 0,
    toolCalls: 0,
    errorEvents: 0,
    observedInputTokens: 0,
    observedOutputTokens: 0,
  };
  let sessionId;
  let first = null;
  let last = null;
  let cursor = 0;
  let error = null;

  for (const event of events) {
    if (
      !event ||
      typeof event.type !== "string" ||
      typeof event.id !== "string" ||
      typeof event.sessionId !== "string" ||
      !event.sessionId ||
      (sessionId !== undefined && sessionId !== event.sessionId) ||
      event.cursor !== cursor + 1 ||
      ids.has(event.id) ||
      (cursor === 0 && event.type !== "session.created") ||
      (cursor > 0 && event.type === "session.created")
    ) {
      error = "INVALID_EVENT_SEQUENCE";
      break;
    }
    const at = timestamp(event.occurredAt);
    if (at === null) {
      error = "INVALID_EVENT_TIME";
      break;
    }
    const data = event.data ?? {};
    const step = steps.get(event.stepId);
    const state = progress.get(event.stepId);
    const terminal = terminalSteps.get(event.type);
    if (state && state.turnId !== event.turnId) {
      error = "INVALID_STEP_TURN";
      break;
    }
    if (event.type === "turn.created") {
      if (
        typeof event.turnId !== "string" ||
        !event.turnId.trim() ||
        data.turn?.id !== event.turnId ||
        data.turn.sessionId !== event.sessionId ||
        turns.has(event.turnId)
      ) {
        error = "INVALID_TURN_START";
        break;
      }
      turns.add(event.turnId);
    } else if (event.type === "step.started") {
      const record = data.step;
      if (
        !record ||
        typeof event.stepId !== "string" ||
        !event.stepId.trim() ||
        !turns.has(event.turnId) ||
        record.id !== event.stepId ||
        record.sessionId !== event.sessionId ||
        record.turnId !== event.turnId ||
        record.status !== "running" ||
        !["model", "tool", "compaction"].includes(record.kind) ||
        steps.has(event.stepId) ||
        timestamp(record.startedAt) === null
      ) {
        error = "INVALID_STEP_START";
        break;
      }
      progress.set(record.id, { turnId: event.turnId, phase: "idle" });
      steps.set(record.id, {
        id: record.id,
        kind: record.kind,
        status: "running",
        startedAt: timestamp(record.startedAt),
        finishedAt: null,
        durationMs: null,
        label: record.kind,
        modelAttempts: 0,
        inputTokens: 0,
        outputTokens: 0,
      });
      counts.steps += 1;
    } else if (terminal) {
      if (
        !step ||
        step.status !== "running" ||
        (terminal === "completed" &&
          step.kind !== "compaction" &&
          state.phase !== "completed")
      ) {
        error = "INVALID_STEP_TERMINAL";
        break;
      }
      step.status = terminal;
      step.finishedAt = at;
      step.durationMs = duration(step.startedAt, at);
    } else if (event.type === "model.requested") {
      if (
        !step ||
        step.kind !== "model" ||
        step.status !== "running" ||
        !["idle", "failed"].includes(state.phase) ||
        data.attempt !== step.modelAttempts + 1
      ) {
        error = "INVALID_MODEL_STEP";
        break;
      }
      state.phase = "requested";
      step.label = [label(data.providerId), label(data.model)]
        .filter(Boolean)
        .join(" / ");
      step.modelAttempts += 1;
      counts.modelCalls += 1;
    } else if (event.type === "model.failed") {
      if (
        !step ||
        step.kind !== "model" ||
        step.status !== "running" ||
        state.phase !== "requested" ||
        data.attempt !== step.modelAttempts
      ) {
        error = "INVALID_MODEL_STEP";
        break;
      }
      state.phase = "failed";
    } else if (event.type === "model.completed") {
      if (
        !step ||
        step.kind !== "model" ||
        step.status !== "running" ||
        state.phase !== "requested"
      ) {
        error = "INVALID_MODEL_STEP";
        break;
      }
      const input = data.usage?.inputTokens;
      const output = data.usage?.outputTokens;
      if (
        !Number.isSafeInteger(input) ||
        input < 0 ||
        !Number.isSafeInteger(output) ||
        output < 0 ||
        !Number.isSafeInteger(counts.observedInputTokens + input) ||
        !Number.isSafeInteger(counts.observedOutputTokens + output)
      ) {
        error = "INVALID_MODEL_USAGE";
        break;
      }
      state.phase = "completed";
      step.inputTokens += input;
      step.outputTokens += output;
      counts.observedInputTokens += input;
      counts.observedOutputTokens += output;
    } else if (event.type === "tool.requested") {
      if (
        !step ||
        step.kind !== "tool" ||
        step.status !== "running" ||
        state.phase !== "idle" ||
        typeof data.call?.id !== "string" ||
        !data.call.id.trim()
      ) {
        error = "INVALID_TOOL_STEP";
        break;
      }
      state.phase = "requested";
      state.callId = data.call.id;
      step.label = label(data.call.name) || "tool";
      counts.toolCalls += 1;
    } else if (
      ["tool.started", "tool.completed", "tool.failed"].includes(event.type)
    ) {
      // Cache hits and pre-execution failures do not emit tool.started.
      if (
        !step ||
        step.kind !== "tool" ||
        step.status !== "running" ||
        state.callId !== data.toolCallId ||
        !(
          state.phase === "requested" ||
          (state.phase === "started" && event.type !== "tool.started")
        )
      ) {
        error = "INVALID_TOOL_STEP";
        break;
      }
      state.phase = event.type.slice("tool.".length);
    }
    if (failureTypes.has(event.type)) counts.errorEvents += 1;
    sessionId ??= event.sessionId;
    first ??= at;
    last = at;
    cursor = event.cursor;
    ids.add(event.id);
  }

  return {
    schemaVersion: 1,
    kind: "remcod.run-inspection",
    counts,
    steps: [...steps.values()],
    elapsedMs: duration(first, last),
    integrity: { valid: error === null, cursor, error },
  };
}

export function formatTraceDuration(ms) {
  if (ms === null) return "—";
  if (ms < 1000) return ms + " мс";
  if (ms < 60000) return (ms / 1000).toFixed(1) + " с";
  return (
    Math.floor(ms / 60000) + " мин " + Math.floor((ms % 60000) / 1000) + " с"
  );
}
