import type { IDomainEvent, IEventBus } from "../domains/investigation/interfaces.js";
import { EventBus, type BusEvent, type BusHandler } from "./EventBus.js";

export interface InProcessEventBusConfig {
  throwOnHandlerError?: boolean;
}

export class InProcessEventBus
  extends EventBus<IDomainEvent>
  implements IEventBus
{
  constructor(config: InProcessEventBusConfig = {}) {
    // Handlers always run; when configured, publish rejects only after all of
    // them ran, carrying every failure so the caller can leave durable work.
    super(undefined, config.throwOnHandlerError ?? false);
  }

  subscribe(eventType: string, handler: BusHandler<IDomainEvent>): void {
    super.subscribe(eventType, handler);
  }
}