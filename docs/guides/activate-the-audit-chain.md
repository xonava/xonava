# Activate the audit chain

The [audit chain specification](../spec/audit-chain.md) is normative; this is the order of the steps (PostgreSQL shown;
use `createDrizzleMySqlAuditChain` or `createDrizzleD1AuditChain` elsewhere).

Records that carry a [reason](../spec/audit-chain.md#reason) (0.11) are sealed with it; apply the reason migration too.

1. **Migrate**: `0015` (PostgreSQL), `0017` (MySQL) or `0016` (D1). See [upgrading](upgrading.md#apply-the-migrations-first).
2. **Create a key** of at least 32 random bytes and keep it outside the database.

```ts
const secrets = createEnvSecretProvider({ source: env, keys: { "audit-key": { variable: "AUDIT_KEY_1", encoding: "base64" } } })
const keyring = createAuditKeyring(secrets, { activeKeyId: "k1", keys: { k1: secretReference("env", "audit-key") } })
const auditSealer = createAuditSealer(keyring) // pass as `auditSealer` to every writer's persistence provider
const auditChain = createDrizzlePgAuditChain({ db, table: xonavaAuditRecords, markers: xonavaAuditChainMarkers, keyring })
```

3. **Deploy the sealer to every writer** and wait until old instances are gone. A later write without a seal is a finding.
4. **Activate once, link and anchor.** With the CLI, export `auditChain` from the config module and run
   `xonava audit activate`, `audit link`, `audit checkpoint --anchors <file>` and `audit verify --anchors <file>`.

```ts
await auditChain.activate() // once, when every writer has the sealer
await auditChain.link() // then on a schedule
await auditChain.publishCheckpoints({ publish: (checkpoint) => appendFile("anchors.jsonl", `${encodeAuditCheckpoint(checkpoint)}\n`) })
const result = await auditChain.verify() // pass the anchors to also detect a cut tail
```

5. **Keep it running.** Link at an interval no longer than the window in which you accept that an unlinked record could
   be deleted. Publish checkpoints to storage the database writer cannot edit (a Worker has no file system: publish to
   your own `AuditAnchorSink`).
6. **Retention**: give the audit retention the same `keyring` and `markers`, so a prune removes only an expired prefix and
   leaves a signed marker. See [retention and prune](../spec/audit-chain.md#retention-and-prune).

To rotate, add a key id, move `activeKeyId` and keep the old key configured.
