/**
 * A failure message with every U+0000 replaced by U+FFFD, like an invalid byte. PostgreSQL text cannot hold the character (the write
 * fails with 22021) and a libSQL client returns text only up to it, so a message that contains one would either make the transition
 * throw, leaving the job to be reclaimed after its lease, or come back cut short.
 */
export function withoutNul(value: string): string {
  return value.replaceAll("\u0000", "\uFFFD")
}
