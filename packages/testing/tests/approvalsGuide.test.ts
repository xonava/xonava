import { readFileSync } from "node:fs"
import { encodeExecutionScopeId, freezeRequestContext, type ExecutionIdentity, type Principal, type RequestContext } from "@xonava/core/domain"
import { createOperationContext } from "@xonava/core/operation"
import { createRetentionRunner } from "@xonava/core/execution"
import { describe, expect, it } from "vitest"
import { createInMemoryApprovalProvider } from "../src/in-memory-approvals"
import { ACCOUNT, createService, raiseLimit, retention } from "./approvalsGuideExample"

const NOW = "2026-01-01T00:00:00.000Z"
const identityOf = (id: string): ExecutionIdentity => {
  const principal: Principal = { id, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: NOW } }
  return { actor: principal, subject: principal }
}
function request(identity: ExecutionIdentity, tenantId: string): RequestContext {
  const scope = { kind: "tenant", tenantId } as const
  const scopeId = encodeExecutionScopeId(scope)
  return freezeRequestContext({
    requestId: "r-1", correlationId: "c-1", identity, scope, scopeId,
    authority: { identity, correlationId: "c-1", grant: { grantId: "g-1", source: { kind: "route", routeKey: "guide" }, target: { scope, scopeId }, purpose: "guide", reason: "guide", issuedAt: NOW, policy: { policyKey: "guide", policyVersion: 1, policyDigest: "guide", evaluatedAt: NOW, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
    route: { routeKey: "guide", operationKey: "guide", definitionVersion: 1 }, signal: new AbortController().signal,
  }, new Date(NOW))
}

describe("approvals guide (docs/guides/approvals.md)", () => {
  it.each([["a transaction", true], ["an atomic batch", false]])("runs as written, in %s", async (_name, transactions) => {
    const memory = createInMemoryApprovalProvider({ transactions })
    await memory.persistence.repository(ACCOUNT).insert({ id: "acct-1", tenantId: "t1", creditLimit: 1_000, version: 1 })
    const env = (userId: string) => createOperationContext({ persistence: memory.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, request: request(identityOf(userId), "t1"), auditSinkFactory: memory.auditSinkFactory })
    const approvals = createService(({ identity, tenantId }) => ({ request: request(identity, tenantId), enforceAbac: null }), (userId) => userId !== "mallory")
    const { proposal, applied } = await raiseLimit(approvals, env)
    expect(proposal.requiredApprovals).toBe(2)
    expect(applied).toMatchObject({ approval: { status: "applied" }, result: { creditLimit: 250_000 } })
    expect(memory.rows("accounts")[0]).toMatchObject({ creditLimit: 250_000, version: 2 })
    expect(memory.audit().map((record) => record.action)).toEqual(["approval.proposed", "approval.approved", "approval.approved", "account.limit", "approval.applied"])
    expect(await createRetentionRunner({ prunes: [retention(memory.persistence)] }).run()).toBeDefined()
    expect(memory.rows("approvals")).toHaveLength(1)
  })

  it("keeps every ts block in the guide identical to the compiled example", () => {
    const guide = readFileSync(new URL("../../../docs/guides/approvals.md", import.meta.url), "utf8")
    const example = readFileSync(new URL("./approvalsGuideExample.ts", import.meta.url), "utf8").replace(/^ {2}/gm, "")
    const source = readFileSync(new URL("./approvalsGuideExample.ts", import.meta.url), "utf8")
    const blocks = [...guide.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!.trimEnd())
    expect(blocks.length).toBeGreaterThan(0)
    for (const block of blocks) expect(source.includes(block) || example.includes(block), `guide block not found in approvalsGuideExample.ts:\n${block}`).toBe(true)
  })
})
