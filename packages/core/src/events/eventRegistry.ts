import { ConfigurationError } from "../domain/errors"
import type { EventDefinition } from "./eventDefinition"
import type { EventEnvelope } from "./eventEnvelope"
import { upcastEventPayload, type EventUpcaster } from "./eventVersion"

export class EventRegistry {
  private readonly definitions = new Map<string, EventDefinition>()
  private readonly upcasters = new Map<string, readonly EventUpcaster[]>()

  register(definition: EventDefinition, upcasters: readonly EventUpcaster[] = []): this {
    if (this.definitions.has(definition.type)) throw new ConfigurationError(`Event type ${definition.type} is registered twice. Fix: register each event type once.`)
    this.definitions.set(definition.type, definition)
    this.upcasters.set(definition.type, Object.freeze([...upcasters]))
    return this
  }

  has(type: string): boolean {
    return this.definitions.has(type)
  }

  validate(envelope: EventEnvelope): unknown {
    const definition = this.definitions.get(envelope.eventType)
    if (!definition) throw new ConfigurationError(`Event type ${envelope.eventType} is not registered, so it cannot be decoded. Fix: register its definition with the event registry.`)
    const version = definition.versions.find(candidate => candidate.version === envelope.payloadVersion)
    if (!version) throw new ConfigurationError(`Event ${envelope.eventType} version ${envelope.payloadVersion} is not supported by its definition. Fix: add that version to the definition, with an upcaster to the current one.`)
    return version.validate(envelope.payload)
  }

  upcast(envelope: EventEnvelope, targetVersion: number): unknown {
    const definition = this.definitions.get(envelope.eventType)
    if (!definition) throw new ConfigurationError(`Event type ${envelope.eventType} is not registered, so it cannot be decoded. Fix: register its definition with the event registry.`)
    const target = definition.versions.find(candidate => candidate.version === targetVersion)
    if (!target) throw new ConfigurationError(`Event ${envelope.eventType} target version ${targetVersion} is not supported by its definition. Fix: choose a version the definition declares.`)
    return target.validate(upcastEventPayload(envelope.payload, envelope.payloadVersion, targetVersion, this.upcasters.get(envelope.eventType) ?? []))
  }
}

