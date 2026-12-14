import { RuntimeEventSchema, SessionSchema } from "@remcod/protocol";

export const EVE_FIXTURE_CONTRACT = "eve-v27-fixture-1";
export const MAX_FIXTURE_EVENTS = 512;
const FIXTURE_TIME = "2026-01-01T00:00:00.000Z";

export class ReplayFixtureError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function invalid() {
  throw new ReplayFixtureError("REPLAY_INVALID_HISTORY");
}

function unsupported() {
  throw new ReplayFixtureError("REPLAY_UNSUPPORTED_EVENT");
}

function fact(type, data) {
  return { type, data };
}

function textOutput(value) {
  if (value === undefined) invalid();
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * Source-derived, synthetic replay format for successful single-turn demos.
 * This is not a live Eve transport, session API, or a full stream v27 encoder.
 */
export function projectEveFixture(rawSession, rawEvents) {
  const parsed = SessionSchema.safeParse(rawSession);
  if (!parsed.success) invalid();
  const session = parsed.data;
  if (
    session.status !== "completed" ||
    !Array.isArray(rawEvents) ||
    rawEvents.length < 1 ||
    rawEvents.length > MAX_FIXTURE_EVENTS ||
    rawEvents.length !== session.lastEventCursor
  ) {
    invalid();
  }
  let sessionStatus = null;
  let turnId;
  let turnStatus;
  let terminal = false;
  const calls = new Map();
  const steps = new Map();
  const eventIds = new Set();
  const records = [];

  for (const [index, rawEvent] of rawEvents.entries()) {
    const result = RuntimeEventSchema.safeParse(rawEvent);
    if (!result.success) invalid();
    const event = result.data;
    const { type, data } = event;
    if (
      terminal ||
      event.sessionId !== session.id ||
      event.cursor !== index + 1 ||
      eventIds.has(event.id) ||
      (index === 0 && type !== "session.created") ||
      (type !== "turn.created" && event.turnId && event.turnId !== turnId) ||
      (type !== "step.started" && event.stepId && !steps.has(event.stepId))
    ) {
      invalid();
    }
    eventIds.add(event.id);
    const facts = [];
    switch (type) {
      case "session.created":
        if (
          index !== 0 ||
          data.session.id !== session.id ||
          data.session.agentId !== session.agentId ||
          data.session.status !== "idle"
        ) {
          invalid();
        }
        sessionStatus = "idle";
        break;
      case "session.status_changed":
        if (data.from !== sessionStatus) invalid();
        if (
          !(
            (data.from === "idle" && data.to === "running") ||
            (data.from === "running" && data.to === "completed")
          )
        ) {
          unsupported();
        }
        sessionStatus = data.to;
        break;
      case "turn.created":
        if (
          turnId ||
          data.turn.id !== event.turnId ||
          data.turn.sessionId !== session.id ||
          data.turn.status !== "queued"
        ) {
          invalid();
        }
        turnId = data.turn.id;
        turnStatus = "queued";
        break;
      case "turn.status_changed":
        if (!turnId || event.turnId !== turnId || data.from !== turnStatus) {
          invalid();
        }
        if (
          !(
            (data.from === "queued" && data.to === "running") ||
            (data.from === "running" && data.to === "completed")
          )
        ) {
          unsupported();
        }
        turnStatus = data.to;
        break;
      case "step.started":
        if (
          turnStatus !== "running" ||
          data.step.id !== event.stepId ||
          data.step.turnId !== turnId ||
          data.step.sessionId !== session.id ||
          data.step.status !== "running" ||
          steps.has(event.stepId)
        ) {
          invalid();
        }
        if (data.step.kind === "compaction") unsupported();
        steps.set(event.stepId, {
          kind: data.step.kind,
          settled: false,
          modelRequested: false,
          modelCompleted: false,
          call: null,
        });
        break;
      case "step.completed": {
        const step = steps.get(event.stepId);
        if (
          !step ||
          step.settled ||
          (step.kind === "model" && !step.modelCompleted) ||
          (step.kind === "tool" && !step.call?.settled)
        ) {
          invalid();
        }
        step.settled = true;
        break;
      }
      case "model.requested": {
        const step = steps.get(event.stepId);
        if (
          !step ||
          step.kind !== "model" ||
          step.settled ||
          step.modelRequested ||
          data.attempt !== 1
        ) {
          invalid();
        }
        step.modelRequested = true;
        break;
      }
      case "model.completed": {
        const step = steps.get(event.stepId);
        if (
          !step ||
          step.kind !== "model" ||
          step.settled ||
          !step.modelRequested ||
          step.modelCompleted
        ) {
          invalid();
        }
        step.modelCompleted = true;
        facts.push(
          fact("usage.recorded", {
            kind: "model",
            usage: {
              inputTokens: data.usage.inputTokens,
              outputTokens: data.usage.outputTokens,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          }),
        );
        break;
      }
      case "tool.requested": {
        const step = steps.get(event.stepId);
        if (
          !step ||
          step.kind !== "tool" ||
          step.settled ||
          step.call ||
          calls.has(data.call.id)
        ) {
          invalid();
        }
        const call = {
          id: "call-fixture-" + (calls.size + 1),
          name: data.call.name,
          started: false,
          settled: false,
        };
        calls.set(data.call.id, call);
        step.call = call;
        facts.push(
          fact("call.requested", {
            callId: call.id,
            capability: { kind: "tool", name: call.name },
            input: data.call.input,
          }),
        );
        break;
      }
      case "tool.started": {
        const step = steps.get(event.stepId);
        const call = calls.get(data.toolCallId);
        if (
          !step ||
          !call ||
          step.call !== call ||
          step.settled ||
          call.started ||
          call.name !== data.toolName
        ) {
          invalid();
        }
        call.started = true;
        break;
      }
      case "tool.completed": {
        const step = steps.get(event.stepId);
        const call = calls.get(data.toolCallId);
        if (
          !step ||
          !call ||
          step.call !== call ||
          step.settled ||
          !call.started ||
          call.settled
        ) {
          invalid();
        }
        // The current Eve consumer does not preserve a completed null output.
        if (data.output === null) unsupported();
        call.settled = true;
        facts.push(
          fact("call.settled", {
            callId: call.id,
            outcome: "completed",
            output: data.output,
          }),
        );
        break;
      }
      case "session.completed":
        if (
          index !== rawEvents.length - 1 ||
          !turnId ||
          event.turnId !== turnId ||
          turnStatus !== "completed" ||
          sessionStatus !== "completed" ||
          [...steps.values()].some((step) => !step.settled) ||
          [...calls.values()].some((call) => !call.settled)
        ) {
          invalid();
        }
        facts.push(
          fact("content.completed", {
            kind: "text",
            phase: "reply",
            partId: "reply-fixture-1",
            value: textOutput(data.output),
          }),
          fact("session.ended", { outcome: "completed" }),
        );
        terminal = true;
        break;
      default:
        unsupported();
    }
    // One stored row per native event, including empty facts. The current
    // consumer counts rows, not facts; a native cursor equals the next index.
    records.push({ at: FIXTURE_TIME, facts });
  }
  if (!terminal) invalid();
  return records;
}

export function encodeEveFixture(records, startIndex = 0) {
  if (
    !Number.isSafeInteger(startIndex) ||
    startIndex < 0 ||
    startIndex > records.length
  ) {
    throw new ReplayFixtureError("REPLAY_INVALID_INDEX");
  }
  return records
    .slice(startIndex)
    .map((record) => JSON.stringify(record) + "\n")
    .join("");
}
