# Tamper-evident audit

Closes the audit part of TM18b and residual risk R2 in [security.md](security.md): someone with database credentials alters or deletes audit records. It is **opt-in**. An application that passes no sealer writes the same rows as before.

## What it is

1. **Seal (at write, in the business transaction).** The audit sink computes a keyed HMAC-SHA-256 *seal* over the record and writes it in the same insert. It reads nothing and takes no lock, so a rollback removes the record and its seal together and leaves no gap.
2. **Link (later, by the chainer).** `audit link` (or `chainAuditRecords`) takes committed sealed records, orders them by `(created_at, id)` per scope, and writes `chain_seq`, `chain_prev`, `chain_mac` and `chain_kid`. A scope is `g` (no tenant) or `t:<tenantId>`. There is no global chain, so writers never contend; each scope has one chainer step at a time, enforced by the unique index `(chain_scope, chain_seq)` (a losing chainer retries).
3. **Verify.** `audit verify` recomputes every seal and link with the key and reports findings with the record id, scope and sequence number.
4. **Anchor.** `audit checkpoint --anchors <file>` publishes a signed `{scope, seq, mac, at, kid}` per scope through an `AuditAnchorSink` to storage the database writer cannot edit. `audit verify --anchors <file>` compares the chain with it.
5. **Export.** `audit export` writes JSON lines, each carrying a `lineMac` chained to the previous line, and a trailer with counts. `verifyAuditExport` re-runs the verifier over the file.

Formula: every MAC is `HMAC-SHA-256(key, canonicalJson(["xonava.audit.<label>.v1", ...parts]))`. A link is `["link", kid, scope, seq, id, seal, prev]`; the first `prev` is `"genesis"`.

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

**The unprotected window.** A record is protected by its seal from the moment it commits and by the chain from the moment the chainer links it. Between commit and linking, an attacker without the key cannot forge or edit it (the seal fails) but can delete it. Stripping its seal is detected after activation (the record is then unsealed: `unsealed-record`), but not before. Between activation and the first checkpoint that includes the activation anchor, removing the activation record is also not detected. Run `audit link` at an interval no longer than the window you accept; the chainer holds no lock the writers see.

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
