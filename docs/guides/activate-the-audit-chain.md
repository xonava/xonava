# Activate the audit chain

The [audit chain specification](../spec/audit-chain.md) is normative; this is the order of the steps (PostgreSQL shown;
use `createDrizzleMySqlAuditChain` or `createDrizzleD1AuditChain` elsewhere).

Records that carry a [reason](../spec/audit-chain.md#reason) (0.11) are sealed with it; apply the reason migration too.

1. **Migrate**: apply the `audit` domain (`xonava migrate apply` does it by default). See [persistence setup](persistence-setup.md#choose-the-domains-you-need).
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

## Link with the write

For the operations whose records must not be deletable even for a few seconds, declare
`audit: { ..., auditGuarantee: "atomic", link: "transaction" }`, after steps 1 to 4. Apply the 0.12 migration
([upgrading](upgrading.md)), give the writers the inline tables, and give the chainer the same `heads`:

```ts
const auditInline = { keyring, markers: xonavaAuditChainMarkers, heads: xonavaAuditChainHeads } // D1: keyring and markers
createDrizzlePersistenceProvider({ db, registry, auditTable: xonavaAuditRecords, auditSealer, auditInline })
const auditSinkFactory = createDrizzleAuditSinkFactory(xonavaAuditRecords, auditSealer, auditInline)
const auditChain = createDrizzlePgAuditChain({ db, table: xonavaAuditRecords, markers: xonavaAuditChainMarkers, heads: xonavaAuditChainHeads, keyring })
```

Keep running `audit link`: it still links every deferred record.

**Do not turn it on for everything.** All linked writes of one tenant queue on one row from the link until the commit.
Measure your own workload; on one tenant the framework's measurement was:

Transactions per second, each transaction writing one audit record and nothing else (the worst case: real business work
is done before the lock is taken and dilutes it). Median of three runs of 1600 writes, on a shared 4-core machine with the
database on it, so read the ratios and not the absolute numbers. D1 was not measured.

| Database   | Writers | Deferred | Linked with the write |
|------------|---------|----------|-----------------------|
| PostgreSQL | 1       | 736      | 237                   |
| PostgreSQL | 4       | 1268     | 253                   |
| PostgreSQL | 16      | 1415     | 230                   |
| MySQL      | 1       | 520      | 172                   |
| MySQL      | 4       | 805      | 157                   |
| MySQL      | 16      | 1892     | 156                   |

Linked writes of one tenant do not scale with writers. Tenants have separate chains and do not wait for each other.

## Seal the outbox

The same keyring seals outbox rows, so an edited or forged event is not published ([what is covered](../spec/audit-chain.md#outbox-rows)).
Apply the 0.12 migration, then in this order:

```ts
const outboxSinkFactory = createDrizzleOutboxSinkFactory(outboxEvents, mapOutboxRecord, createOutboxSealer(keyring))
const sealing = createDrizzlePgOutboxSealing({ db, table: outboxEvents, markers: xonavaAuditChainMarkers, keyring })
// relay: build the envelope from createEnvelopeFromOutboxRecord({ ...record, ...outboxRowSeal(row) })
await deliverOutboxMessage({ store, publisher, key, owner, leaseMs, seals: sealing.verifier })
// once every writer and relay runs the above:
await sealing.activate({ delivery: store })
```

Refused messages are dead-lettered with `OUTBOX_SEAL_*` codes; alert on them. After activation set `required: true`.

To rotate, add a key id, move `activeKeyId` and keep the old key configured.
