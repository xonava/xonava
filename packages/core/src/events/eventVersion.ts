import { ConfigurationError } from "../domain/errors"

export interface EventUpcaster { readonly from: number; readonly to: number; readonly upcast: (payload: unknown) => unknown }

export function upcastEventPayload(payload: unknown, from: number, to: number, upcasters: readonly EventUpcaster[]): unknown {
  let value = payload
  let version = from
  while (version < to) {
    const step = upcasters.find(candidate => candidate.from === version && candidate.to === version + 1)
    if (!step) throw new ConfigurationError(`Event upcast refused: there is no upcaster for ${version}->${version + 1}, so the payload cannot move forward. Fix: register an upcaster for that step.`)
    value = step.upcast(value)
    version += 1
  }
  if (version !== to) throw new ConfigurationError(`Event upcast refused: payload version ${from} cannot move down to ${to}, because upcasters only go forward. Fix: request a version at or above the payload version.`)
  return value
}

