import { readFileSync } from "node:fs"

export type PortClass = "extra" | "safety" | "data"
interface PortEntry {
  readonly inherits?: readonly string[]
  readonly classes?: readonly { readonly class: PortClass; readonly methods: readonly string[]; readonly when?: Readonly<Record<string, PortClass>> }[]
}

const table = JSON.parse(readFileSync(new URL("../../../../docs/governance/port-classes.json", import.meta.url), "utf8")) as { ports: Record<string, PortEntry> }

/** The class of a port method, from docs/governance/port-classes.json. `setting` is a declared setting that changes it (`best-effort`). */
export function classOf(ports: readonly string[], method: string, setting?: string): PortClass {
  const visited = new Set<string>()
  const queue = [...ports]
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    if (visited.has(name)) continue
    visited.add(name)
    const entry = table.ports[name]
    if (entry === undefined) throw new Error(`the port ${name} is not in docs/governance/port-classes.json`)
    const group = entry.classes?.find((candidate) => candidate.methods.includes(method))
    if (group !== undefined) return (setting === undefined ? undefined : group.when?.[setting]) ?? group.class
    queue.push(...(entry.inherits ?? []))
  }
  throw new Error(`the port method ${ports.join(" & ")}.${method} is not in docs/governance/port-classes.json`)
}
