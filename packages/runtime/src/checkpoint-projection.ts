import type {
  JsonValue,
  RuntimeEvent,
  Step,
  StepId,
  Turn,
  TurnId,
} from "@remcod/protocol";

import type { RuntimeCheckpoint } from "./checkpoint.js";

/**
 * Internal incremental inspection projection. Historical records are trusted
 * only after schema and identity checks. This is not a continuation reducer.
 */
export function createInspectionProjection(checkpoint: RuntimeCheckpoint) {
  const base = checkpoint.session;
  let status = base.status;
  const turns = new Map<TurnId, Turn>(
    checkpoint.state.turns.map((turn) => [turn.id, structuredClone(turn)]),
  );
  const steps = new Map<StepId, Step>(
    checkpoint.state.steps.map((step) => [step.id, structuredClone(step)]),
  );
  const messageSteps = new Set<StepId>();
  const finalOutputs = new Map<TurnId, JsonValue>();
  const observed = {
    steps: 0,
    modelCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };

  function apply(event: RuntimeEvent): boolean {
    const turn = event.turnId ? turns.get(event.turnId) : undefined;
    const step = event.stepId ? steps.get(event.stepId) : undefined;
    if (
      event.sessionId !== base.id ||
      (event.turnId && !turn && event.type !== "turn.created") ||
      (event.stepId && !step && event.type !== "step.started") ||
      (step && step.turnId !== event.turnId)
    ) {
      return false;
    }

    switch (event.type) {
      case "session.created":
        return false;
      case "session.status_changed":
        if (event.data.from !== status) return false;
        status = event.data.to;
        return true;
      case "turn.created": {
        const created = event.data.turn;
        if (
          event.turnId !== created.id ||
          created.sessionId !== base.id ||
          turns.has(created.id)
        ) {
          return false;
        }
        turns.set(created.id, created);
        return true;
      }
      case "turn.status_changed": {
        if (!turn || turn.status !== event.data.from) return false;
        const output = finalOutputs.get(turn.id);
        turns.set(turn.id, {
          ...turn,
          status: event.data.to,
          updatedAt: event.occurredAt,
          ...(event.data.to === "completed" && output !== undefined
            ? { output }
            : {}),
        });
        return true;
      }
      case "step.started": {
        const created = event.data.step;
        if (
          !turn ||
          created.sessionId !== base.id ||
          created.turnId !== turn.id ||
          created.id !== event.stepId ||
          created.status !== "running" ||
          steps.has(created.id)
        ) {
          return false;
        }
        steps.set(created.id, created);
        observed.steps += 1;
        return true;
      }
      case "step.completed":
        if (!step || step.status !== "running") return false;
        steps.set(step.id, {
          ...step,
          status: "completed",
          completedAt: event.occurredAt,
        });
        if (
          step.kind === "model" &&
          messageSteps.has(step.id) &&
          event.data.output !== undefined
        ) {
          finalOutputs.set(step.turnId, event.data.output);
        }
        messageSteps.delete(step.id);
        return true;
      case "step.failed":
        if (!step || step.status !== "running") return false;
        steps.set(step.id, {
          ...step,
          status: "failed",
          completedAt: event.occurredAt,
          error: event.data.error,
        });
        messageSteps.delete(step.id);
        return true;
      case "step.cancelled":
        if (!step || step.status !== "running") return false;
        steps.set(step.id, {
          ...step,
          status: "cancelled",
          completedAt: event.occurredAt,
        });
        messageSteps.delete(step.id);
        return true;
      case "model.requested":
        if (!step || step.kind !== "model" || step.status !== "running") {
          return false;
        }
        observed.modelCalls += 1;
        return true;
      case "model.completed":
        if (!step || step.kind !== "model" || step.status !== "running") {
          return false;
        }
        if (event.data.responseKind === "message") messageSteps.add(step.id);
        observed.inputTokens += event.data.usage.inputTokens;
        observed.outputTokens += event.data.usage.outputTokens;
        observed.totalTokens += event.data.usage.totalTokens;
        return true;
      case "tool.requested":
        if (!step || step.kind !== "tool" || step.status !== "running") {
          return false;
        }
        observed.toolCalls += 1;
        return true;
      case "session.completed":
        if (status !== "completed") return false;
        if (turn) {
          if (turn.status !== "completed") return false;
          // The terminal event is the durable source of the final result,
          // including when the preceding model step lies before the checkpoint.
          if (event.data.output !== undefined) {
            turns.set(turn.id, { ...turn, output: event.data.output });
          }
        }
        return true;
      case "session.failed":
        return status === "failed";
      case "session.cancelled":
        return status === "cancelled";
      default:
        return true;
    }
  }

  return {
    apply,
    get status() {
      return status;
    },
    observed,
    state(): RuntimeCheckpoint["state"] {
      return {
        kind: "inspection",
        turns: [...turns.values()],
        steps: [...steps.values()],
      };
    },
  };
}
