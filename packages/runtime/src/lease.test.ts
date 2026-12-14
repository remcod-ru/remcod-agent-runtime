import { createId } from "@remcod/protocol";
import { describe, expect, it } from "vitest";

import {
  AcquireLeaseSchema,
  ExecutionLeaseSchema,
  FencedEffectSchema,
  canonicalEffectInput,
} from "./lease.js";

describe("fenced execution contract", () => {
  const request = {
    sessionId: createId("SessionId", "s"),
    ownerId: "worker",
    ttlMs: 1000,
  };

  it("bounds lease TTL and rejects untrusted extra fields", () => {
    expect(AcquireLeaseSchema.safeParse(request).success).toBe(true);
    for (const ttlMs of [0, 999, 300001, Infinity, 1000.5]) {
      expect(AcquireLeaseSchema.safeParse({ ...request, ttlMs }).success).toBe(
        false,
      );
    }
    expect(
      AcquireLeaseSchema.safeParse({
        ...request,
        ownerId: " ",
      }).success,
    ).toBe(false);
    expect(
      AcquireLeaseSchema.safeParse({
        ...request,
        fencingToken: 1,
      }).success,
    ).toBe(false);
  });

  it("requires a positive safe fencing token", () => {
    const lease = {
      tenantId: "t",
      runtimeId: "r",
      sessionId: request.sessionId,
      ownerId: request.ownerId,
      fencingToken: 1,
      expiresAtMs: 2000,
    };
    expect(ExecutionLeaseSchema.safeParse(lease).success).toBe(true);
    for (const fencingToken of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        ExecutionLeaseSchema.safeParse({
          ...lease,
          fencingToken,
        }).success,
      ).toBe(false);
    }
  });

  it("canonicalizes nested JSON without conflating different values", () => {
    const first = { b: [null, { y: 1, x: 2 }], a: "\0\ud800" };
    const second = { a: "\0\ud800", b: [null, { x: 2, y: 1 }] };
    expect(canonicalEffectInput(first)).toBe(canonicalEffectInput(second));
    expect(canonicalEffectInput(first)).not.toBe(
      canonicalEffectInput({
        ...first,
        b: [{ x: 2, y: 1 }, null],
      }),
    );
    expect(canonicalEffectInput("\ud800")).not.toBe(
      canonicalEffectInput("\ufffd"),
    );
    expect(canonicalEffectInput(null)).not.toBe(canonicalEffectInput("null"));
  });

  it("bounds canonical payloads and rejects non-JSON input", () => {
    expect(() => canonicalEffectInput("x".repeat(1048576))).toThrow(TypeError);
    expect(() => canonicalEffectInput(Number.NaN)).toThrow();
    expect(
      FencedEffectSchema.safeParse({
        key: "effect",
        capability: "read",
        input: { a: undefined },
      }).success,
    ).toBe(false);
  });
});
