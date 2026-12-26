import { createEventEnvelope, deliverOutboxMessage } from "@xonava/core/events"
export const capability = [createEventEnvelope, deliverOutboxMessage]
