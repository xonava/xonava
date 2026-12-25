---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Notifications: `defineNotification` and `createNotifications` in `@xonava/core/notifications` write a notification in the transaction (or, on D1, the batch) of the work it tells about, once per recipient and key. Each person has an inbox with a cursor list, a bounded unread count, read, read-all and archive, and preferences per type and channel. Other channels are a port the application implements, delivered through the existing outbox relay. The adapters add stores for PostgreSQL, MySQL and D1, HTTP handlers with OpenAPI contracts, legal holds and erasure; a `LiveBus` can signal the recipient. `runNotificationStoreContractTests` checks a store of your own. Opt-in; it needs one migration per database.
