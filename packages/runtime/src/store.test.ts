import { describe, expect, it } from "vitest";

import {
  assertAtomicAppend,
  registerRuntimeStoreConformance,
} from "../tests/store-conformance.js";
import { createInMemoryRuntimeStore, type RuntimeStore } from "./index.js";

registerRuntimeStoreConformance(
  "in-memory runtime store",
  createInMemoryRuntimeStore,
);

describe("store conformance negative control", () => {
  it("detects a store that persists the first event before rejecting a batch", async () => {
    const store = createInMemoryRuntimeStore();
    const broken: Pick<
      RuntimeStore,
      "createSession" | "getSession" | "readEvents" | "appendEvents"
    > = {
      createSession: store.createSession.bind(store),
      getSession: store.getSession.bind(store),
      readEvents: store.readEvents.bind(store),
      async appendEvents(id, cursor, events) {
        await store.appendEvents(id, cursor, events.slice(0, 1));
        throw new Error("Simulated failure after a partial commit");
      },
    };
    await expect(assertAtomicAppend(broken)).rejects.toThrow();
  });
});
