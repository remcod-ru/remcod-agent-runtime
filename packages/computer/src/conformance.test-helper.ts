import { describe, expect, it } from "vitest";
import {
  createComputeSession,
  type CapabilityGateway,
  type ComputeDriver,
  type DriverIntent,
  type DriverOutcome,
  type TrustedScope,
} from "./index.js";

/** Reusable synthetic contract suite. Reference/real drivers must run this against
 * an isolated local fixture, preconfigured with corresponding scoped target IDs;
 * no remote network, live account, or system input is needed by the fake. */
export function driverConformance(
  name: string,
  factory: () => { driver: ComputeDriver },
  scope: TrustedScope,
  makeGateway: (allowed?: boolean) => {
    port: CapabilityGateway;
    intents: DriverIntent[];
    outcomes: DriverOutcome[];
  },
) {
  describe(name + " conformance", () => {
    let next = 0;
    function setup() {
      const { driver } = factory();
      const gate = makeGateway();
      const session = createComputeSession({
        driver,
        scope,
        gateway: gate.port,
      });
      const execute = (operation: unknown) =>
        session.execute(
          { version: "1", operation },
          { correlationId: "conformance-" + ++next },
        );
      return { driver, gate, session, execute };
    }
    it("runs legal lifecycle with correlated evidence, rejects illegal transitions", async () => {
      const { session, execute, gate } = setup();
      expect(session.state).toBe("new");
      await expect(execute({ type: "start" })).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
      await execute({ type: "provision" });
      expect(session.state).toBe("provisioned");
      await execute({ type: "start" });
      expect(session.state).toBe("running");
      const checkpoint = await execute({ type: "checkpoint" });
      if (checkpoint.result.type !== "checkpoint")
        throw new Error("Missing checkpoint");
      await execute({ type: "suspend" });
      expect(session.state).toBe("suspended");
      await expect(
        execute({ type: "resume", checkpointRef: "not-owned" }),
      ).rejects.toMatchObject({ code: "SCOPE_DENIED" });
      await execute({
        type: "resume",
        checkpointRef: checkpoint.result.checkpointRef,
      });
      expect(session.state).toBe("running");
      await execute({ type: "terminate" });
      expect(session.state).toBe("terminated");
      await expect(execute({ type: "start" })).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
      expect(gate.intents).toHaveLength(6);
      expect(gate.outcomes).toEqual(
        gate.intents.map((intent) =>
          expect.objectContaining({
            handle: intent.handle,
            capability: intent.capability,
            correlationId: intent.correlationId,
            evidenceRef: expect.any(String),
            status: "completed",
          }),
        ),
      );
    });

    it("bounds and labels observations; action consumes fresh target evidence", async () => {
      const { driver, execute } = setup();
      await execute({ type: "provision" });
      await execute({ type: "start" });
      if (driver.kind === "browser") {
        await execute({ type: "navigate", url: scope.allowedOrigins[0] + "/" });
        const observed = await execute({
          type: "observe",
          view: "accessibility",
        });
        expect(observed.result).toMatchObject({ trust: "EXTERNAL_WEB" });
        if (observed.result.type !== "accessibility")
          throw new Error("Missing observation");
        const click = {
          type: "click",
          observationId: observed.result.observationId,
          target: observed.result.nodes[0].id,
        };
        await expect(
          execute({ ...click, target: "unseen-node" }),
        ).rejects.toMatchObject({ code: "SCOPE_DENIED" });
        await execute(click);
        await expect(execute(click)).rejects.toMatchObject({
          code: "SCOPE_DENIED",
        });
        const dom = await execute({ type: "observe", view: "dom" });
        if (dom.result.type !== "dom") throw new Error("Missing DOM");
        await expect(
          execute({
            type: "download",
            observationId: dom.result.observationId,
            target: dom.result.nodes[0].id,
            maxBytes: 512,
          }),
        ).resolves.toMatchObject({ result: { type: "artifact" } });
      } else {
        const observed = await execute({ type: "observe", view: "screenshot" });
        expect(observed.result).toMatchObject({ trust: "COMPUTER_SCREEN" });
        if (observed.result.type !== "screenshot")
          throw new Error("Missing screen");
        const pointer = {
          type: "pointer",
          observationId: observed.result.observationId,
          x: 0,
          y: 0,
          button: "left",
        };
        await expect(
          execute({ ...pointer, x: observed.result.width }),
        ).rejects.toMatchObject({ code: "SCOPE_DENIED" });
        await execute(pointer);
        await expect(execute(pointer)).rejects.toMatchObject({
          code: "SCOPE_DENIED",
        });
        await expect(
          execute({
            type: "transfer",
            direction: "import",
            artifactId: "unapproved",
            maxBytes: 128,
          }),
        ).rejects.toMatchObject({ code: "SCOPE_DENIED" });
        await execute({
          type: "transfer",
          direction: "import",
          artifactId: scope.importArtifacts[0],
          maxBytes: 128,
        });
        await expect(
          execute({
            type: "transfer",
            direction: "export",
            artifactId: scope.exportArtifacts[0],
            maxBytes: 128,
          }),
        ).resolves.toMatchObject({ result: { type: "artifact" } });
      }
      const screen = await execute({ type: "observe", view: "screenshot" });
      expect(screen.result).toMatchObject({
        type: "screenshot",
        artifact: { mediaType: "image/png" },
      });
      await execute({ type: "terminate" });
    });
  });
}
