# Webhooks (normative)

`@xonava/core/webhooks`. The words MUST and MUST NOT are used as in [normative language](normative-language.md).

## Endpoints

An endpoint belongs to one tenant and holds a URL, the subscribed event types, a status (`active`, `paused`,
`disabled`), a description and its sealed signing secrets. Only event types declared with a `project` function can be
subscribed, and `project` decides the whole payload. A tenant only ever receives events of its own scope. An event
without a tenant scope is ignored. A tenant has at most `maxEndpointsPerTenant` endpoints (default 20, ceiling 100); two
concurrent creations can pass the limit by one.

## Signature

[Standard Webhooks](https://www.standardwebhooks.com): headers `webhook-id`, `webhook-timestamp` (seconds) and
`webhook-signature`, a space separated list of `v1,<base64 HMAC-SHA256 of "id.timestamp.body">`, one per live secret.
The id is the delivery id and MUST NOT change across retries and replays. The timestamp is new per attempt. Rotation adds
a secret; the previous ones keep signing for the overlap (default 24 h, at most 7 days, at most 4 live secrets).

## Delivery

- The publisher records one delivery per subscribed endpoint, unique by endpoint and message id, then enqueues a job.
  Publishing a message again adds nothing. Event message ids are at most 255 characters.
- One job is one attempt. The job's claim, lease and fence keep two workers off it; the delivery row is compared and set.
- Delivery is **at least once**: a crash between the send and the write of its outcome sends again with the same id.
- 2xx succeeds. 410 disables the endpoint. 429 and 503 honour `Retry-After` up to `maxRetryAfterMs`. Everything else,
  redirects included, retries with exponential backoff and up to 20% jitter. After `maxAttempts` (default 8, ceiling 20)
  the delivery is `failed`.
- `autoPauseAfter` consecutive failed attempts (default 20) pause the endpoint. Pausing and disabling are audited.
- A delivery whose endpoint is not active when its job runs, or is recorded while it is paused, is `skipped`. Replay it
  after resuming.
- An attempt records its time, duration, status and error class. It MUST NOT record the response body or an error message.
- A job that exhausts its own attempts (the store or queue failing) leaves the delivery `pending`; replay repairs it.

## Management

`endpoints.create|update|pause|resume|rotate-secret|delete|get|list|test` and `deliveries.list|get|replay|replay-range`
are operations: validated, authorized by the application, scoped to the request's tenant and audited. A replay keeps the
id and starts a new round of attempts. `replay-range` is bounded by two instants and a page of at most 100.
A secret appears only in the result of `create` and `rotate-secret`, never in audit records, logs or lists.

A change and its audit record MUST commit together. On PostgreSQL and MySQL the store joins the operation's transaction.
On D1 the change, the checks that the rows it was built on did not move, and the audit record are one atomic batch, so the
application's persistence provider MUST have the webhook tables registered (`registerWebhookEntities`); auto-pause and
auto-disable do the same. A batch cannot delete by condition: `endpoints.delete` removes the endpoint and audits it in the
batch, then removes its delivery rows. Rows left by a crash in between are never sent, and are pruned once finished.
`replay-range` on D1 takes at most `maxBatchItems - 2` rows a call (98 by default).

`deliveries.replay`, `replay-range` and `endpoints.test` enqueue after the commit. A crash or a queue failure in between
leaves the delivery `pending` with no job. Replaying it recovers it: `deliveries.replay` for one, or `replay-range` over
the same interval with `status: "pending"`.

## Destination rules

Checked when registered and again at delivery: `https` only (`http` to `localhost` with `allowLocalhost`), no user
information, ports 443 unless `ports` says otherwise, no redirects, a time limit, and no response body.

On Node.js the name is resolved once; if **any** address is not globally routable the attempt is refused; the connection
goes to a checked address with the original `Host` and SNI, and the certificate is verified against the name. All 6to4,
Teredo and NAT64 addresses are refused.

On Workers and other hosts with only `fetch`, the name cannot be resolved or pinned. IP literals in any spelling and
local or internal names are refused, but a public name that resolves to an internal address is not detected. Do not give
such a deployment network access to anything a tenant must not reach.

## Receiving

`createWebhookReceiver` reads the raw body up to `maxBodyBytes` (default 256 KiB), verifies signature and timestamp
(tolerance 5 minutes) over the raw bytes against every secret, and answers every verification failure with the same 401.
The message id is reserved in the application's idempotency store, scoped by tenant and source, and the commit receipt is
written in the handling operation's transaction (atomic batch on D1). A duplicate is answered 200 without running; a
failed handling is answered 500 and can be retried; a message being handled, or an id reused with another body, is
answered 409. Deduplication lasts as long as the idempotency records are retained, which MUST exceed the timestamp
tolerance. A `WebhookVerifier` implements another provider's scheme; it MUST compare in constant time.
