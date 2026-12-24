import { ConflictError } from "../../domain/errors"
import { evaluatePredicate } from "../../domain/evaluatePredicate"
import type { PredicateNode } from "../../domain/predicate"
import { encodeExecutionScopeId, type ExecutionScope } from "../../domain/executionScope"
import type { ExecutionIdentity, Principal } from "../../domain/principal"
import { freezeRequestContext, type RequestContext } from "../../domain/requestContext"
import { createOperationServices } from "../../operation/operationServices"
import type { AtomicBatchCommand, AtomicBatchCommandResult } from "../../persistence/atomicBatchCommands"
import type { EntityDescriptor } from "../../persistence/provider"
import { createMachineIdentity, type MachineIdentityConfig } from "../service"
import type { MachineIdentityStore } from "../store"

type Row = Record<string, unknown>

/** A minimal all-or-nothing store; the shared contract in @xonava/testing runs the same module on real databases. */
export function memoryStore() {
  let tables = new Map<string, Map<string, Row>>()
  const audit: unknown[] = []
  let lookups = 0
  let fail: Error | undefined
  const table = (target: Map<string, Map<string, Row>>, name: string): Map<string, Row> => target.get(name) ?? target.set(name, new Map()).get(name)!
  const provider = {
    dialect: "memory",
    capabilities: { interactiveTransactions: false, atomicBatch: false, semanticAtomicBatch: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false },
    repository: () => { throw new Error("no repository") },
    async executeSemanticAtomicBatch(commands: readonly AtomicBatchCommand[]): Promise<AtomicBatchCommandResult[]> {
      if (fail) throw fail
      const draft = new Map([...tables].map(([name, rows]) => [name, new Map(rows)]))
      const records: unknown[] = []
      for (const command of commands) {
        if (command.kind === "audit") { records.push(command); continue }
        if (command.kind !== "insert" && command.kind !== "update" && command.kind !== "delete" && command.kind !== "check") throw new Error(command.kind)
        const rows = table(draft, command.entity.name)
        if (command.kind === "insert") {
          const id = String(command.values.id)
          if (rows.has(id)) throw new ConflictError("duplicate")
          rows.set(id, { ...command.values })
          continue
        }
        const row = rows.get(String(command.id))
        if (row === undefined || (command.condition !== undefined && !evaluatePredicate(row, command.condition))) throw new ConflictError("miss")
        if (command.kind === "update") rows.set(String(command.id), { ...row, ...command.values })
        if (command.kind === "delete") rows.delete(String(command.id))
      }
      tables = draft
      audit.push(...records)
      return commands.map((command) => ({ kind: command.kind, result: null })) as never
    },
  }
  const store: MachineIdentityStore = {
    provider: provider as never,
    find<T>(entity: EntityDescriptor<T>, filter: PredicateNode, limit: number): Promise<readonly T[]> {
      lookups++
      const rows = [...table(tables, entity.name).values()].filter((row) => evaluatePredicate(row, filter))
      rows.sort((left, right) => String(left.id) < String(right.id) ? -1 : 1)
      return Promise.resolve(rows.slice(0, limit) as readonly T[])
    },
  }
  return {
    store,
    audit,
    lookups: () => lookups,
    failWith: (error: Error | undefined) => { fail = error },
    rows: (name: string): Row[] => [...table(tables, name).values()],
    patch: (name: string, id: string, values: Row) => { table(tables, name).set(id, { ...table(tables, name).get(id)!, ...values }) },
  }
}

export const clockAt = (start = "2026-09-10T00:00:00.000Z") => {
  let time = Date.parse(start)
  return { now: () => new Date(time), advance: (ms: number) => { time += ms } }
}

export const human = (id: string): Principal => ({ id, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } })
export const tenant = (id: string): ExecutionScope => ({ kind: "tenant", tenantId: id })

export function requestFor(identity: ExecutionIdentity, scope: ExecutionScope, operationKey = "test.operation", clock = clockAt()): RequestContext {
  const scopeId = encodeExecutionScopeId(scope)
  const now = clock.now().toISOString()
  return freezeRequestContext({
    requestId: "request-1", correlationId: "correlation-1", identity, scope, scopeId,
    authority: {
      identity, correlationId: "correlation-1",
      grant: {
        grantId: "grant-1", source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, purpose: "test", reason: "test", issuedAt: now,
        policy: { policyKey: "p", policyVersion: 1, policyDigest: "sha256:abc", evaluatedAt: now, authorizationModel: "snapshot" },
        delegationChain: [], impersonation: { kind: "none" },
      },
    },
    route: { routeKey: "r", definitionVersion: 1, operationKey },
    signal: new AbortController().signal,
  }, clock.now())
}

export const catalog = {
  operations: ["invoice.void", "xonava.machine-identity.key.create", "xonava.machine-identity.key.rotate"],
  entities: { invoice: ["read", "create", "update", "delete", "approve"], order: ["read"] },
}

export function setup(overrides: Partial<MachineIdentityConfig> = {}) {
  const memory = memoryStore()
  const clock = clockAt()
  let ids = 0
  const requests: { action: string; scopes?: readonly string[] }[] = []
  const denied = new Set<string>()
  const identity = createMachineIdentity({
    store: memory.store,
    environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices({ clock, idGenerator: () => `id-${++ids}` }) },
    authorize: (request) => { requests.push(request); return !denied.has(request.action) },
    scopes: catalog,
    ...overrides,
  })
  const admin = (scope: ExecutionScope = tenant("t1")) => requestFor({ actor: human("admin"), subject: human("admin") }, scope, "test.operation", clock)
  async function issue(scopes: string[] = ["entity:invoice:read"], scope = tenant("t1"), name = `svc-${ids}`) {
    const account = await identity.createAccount(admin(scope), { name, owner: "team-a" })
    const issued = await identity.createKey(admin(scope), { accountId: account.id, scopes })
    return { account, issued, text: issued.secret!.reveal(), keyId: issued.key.keyId }
  }
  return { memory, clock, identity, admin, requests, denied, issue }
}
