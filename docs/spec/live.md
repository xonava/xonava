# Live updates

Normative. How a client learns, over an open connection, that something it may read has changed. Usage is in the
[guide](../guides/live-updates.md).

## The rule

A connection carries **signals, never data**. A signal says that something under a topic changed: a `kind` and an optional small id.
The client reads the change through the normal, authorized route. So a signal cannot leak a record or a field, and a lost signal costs
freshness, not correctness.

A message MUST contain only `topic`, `kind` and `id`. A bus MUST refuse a message with any other field.

## Publishing

Publishing is best effort. It happens after the commit, its wait is bounded, and its failure MUST NOT change the result of the work
that caused it. A message belongs to exactly one scope and MUST NOT reach a subscription of another scope.

## The bus

- Delivery is at most once and unordered between publishers.
- `publish` validates every message before it sends any, and sends a copy taken at the call.
- A listener that throws affects neither the publisher nor another listener.
- Kinds that start with `xonava.live.` are reserved for control messages. `publish` MUST refuse one, except the message object that the
  framework itself made. A copy, a cast or a JSON round trip of such an object is refused.
- A bus that loses its subscription MUST subscribe again, report the loss to telemetry, and hand its own listeners a **gap** when it
  hears again. A gap is local to a process and is not published.
- The transport of a bus is trusted. Whoever can write to it can end connections and cause reads, and nothing more.

## Topics

A topic is declared by the application: a name, the parameters with a check of each, and an `authorize` function. A topic that is not
declared does not exist. The wire carries the name and the parameters; the canonical topic key is built by one function, which
publishers use too. Two different sets of parameters MUST NOT produce the same key.

An unknown topic, invalid parameters and a missing permission MUST get the same answer.

## Entities

An entity has two topics: `entity.list` with `entity`, and `entity.record` with `entity` and `id`. An entity the application did not
list does not exist.

- Subscribing to the list MUST pass the admission of the entity's list route: its capability, its policies and its scope. Subscribing to
  a record MUST pass the same admission and find the record through the detail route's own authorized read. A disabled route admits
  nobody. The checks run again at every recheck.
- `id` MUST equal the stored primary key. Signals name the stored key, whatever spelling the request used.
- Every signal has the kind `changed`. A list signal MUST NOT carry a record id: a subscriber of the list may not be allowed to read
  that record. A subscriber therefore learns that something in the entity changed in their scope, and not what.

Signalling a write is opt-in. The order MUST be: commit, cache invalidation, signal.

| Outcome | Signal |
| --- | --- |
| Refused, failed or rolled back | None |
| Committed, invalidation failed | None. A client that was told now would read the old cached answer and hear nothing more. A retry invalidates and then signals |
| Committed and invalidated | One for the list, and one for each changed record |
| Committed, and the process stopped before the receipt was completed | A retry invalidates and signals again. A repeated signal is harmless |
| Answered from a completed receipt | None |

The signal is started before the receipt is completed and waited for after it, for a bounded time. A failing or hanging bus MUST NOT
change the answer of the write.

One change names at most 100 records. Above that only the list is signalled. A bulk import signals once for each batch, with the
records it committed, and never more than 1,000 messages in one publish. An applied approval signals its target after it retired that
entity's cache in the scope. A commit effect signals once, after the commit, and not after a rollback.

## The client

- It subscribes again after every connection, and reports `gap` to every subscription that was confirmed before.
- The first report of a subscription is `subscribed`, once **all** its topics are confirmed. A signal before it needs no report of its
  own, because the read that follows sees the change.
- It stops at `accessEnded` and `protocolError` and says so. It connects again after every other close, after a random time between zero
  and a limit that doubles up to a maximum. The limit starts small again only after a connection that lasted 10 seconds.
- A refused or ended topic is reported and not asked for again.
- It pings at a third of `idleMs`, and gives a connection up when nothing arrived for a whole interval after a ping.
- It ignores frames it does not know. After `close()` it calls nothing and holds no timer.
- It MUST NOT read by itself.

## Opening

1. The transport checks the request: the `Origin` against an explicit list, no query string, and the subprotocol `xonava.live.v1`. A
   request without `Origin` is refused unless the application admits such clients.
2. The caller is resolved through the application's request-context resolution. This happens **before** the connection is accepted.
   An anonymous or expired caller is refused.
3. A revocation that arrives after the resolution began applies to the caller being resolved.

A refusal is an ordinary HTTP answer. It contains no internal error.

## Ending

- Access is checked again at an interval and when the caller's authority lapses (the grant or any delegation in it). The check resolves
  the caller again and authorizes every subscription again.
- A subscription that is no longer allowed is ended. A caller who may no longer connect, or who resolves to another identity or scope,
  is disconnected.
- A check that throws or does not finish in its time limit, or that waited for its turn for longer than one interval, disconnects.
  A lost permission is therefore in use for at most two intervals, and for no longer than the caller's authority lasts.
- A revocation names a principal (as actor or subject), a session or everyone, in one scope. It ends the connections on every process
  that hears the bus. After a gap every connection is checked again, because a revocation may have been lost.
- Nothing is sent for a subscription after its `ended`, and nothing after a close.

## Protocol `xonava.live.v1`

Every message is one JSON object in a text frame. The server closes with `4400` for anything that is not exactly one of the client
messages: a binary frame, invalid JSON, an unknown type, a missing field or an unknown field.

| From the client | Meaning |
| --- | --- |
| `{"type":"subscribe","sub":"a","topic":"orders","params":{"id":"1"}}` | `sub` is chosen by the client: 1 to 64 letters, digits, `_`, `.`, `:`, `-`. Using one that is in use is a protocol error. |
| `{"type":"unsubscribe","sub":"a"}` | Answered with `ended`. An unknown `sub` is ignored. |
| `{"type":"ping"}` | Answered with `pong`. Must be sent more often than `idleMs`. |

| From the server | Meaning |
| --- | --- |
| `{"type":"ready","idleMs":90000}` | The connection is open. |
| `{"type":"subscribed","sub":"a"}` | Signals are delivered from here on. Read **after** this message, not before it. |
| `{"type":"refused","sub":"a","reason":"denied"}` | Not subscribed. `denied`: unknown, invalid or not allowed. `limit`: too many subscriptions. |
| `{"type":"signal","sub":"a","kind":"changed","id":"1"}` | Something changed. `id` is optional. Equal signals within a short window are sent once. |
| `{"type":"ended","sub":"a"}` | The subscription is over, by the client or because access ended. |
| `{"type":"gap"}` | Signals may have been lost. Read everything again. |
| `{"type":"pong"}` | |

### Close codes

| Code | Reason | What the client does |
| --- | --- | --- |
| 1001 | `shutdown` | Connects again |
| 1007, 1009 | none | Sent by the transport for invalid UTF-8 and a message above the limit. A client defect |
| 4400 | `protocolError` | A client defect. Does not retry unchanged |
| 4401 | `accessEnded` | Signs in again before connecting |
| 4408 | `idle` | Connects again, and pings |
| 4413 | `messageTooLarge` | A client defect |
| 4429 | `rateExceeded` | Connects again after a wait |
| 4430 | `slowClient` | Connects again and reads everything again |
| 4503 | `checkFailed` | Connects again after a wait |

## Limits

Connections per process and per caller, subscriptions per connection, inbound bytes and rate, idle time and waiting outbound bytes are
all bounded, each with a default. A client that reads too slowly is disconnected; nothing is buffered for it without end. Signals held
for one connection are bounded too: above the bound they are replaced by one `gap`.

## Telemetry

Telemetry and metric labels MUST NOT contain a principal, a session, a scope, an id, a topic parameter or a topic name a client made
up. Events: `live.connection.opened`, `.closed`, `.refused`, `live.subscription.refused`, `live.check.failed`, `live.publish.failed`,
`live.revoke.failed`, `live.bus.gap`, `.subscribe_failed`, `.unsubscribe_failed`, `.lost`, `.reconnect_failed`, `.recovered` and
`.message_dropped`. Metrics are in [telemetry](telemetry.md).
