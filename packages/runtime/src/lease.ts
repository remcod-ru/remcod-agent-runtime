import {
  JsonValueSchema,
  SessionIdSchema,
  type JsonValue,
  type NewEvent,
  type RuntimeEvent,
  type Session,
} from "@remcod/protocol";
import { z } from "zod";

import type {
  CheckpointRuntimeStore,
  CheckpointWrite,
  RuntimeCheckpoint,
} from "./checkpoint.js";
import type { SessionUpdate } from "./store.js";

const key = z.string().regex(/\S/).max(256);
const token = z.number().int().positive();

export const LeaseTtlSchema = z.number().int().min(1000).max(300000);

export const AcquireLeaseSchema = z
  .object({
    sessionId: SessionIdSchema,
    ownerId: key,
    ttlMs: LeaseTtlSchema,
  })
  .strict();

export const ExecutionLeaseSchema = z
  .object({
    tenantId: key,
    runtimeId: key,
    sessionId: SessionIdSchema,
    ownerId: key,
    fencingToken: token,
    expiresAtMs: z.number().int().positive(),
  })
  .strict();

export const FencedEffectSchema = z
  .object({
    key,
    capability: key,
    input: JsonValueSchema,
  })
  .strict();

export type AcquireLease = z.infer<typeof AcquireLeaseSchema>;
export type ExecutionLease = z.infer<typeof ExecutionLeaseSchema>;
export type FencedEffect = z.infer<typeof FencedEffectSchema>;

export type FencedEffectClaim =
  | { readonly status: "claimed" }
  | { readonly status: "in_flight" }
  | { readonly status: "completed"; readonly value: JsonValue }
  | { readonly status: "conflict" }
  | {
      readonly status: "needs_resolution";
      readonly claimFencingToken: number;
    };

export type LeaseErrorCode =
  | "LEASE_REQUIRED"
  | "LEASE_LOST"
  | "LEASE_SCOPE_MISMATCH"
  | "LEASE_SESSION_TERMINAL"
  | "LEASE_ADOPTION_REQUIRES_FRESH_SESSION"
  | "LEASE_SESSION_NOT_RUNNING"
  | "FENCED_EFFECT_NOT_CLAIMED";

export class LeaseError extends Error {
  readonly retryable = false;

  constructor(readonly code: LeaseErrorCode) {
    super(code);
    this.name = "LeaseError";
  }
}

/**
 * Exact canonical JSON, with object keys sorted and array order preserved.
 * Scope and capability are separately bound by the storage contract.
 * No lossy encoding or truncated hash is used for equality.
 */
export function canonicalEffectInput(input: JsonValue): string {
  function canonical(value: JsonValue): string {
    if (Array.isArray(value)) {
      return "[" + value.map(canonical).join(",") + "]";
    }
    if (value !== null && typeof value === "object") {
      const record = value as Readonly<Record<string, JsonValue>>;
      return (
        "{" +
        Object.keys(record)
          .sort()
          .map((name) => JSON.stringify(name) + ":" + canonical(record[name]))
          .join(",") +
        "}"
      );
    }
    return JSON.stringify(value);
  }
  const value = canonical(JsonValueSchema.parse(input));
  if (value.length > 1048576) {
    throw new TypeError("Fenced effect input exceeds canonical size limit");
  }
  return value;
}

/**
 * Explicit durable storage capability; not an agent runner or authorization
 * boundary. Lease handles come only from trusted composition. The database
 * clock, not the returned expiry hint or worker clock, decides validity.
 */
export interface FencedRuntimeStore extends CheckpointRuntimeStore {
  acquireLease(input: AcquireLease): Promise<ExecutionLease | null>;
  renewLease(lease: ExecutionLease, ttlMs: number): Promise<ExecutionLease>;
  releaseLease(lease: ExecutionLease): Promise<void>;
  expireLease(lease: ExecutionLease): Promise<boolean>;

  compareAndSetLeasedSession(
    lease: ExecutionLease,
    expectedVersion: number,
    update: SessionUpdate,
    events: readonly NewEvent[],
  ): Promise<Session>;

  compareAndSetLeasedSessionWithCheckpoint(
    lease: ExecutionLease,
    input: CheckpointWrite,
  ): Promise<RuntimeCheckpoint>;

  appendLeasedEvents(
    lease: ExecutionLease,
    expectedCursor: number,
    events: readonly NewEvent[],
  ): Promise<readonly RuntimeEvent[]>;

  claimFencedEffect(
    lease: ExecutionLease,
    effect: FencedEffect,
  ): Promise<FencedEffectClaim>;

  completeFencedEffect(
    lease: ExecutionLease,
    effect: FencedEffect,
    value: JsonValue,
  ): Promise<void>;
}
