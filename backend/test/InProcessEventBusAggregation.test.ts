import { describe, expect, it, vi } from "vitest";
import type { IDomainEvent, IEventHandler } from "../domains/investigation/interfaces.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";

function testEvent(): IDomainEvent {
  return {
    eventId: "evt-1",
    eventType: "TestEvent",
    occurredAt: new Date(),
    investigationId: "inv-1" as IDomainEvent["investigationId"],
    version: 1,
  };
}

describe("InProcessEventBus failure aggregation", () => {
  it("runs every handler even when one fails, then rejects with every failure", async () => {
    const bus = new InProcessEventBus({ throwOnHandlerError: true });

    const seen: string[] = [];
    const first: IEventHandler = {
      async handle(): Promise<void> {
        seen.push("first");
        throw new Error("first failed");
      },
    };
    const second: IEventHandler = {
      async handle(): Promise<void> {
        seen.push("second");
        throw new Error("second failed");
      },
    };
    const success: IEventHandler = {
      async handle(): Promise<void> {
        seen.push("success");
      },
    };

    bus.subscribe("TestEvent", first);
    bus.subscribe("TestEvent", second);
    bus.subscribe("*", success);

    const error = await bus.publish(testEvent()).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(seen.sort()).toEqual(["first", "second", "success"]);
    expect(error).toBeInstanceOf(AggregateError);
    const failures = (error as AggregateError).errors;
    expect(failures).toHaveLength(2);
    expect(failures.map((failure) => (failure as Error).message).sort()).toEqual([
      "first failed",
      "second failed",
    ]);
  });

  it("does not reject by default, but still runs the remaining handlers", async () => {
    const bus = new InProcessEventBus();

    const success = vi.fn(async () => {});
    bus.subscribe("TestEvent", {
      async handle(): Promise<void> {
        throw new Error("ignored");
      },
    });
    bus.subscribe("TestEvent", { handle: success });

    await expect(bus.publish(testEvent())).resolves.toBeUndefined();
    expect(success).toHaveBeenCalledOnce();
  });
});
