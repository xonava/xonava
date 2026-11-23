/**
 * The assertion table is only safe when its documented BEFORE INSERT
 * ownership-fence trigger (or an equivalent aborting mechanism) is installed.
 * Schema modules attach this adapter-owned token to the table. A string or
 * caller-defined property is never accepted as proof.
 */
export const D1_IDEMPOTENCY_ASSERTION_CAPABILITY = Object.freeze({
  kind: "ownership-fence-trigger",
})
export type D1IdempotencyAssertionCapability = typeof D1_IDEMPOTENCY_ASSERTION_CAPABILITY
