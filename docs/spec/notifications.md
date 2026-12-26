# Notifications (normative)

`@xonava/core/notifications`. The words MUST and MUST NOT are used as in [normative language](normative-language.md).

## Definition

- `defineNotification` declares a type, a payload version, a payload schema, and the channels with their default (`on` or
  `off`). `inbox` is the framework's own channel. A type has 1 to 8 channels. Only the value it returned is accepted; a
  copy is refused.
- A mandatory type has every channel on, and nobody can switch it off.
- Version N needs one upcaster for every step from version 1. They are the event upcasters.
- A payload is a JSON object of at most 8192 bytes. The framework renders no text.

## Notify

- To commit with other work, `notify` MUST run inside a mutation. On an interactive transaction the rows are written by it; in a semantic batch they are
  commands of that batch, added after the authorization plan has limited the application's own. Any other operation is refused.
- A caller without other work passes a request context (`createCallerContext`) instead of an operation: the rows are written at
  once. A type with a channel other than the inbox is refused there, because its delivery needs the outbox. An API key needs the
  scope `operation:xonava.notifications.notify`. A failed live signal is reported and does not fail the call.
- The scope comes from the request and is not an input. The application supplies the recipients and answers for
  their belonging to the scope. A call has at most 100 recipients. In a batch, one row for each recipient and one event for each
  recipient and external channel count towards `maxBatchItems`.
- A notification is unique by scope, recipient, type and `dedupeKey`. A repeat changes nothing and does not fail, also when
  both run at the same time.
- A recipient who switched the inbox off for the type gets no inbox row. When the type has other channels, a row outside
  the inbox is kept for them; no inbox call reaches it.
- A batch does not learn which rows were repeats, so a repeat still appends its events. They name a notification that does not
  exist, and delivery then sends nothing.

## Inbox

- Every statement filters by the scope **and** the recipient of the request context. The recipient is the subject of the
  identity. An anonymous caller is refused. Another person's id answers `NOT_FOUND`, like an unknown one.
- API keys need the operation key `xonava.notifications.<action>` in their scopes.
- Lists are ordered by id, newest first. An id starts with the time it was made. The cursor is the last id of the page; it
  grants nothing, because the statement keeps its filter.
- The unread count stops at `unreadCountLimit` (default 99).
- `read-all` marks unread notifications with an id up to and including `upTo`, at most 10,000 a call, in steps of 500.
- Reading, archiving and choosing twice has the effect of doing it once. Archiving does not mark as read.
- These actions are not audited.

## Preferences

One choice per person, type and channel; without one the definition decides. Unknown types and channels are refused, and so is
switching a mandatory type off. The choice for the inbox is read when the notification is written. The choice for any other
channel is read when it is delivered, so it also applies to messages still waiting.

## Channels

- Each stored notification appends one outbox event per external channel: `xonava.notifications.deliver`, with the id and the
  channel and nothing else. The relay's retries and dead letters apply.
- Nothing is sent when the notification is archived, erased or pruned, when its channel is switched off, or when the
  definition dropped the channel. A read notification is still sent.
- Delivery is **at least once**. `idempotencyKey` is the same for every attempt.
- A stored payload that cannot be read, or whose type is no longer defined, is never sent: the delivery is dead-lettered.

## Live signals

With a `LiveBus`, `{ topic, kind: "notification", id }` is published after the commit of `notify`, and after a read, a
`read-all` that changed something (without an id) and an archive. Publishing is best effort: it is waited for at most five
seconds, and its failure changes neither the work nor the answer. The payload is never published.

## Storage

Tables `framework_notifications` and `framework_notification_preferences`. `prune` deletes expired rows in bounded steps and keeps
those of a tenant under a [legal hold](data-governance.md). Erasure deletes the notifications sent to the subject, about one of
the resources, or holding one of the terms in the payload or as the `dedupeKey`, and the subject's preferences.
