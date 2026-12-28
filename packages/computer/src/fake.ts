import {
  browserCapabilities,
  computerCapabilities,
  type BrowserDriver,
  type ComputerDriver,
  type DriverCapability,
  type DriverContext,
  type DriverDeclaration,
  type DriverOperation,
  type DriverResult,
} from "./contracts.js";

export interface FakeCall {
  readonly operation: DriverOperation;
  readonly context: DriverContext;
}
interface FakeControl {
  /** Test-only injection; the real driver contract returns DriverResult. */
  next?: unknown;
}
function fakeExecutor(calls: FakeCall[], control: FakeControl) {
  let count = 0;
  let origin = "https://example.test";
  return async (
    operation: DriverOperation,
    context: DriverContext,
  ): Promise<DriverResult> => {
    calls.push({ operation: structuredClone(operation), context });
    context.signal.throwIfAborted();
    if (control.next !== undefined) {
      const value = control.next;
      control.next = undefined;
      if (value instanceof Error) throw value;
      return (await value) as DriverResult;
    }
    const observationId = `observation-${++count}`;
    switch (operation.type) {
      case "navigate":
        origin = new URL(operation.url).origin;
        return { type: "ack", origin };
      case "checkpoint":
        return { type: "checkpoint", checkpointRef: "checkpoint-" + count };
      case "observe":
        if (operation.view === "screenshot")
          return {
            type: "screenshot",
            observationId,
            ...(context.handle.kind === "browser" ? { origin } : {}),
            width: 640,
            height: 480,
            artifact: {
              id: "synthetic-screen",
              mediaType: "image/png",
              bytes: 42,
            },
          };
        return {
          type: operation.view,
          origin,
          observationId,
          nodes: [{ id: "node-1", role: "button", name: "Synthetic only" }],
        };
      case "download":
        return {
          type: "artifact",
          artifact: {
            id: "synthetic-download",
            mediaType: "application/octet-stream",
            bytes: Math.min(42, operation.maxBytes),
          },
        };
      case "transfer":
        if (operation.direction === "export")
          return {
            type: "artifact",
            artifact: {
              id: "synthetic-export",
              mediaType: "application/octet-stream",
              bytes: Math.min(42, operation.maxBytes),
            },
          };
        return { type: "ack" };
      case "click":
      case "type":
      case "press":
        return {
          type: "ack",
          ...(context.handle.kind === "browser" ? { origin } : {}),
        };
      default:
        return { type: "ack" };
    }
  };
}
function declaration(
  capabilities: readonly DriverCapability[],
): DriverDeclaration {
  return { protocolVersions: ["1"], capabilities: [...capabilities] };
}

export function createFakeBrowserDriver(
  capabilities: readonly DriverCapability[] = browserCapabilities,
) {
  const calls: FakeCall[] = [];
  const driver: BrowserDriver & FakeControl = {
    kind: "browser",
    declaration: declaration(capabilities),
    execute: (operation, context) => fakeExecutorInstance(operation, context),
  };
  const fakeExecutorInstance = fakeExecutor(calls, driver);
  return { driver, calls };
}

export function createFakeComputerDriver(
  capabilities: readonly DriverCapability[] = computerCapabilities,
) {
  const calls: FakeCall[] = [];
  const driver: ComputerDriver & FakeControl = {
    kind: "computer",
    declaration: declaration(capabilities),
    execute: (operation, context) => fakeExecutorInstance(operation, context),
  };
  const fakeExecutorInstance = fakeExecutor(calls, driver);
  return { driver, calls };
}
