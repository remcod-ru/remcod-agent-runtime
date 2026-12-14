import {
  ProtocolVersionSchema,
  RuntimeEventSchema,
  SessionIdSchema,
  SessionSchema,
  StepSchema,
  TurnSchema,
  type NewEvent,
  type RuntimeEvent,
  type SessionId,
} from "@remcod/protocol";
import { z } from "zod";

import { createInspectionProjection } from "./checkpoint-projection.js";
import type { RuntimeStore, SessionUpdate } from "./store.js";

const count = z.number().int().nonnegative();
const revision = z.string().regex(/\S/).max(256);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);

export const CheckpointRevisionsSchema = z
  .object({
    agentRevision: revision,
    configRevision: revision,
    modelFingerprint: fingerprint,
    toolsFingerprint: fingerprint,
  })
  .strict();

export const CheckpointBudgetSchema = z
  .object({
    steps: count,
    modelCalls: count,
    toolCalls: count,
    inputTokens: count,
    outputTokens: count,
    totalTokens: count,
  })
  .strict();

const inspectionState = z
  .object({
    kind: z.literal("inspection"),
    turns: z.array(TurnSchema),
    steps: z.array(StepSchema),
  })
  .strict();

const checkpointEnvelope = z
  .object({
    formatVersion: z.literal(1),
    protocolVersion: ProtocolVersionSchema,
    revisions: CheckpointRevisionsSchema,
    state: inspectionState,
  })
  .strict();

export const CheckpointDraftSchema = checkpointEnvelope
  .extend({ budgetState: CheckpointBudgetSchema })
  .strict();

export const CheckpointRecordSchema = checkpointEnvelope
  .extend({ session: SessionSchema })
  .strict();

export const RuntimeCheckpointSchema = CheckpointRecordSchema.extend({
  budgetState: CheckpointBudgetSchema,
}).superRefine((checkpoint, context) => {
  const { session, state } = checkpoint;
  if (session.lastEventCursor === 0) {
    context.addIssue({
      code: "custom",
      path: ["session", "lastEventCursor"],
      message: "Checkpoint requires a committed event boundary",
    });
  }
  const turns = new Set<string>();
  for (const turn of state.turns) {
    if (turn.sessionId !== session.id || turns.has(turn.id)) {
      context.addIssue({
        code: "custom",
        path: ["state", "turns"],
        message: "Checkpoint contains an invalid or duplicate turn",
      });
    }
    turns.add(turn.id);
  }
  const steps = new Set<string>();
  for (const step of state.steps) {
    if (
      step.sessionId !== session.id ||
      !turns.has(step.turnId) ||
      steps.has(step.id)
    ) {
      context.addIssue({
        code: "custom",
        path: ["state", "steps"],
        message: "Checkpoint contains an invalid or duplicate step",
      });
    }
    steps.add(step.id);
  }
});

export type CheckpointRevisions = z.infer<typeof CheckpointRevisionsSchema>;
export type CheckpointDraft = z.infer<typeof CheckpointDraftSchema>;
export type RuntimeCheckpoint = z.infer<typeof RuntimeCheckpointSchema>;

export interface CheckpointWrite {
  readonly sessionId: SessionId;
  readonly expectedVersion: number;
  readonly expectedCursor: number;
  readonly update: SessionUpdate;
  readonly events: readonly NewEvent[];
  readonly checkpoint: CheckpointDraft;
}

export interface CheckpointQuery {
  readonly sessionId: SessionId;
  readonly revisions: CheckpointRevisions;
}

/** Explicit storage capability. It does not authorize or execute resume. */
export interface CheckpointRuntimeStore extends RuntimeStore {
  compareAndSetSessionWithCheckpoint(
    input: CheckpointWrite,
  ): Promise<RuntimeCheckpoint>;
  readLatestCheckpoint(
    input: CheckpointQuery,
  ): Promise<RuntimeCheckpoint | null>;
}

export class CheckpointRecoveryError extends Error {
  readonly retryable = false;

  constructor(
    readonly code:
      | "CHECKPOINT_INCOMPATIBLE"
      | "CHECKPOINT_INVALID_BOUNDARY"
      | "CHECKPOINT_INVALID_HISTORY",
  ) {
    super(code);
    this.name = "CheckpointRecoveryError";
  }
}

export function assertCheckpointCompatibility(
  checkpoint: RuntimeCheckpoint,
  query: CheckpointQuery,
): void {
  const expected = CheckpointRevisionsSchema.parse(query.revisions);
  const actual = checkpoint.revisions;
  if (
    checkpoint.session.id !== SessionIdSchema.parse(query.sessionId) ||
    actual.agentRevision !== expected.agentRevision ||
    actual.configRevision !== expected.configRevision ||
    actual.modelFingerprint !== expected.modelFingerprint ||
    actual.toolsFingerprint !== expected.toolsFingerprint
  ) {
    throw new CheckpointRecoveryError("CHECKPOINT_INCOMPATIBLE");
  }
}

function validatePageSize(pageSize: number): void {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
    throw new TypeError("Checkpoint pageSize must be between 1 and 1000");
  }
}

type InspectionReader = Pick<RuntimeStore, "getSession" | "readEvents">;

async function captureBoundary(
  store: InspectionReader,
  checkpoint: RuntimeCheckpoint,
): Promise<RuntimeCheckpoint["session"]> {
  const snapshot = SessionSchema.safeParse(
    await store.getSession(checkpoint.session.id),
  );
  const base = checkpoint.session;
  if (!snapshot.success) {
    throw new CheckpointRecoveryError("CHECKPOINT_INVALID_BOUNDARY");
  }
  const current = snapshot.data;
  if (
    current.id !== base.id ||
    current.agentId !== base.agentId ||
    current.createdAt !== base.createdAt ||
    current.protocolVersion !== base.protocolVersion ||
    current.version < base.version ||
    current.lastEventCursor < base.lastEventCursor
  ) {
    throw new CheckpointRecoveryError("CHECKPOINT_INVALID_BOUNDARY");
  }
  return current;
}

async function* readCapturedTail(
  store: InspectionReader,
  checkpoint: RuntimeCheckpoint,
  end: number,
  pageSize: number,
): AsyncGenerator<RuntimeEvent> {
  const base = checkpoint.session;
  let after = base.lastEventCursor;
  while (after < end) {
    const limit = Math.min(pageSize, end - after);
    const page = await store.readEvents({
      sessionId: base.id,
      afterCursor: after,
      limit,
    });
    if (page.events.length === 0 || page.events.length > limit) {
      throw new CheckpointRecoveryError("CHECKPOINT_INVALID_HISTORY");
    }
    const events = page.events.map((event, index) => {
      const parsed = RuntimeEventSchema.safeParse(event);
      if (
        !parsed.success ||
        parsed.data.sessionId !== base.id ||
        parsed.data.cursor !== after + index + 1 ||
        parsed.data.type === "session.created"
      ) {
        throw new CheckpointRecoveryError("CHECKPOINT_INVALID_HISTORY");
      }
      return parsed.data as RuntimeEvent;
    });
    const next = after + events.length;
    if (
      (page.nextCursor !== null && page.nextCursor !== next) ||
      (next < end && page.nextCursor === null)
    ) {
      throw new CheckpointRecoveryError("CHECKPOINT_INVALID_HISTORY");
    }
    for (const event of events) yield event;
    after = next;
  }
}

/**
 * Read a bounded, fixed committed prefix after the checkpoint.
 * No provider, tool, lease acquisition or mutation is performed.
 */
export async function* readCheckpointTail(
  store: InspectionReader,
  input: RuntimeCheckpoint,
  query: CheckpointQuery,
  pageSize = 100,
): AsyncGenerator<RuntimeEvent> {
  const checkpoint = RuntimeCheckpointSchema.parse(input);
  assertCheckpointCompatibility(checkpoint, query);
  validatePageSize(pageSize);
  const current = await captureBoundary(store, checkpoint);
  yield* readCapturedTail(store, checkpoint, current.lastEventCursor, pageSize);
}

export interface RestoredCheckpointInspection {
  readonly checkpoint: RuntimeCheckpoint;
  /** Authoritative session at the captured boundary, not inferred CAS count. */
  readonly session: RuntimeCheckpoint["session"];
  readonly state: RuntimeCheckpoint["state"];
  /** Counts observed in tail events only; not a billing or resume budget. */
  readonly observedTail: RuntimeCheckpoint["budgetState"];
}

/**
 * Inspect the latest checkpoint and a fixed committed prefix of its tail.
 * Never writes a checkpoint or authorizes execution.
 */
export async function restoreCheckpointInspection(
  store: Pick<
    CheckpointRuntimeStore,
    "readLatestCheckpoint" | "getSession" | "readEvents"
  >,
  input: CheckpointQuery,
  pageSize = 100,
): Promise<RestoredCheckpointInspection | null> {
  validatePageSize(pageSize);
  const query = {
    sessionId: SessionIdSchema.parse(input.sessionId),
    revisions: CheckpointRevisionsSchema.parse(input.revisions),
  };
  const saved = await store.readLatestCheckpoint(query);
  if (!saved) return null;
  const parsed = RuntimeCheckpointSchema.safeParse(saved);
  if (!parsed.success) {
    throw new CheckpointRecoveryError("CHECKPOINT_INVALID_BOUNDARY");
  }
  const checkpoint = parsed.data;
  assertCheckpointCompatibility(checkpoint, query);
  const session = await captureBoundary(store, checkpoint);
  const projection = createInspectionProjection(checkpoint);
  const tail = readCapturedTail(
    store,
    checkpoint,
    session.lastEventCursor,
    pageSize,
  );
  for await (const event of tail) {
    if (!projection.apply(event)) {
      throw new CheckpointRecoveryError("CHECKPOINT_INVALID_HISTORY");
    }
  }
  if (projection.status !== session.status) {
    throw new CheckpointRecoveryError("CHECKPOINT_INVALID_HISTORY");
  }
  const observed = CheckpointBudgetSchema.safeParse(projection.observed);
  if (!observed.success) {
    throw new CheckpointRecoveryError("CHECKPOINT_INVALID_HISTORY");
  }
  return {
    checkpoint,
    session,
    state: projection.state(),
    observedTail: observed.data,
  };
}
