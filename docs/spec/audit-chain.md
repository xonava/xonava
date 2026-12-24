# Tamper-evident audit

Closes the audit part of TM18b and residual risk R2 in [security.md](security.md): someone with database credentials alters or deletes audit records. It is **opt-in**. An application that passes no sealer writes the same rows as before.

## What it is

1. **Seal (at write, in the business transaction).** The audit sink computes a keyed HMAC-SHA-256 *seal* over the record and writes it in the same insert. It reads nothing and takes no lock, so a rollback removes the record and its seal together and leaves no gap.
2. **Link (later, by the chainer).** `audit link` (or `chainAuditRecords`) takes committed sealed records, orders them by `(created_at, id)` per scope, and writes `chain_seq`, `chain_prev`, `chain_mac` and `chain_kid`. A scope is `g` (no tenant) or `t:<tenantId>`. There is no global chain, so writers never contend; each scope has one chainer step at a time, enforced by the unique index `(chain_scope, chain_seq)` (a losing chainer retries).
3. **Verify.** `audit verify` recomputes every seal and link with the key and reports findings with the record id, scope and sequence number.
4. **Anchor.** `audit checkpoint --anchors <file>` publishes a signed `{scope, seq, mac, at, kid}` per scope through an `AuditAnchorSink` to storage the database writer cannot edit. `audit verify --anchors <file>` compares the chain with it.
5. **Export.** `audit export` writes JSON lines, each carrying a `lineMac` chained to the previous line, and a trailer with counts. `verifyAuditExport` re-runs the verifier over the file.

Formula: every MAC is `HMAC-SHA-256(key, canonicalJson(["xonava.audit.<label>.v1", ...parts]))`. A link is `["link", kid, scope, seq, id, seal, prev]`; the first `prev` is `"genesis"`.

## Linking in the transaction (0.12)

Opt-in per audit declaration: `audit.link: "transaction"` (operations, entities and CRUD handlers). The default,
`"deferred"`, is the behaviour above. A linked record is in its chain when the business write commits, so it has no
unprotected window.

**Requirements.** `auditGuarantee: "atomic"` without a fallback (refused when the definition is built), and a writer that
can link: the audit sink needs a sealer and the inline tables (`createDrizzle{Pg,MySql}AuditSinkFactory(table, sealer,
{ keyring, markers, heads })`), a semantic or atomic batch needs the provider's `auditSealer` and `auditInline`. A writer
that cannot link refuses the run before the business write (the composition is only known at run time). A record asking to
be linked outside a transaction is refused. A custom `AuditSink` links only if it declares `linksInTransaction`.

**PostgreSQL and MySQL.** The sink inserts the sealed record as always. As the last write before `COMMIT` the provider,
per audit table and then per scope in sorted order, takes the scope's row in `auditChainHeads` (created on first use),
verifies the chain head, links the transaction's records with the chainer's own link formula, oldest first, and moves the
head. Records a savepoint rolled back are no longer there and are not linked. Nested operations are linked once, at the
root's commit.

**Lock order and deadlocks.** A transaction holds its business locks first and chain heads last, in (table, scope) order.
While holding a head it takes only later heads and rows it inserted itself, which no one else can see. So no cycle forms
between two writers on one chain, between writers that touch several chains, or with the chainer, which takes one head per
transaction and nothing a writer holds. The head is not locked while the operation runs. A deadlock or serialization
failure during the link rolls the transaction back before `COMMIT` (`TransactionRolledBackError`), and the operation's
whole-operation retry runs it again. Under PostgreSQL `READ COMMITTED` writers simply wait; above it, a concurrent link of
the same chain is a serialization failure.

**The chainer must take the same lock**: pass `heads` to `createDrizzle{Pg,MySql}AuditChain` wherever any writer links in
its transaction. Without it the chainer can take a position under a writer, whose transaction then fails as a lost race.
The head row holds no trust: the newer of the row and the newest linked record is the head, and both are checked by
`verify` like any link.

**D1** has no interactive transaction. The head is read, the records are sealed and linked, and the batch inserts them
already linked. The unique `(chain_scope, chain_seq)` index is the condition: if another writer took a position, the whole
batch fails and the provider sends it again (20 attempts, then a `ConflictError`). D1 needs no head table.

**Ordering when both kinds mix.** A chain's order is the order of linking, not of `created_at`. The chainer links what is
still unlinked, oldest first; records already linked are not its concern, also when they are newer than pending ones.
`verify` never compares times with sequence numbers. Retention removes the expired prefix in sequence order, so a record
linked late is kept longer, never shorter.

**Cost.** Writers of one chain (one tenant) are serialised from the link to the commit. Measured numbers are in
[activate the audit chain](../guides/activate-the-audit-chain.md#link-with-the-write).

**Still needing an anchor.** Deleting the newest linked records is detected only against a checkpoint, as before.

**Rolling upgrade.** Upgrade every process, the chainer included, before an operation declares `link: "transaction"`.

## Activation

`audit activate` (or `activateAuditChain`) turns protection on, once. It **adopts** every record already in the table: each gets a seal like a new record and joins its scope's chain at the next `audit link`. Then it writes a signed activation record into the marker table (scope `@activation`; it can never be a chain scope) and `audit checkpoint` publishes it as an anchor next to the chain heads. From then on a record **without a seal is a finding**, whatever its timestamp, because no legacy set is left: adoption removed it. Nothing depends on dates, and nothing grows with the table in memory (adoption and the check page through the table). Later pruning is the ordinary chain prune, because adopted records are chained.

Before activation nothing is judged: unsealed records are counted as `unprotected` and the result says `activated: false`.

**When to activate.** Every writer must run with the sealer first. During a rolling deploy, an old instance that still writes without a sealer after activation produces `unsealed-record` findings (the first 100 are listed, all are counted). So: deploy the sealer everywhere, wait until the old instances are gone, run `audit activate`, run `audit link`, then `audit checkpoint`. Activating earlier is safe for the records but loud.

## Keys

Keys come through the secrets contract: `createAuditKeyring(provider, { activeKeyId, keys: { kid: SecretReference } })`. Key ids match `[A-Za-z0-9._-]{1,64}`; keys are at least 32 bytes. Each record stores the id of the key that sealed or linked it. **Rotation**: add a key id, move `activeKeyId`; old records verify with the old key, which must stay configured. A record whose key id is not configured is reported as `unknown-key` and the result is `unverifiable`, not `tampered`. A key is never logged, exported, serialised (`toJSON` shows ids only) or stored in the database.

## What is and is not detected

| Event, by someone with database write access but not the key | Detected | Finding |
|---|---|---|
| Edit of a sealed field, or of the seal, link or scope columns | yes | `record-edited`, `link-invalid` |
| Deletion of a linked record in the middle of a chain | yes | `chain-gap` |
| Reordering (swapping sequence numbers or timestamps) | yes | `link-invalid`, `chain-break` |
| Insertion of a forged **sealed** record | yes | `link-invalid` (linked); `forged-pending` (unlinked: its seal does not verify) |
| Insertion of an **unsealed** record after activation | yes | `unsealed-record` |
| The same, with `created_at` backdated to look like legacy data | yes | `unsealed-record` (time is never consulted) |
| Removal or replacement of the activation record | **only with an anchor** published after activation | `activation-removed`; a record whose hash fails is `activation-invalid`. Without an anchor the result says `activated: false` ("protection was never activated") and unsealed records are only counted |
| Unsealed insertion **before** activation | no | adopted at activation: the operator vouches for the table's state at that moment |
| Edit or deletion of a record that existed at activation | yes | adopted records are sealed and chained like new ones: `record-edited`, `chain-gap` |
| Stripping the seal and chain of a linked record | yes | `seal-stripped` |
| Truncation of the newest records | **only with an anchor** published after them | `tail-truncated`, `anchor-mismatch` |
| Forged or edited anchor | yes | `anchor-invalid` |
| Forged prune marker | yes | `marker-invalid` |
| Deletion of a record that is sealed but **not yet linked** | **no** | see the window below |
| Stripping the seal of such a record | yes after activation (`unsealed-record`), no before | see the window below |
| Records written before the feature was enabled, or without a sealer | not applicable | counted as `unprotected`, never as tampered |
| An attacker who holds the key | **no** | can rewrite chain, seals and markers consistently |

Without an anchor the result says `anchored: false` and tail truncation is not detected. With an anchor, an attacker holding the key can still rewrite everything *after* the last anchor they cannot reach; anything anchored earlier stays checkable. Signatures are symmetric HMACs: whoever can verify can also forge. There is no third-party public verification.

**The unprotected window** (deferred linking; [linking in the transaction](#linking-in-the-transaction-012) closes it). A record is protected by its seal from the moment it commits and by the chain from the moment the chainer links it. Between commit and linking, an attacker without the key cannot forge or edit it (the seal fails) but can delete it. Stripping its seal is detected after activation (the record is then unsealed: `unsealed-record`), but not before. Between activation and the first checkpoint that includes the activation anchor, removing the activation record is also not detected. Run `audit link` at an interval no longer than the window you accept; the chainer holds no lock the writers see.

## Outbox rows

Opt-in (0.12): the same keyring seals outbox rows. Give the sink a sealer (`createDrizzleOutboxSinkFactory(table, map,
createOutboxSealer(keyring))`, on MySQL `createDrizzleMySqlOutboxSinkFactory`; batches take `outboxSealer`), give the
delivery runner a verifier (`deliverOutboxMessage({ seals })`), and have the relay put the row's seal on the envelope
(`{ ...createEnvelopeFromOutboxRecord({ ...record, ...outboxRowSeal(row) }) }`). Without these, rows are as in 0.11.

**Covered:** message id, event type, payload version, scope, occurrence time, authority provenance (with the correlation
and causation ids) and payload, as canonical bytes. **Not covered:** producer identity, trace context, aggregate and
idempotency key; the relay supplies the first two, and none of them changes what the message says. The sealed table stores
the provenance it covers (`sealed_provenance` on the MySQL framework table).

**At delivery** the seal is verified after the claim and before the publisher. A wrong seal, or a missing one after
activation, is dead-lettered with `OUTBOX_SEAL_INVALID` or `OUTBOX_SEAL_MISSING`; `outbox.list` with state
`dead_lettered` shows it, and a requeue verifies again. A key the process does not hold is `OUTBOX_SEAL_KEY_UNKNOWN` and is
retried. The seal is removed before publishing, so consumers see the envelope of 0.11. An application with its own publish
loop must call `verifier.check(envelope, key)` itself; nothing else protects it.

**Activation.** `createDrizzle{Pg,MySql,D1}OutboxSealing({ db, table, markers, keyring })` gives the `verifier` and
`activate({ delivery })`. Until activation an unsealed message is published. `activate` seals the rows and unpublished
deliveries that exist, then writes a signed record to the marker table (scope `@outbox-activation`); from then on a
missing seal is refused. Run it when every writer and relay has the sealer. A database writer can delete the record:
`required: true` in configuration pins it. Whatever was altered before activation is adopted as it is. A table that never stored the provenance (the MySQL
framework table, for rows written without a sealer) is adopted with a seal that does not cover it (`a1:`).

**Erasure.** The governance scrubber (with `auditKeyring`) verifies a sealed row, empties its payload and re-seals the
emptied form (`e1:`). A row whose seal was already wrong is emptied and keeps it, so it stays refused. Delivery records
are not scrubbed (as before). Legal holds are unchanged: a held subject is not scrubbed, and its seals still verify.

**Not detected:** deleting a row or delivery record that was not yet published, and putting back an identical earlier row
after its delivery record is gone (consumers deduplicate by message id through the inbox).

## Retention and prune

Chain-aware retention (`createDrizzle{Pg,MySql,D1}AuditRetention(db, table, { keyring, markers })`) deletes only an expired **prefix** of each chain and, in the same atomic step, inserts a signed marker `(scope, through_seq, through_mac, at, kid, mac)` into `audit_chain_markers`. The verifier starts after the highest valid marker and checks the first remaining link against `through_mac`. A deletion without a marker is a `chain-gap`; a deletion with a valid marker is a prune and is reported as `prunedThroughSeq`. Sealed-but-unlinked rows are never pruned. Unprotected legacy rows are pruned by age as before. **Plain retention without the chain option never deletes a record that has a seal or a chain sequence.** The chainer refuses to extend a chain whose head fails verification.

## Reason

A record MAY carry a `reason` (0.11): `audit.resolveReason` reads it from the operation input, and `reasonRequired: true`
refuses a run without one (a `ValidationError` before any transaction or business write; declaring it without
`resolveReason` is a `ConfigurationError`). The text is trimmed, 1 to 1000 characters, with no control character except
newline and tab and no lone surrogate; errors never repeat it. It passes through the operation's audit sanitizer. It is
erasable like `actorId`: a record with a reason gets a `reason` entry in `field_digests`, last in the seal. A record
without one has no entry and seals byte for byte as before, so earlier rows still verify. Adding, changing or removing a
reason after sealing is `record-edited`. A sink whose table has no `reason` column refuses a record that carries one.

## Erasure (0.11 design)

Personal data sits in `actorId`, `resourceId`, `oldValue`, `newValue`, `metadata` and `reason`. Each of those fields gets a random per-field salt and a keyed digest, stored in `field_digests` as `{field: {d, s}}`. The seal covers only the digests, never the content or the salts. To erase a field, 0.11 replaces its content with `"[erased]"` (text) or `null` (JSON), deletes its salt, keeps its digest, and writes an **erasure receipt** (`sealAuditErasure`): a keyed MAC over `[kid, id, sorted fields, at]`, stored in the `erased` column. The chain stays valid because the seal and links do not change. Blanking a field without a valid receipt is `record-edited` or `erasure-invalid`. Because the salt is gone, an erased value cannot be brute-forced from its digest. The receipt is authenticated by the key, so an attacker with the key can forge one.

## Measured cost

Sequential writes through the real sink and provider, 40 records, per record: PostgreSQL 1.9 ms unsealed, 2.5 ms sealed; D1 (Miniflare) 4.0 to 5.1 ms unsealed, 5.1 to 6.6 ms sealed. The extra is the in-process HMAC work (about 0.3 to 0.7 ms); there is no added read, lock or round trip. A concurrent throughput comparison with an inline global chain was not measured.

## Limits

- HMAC only; no public-key signatures.
- Tail truncation and key theft are only bounded by anchors published earlier.
- All three providers are exercised through their semantic batch in the integration suites.
