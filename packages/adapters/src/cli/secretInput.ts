import { CancelledError, ValidationError } from "@xonava/core/domain"
import { MAX_SECRET_VALUE_BYTES } from "../secrets/file/format"

/** The slice of `process.stdin` a secret value is read from. */
export interface SecretInputStream {
  readonly isTTY?: boolean
  setRawMode?(raw: boolean): unknown
  on(event: "data" | "end" | "error", listener: (chunk?: unknown) => void): unknown
  off(event: "data" | "end" | "error", listener: (chunk?: unknown) => void): unknown
  resume(): unknown
  pause(): unknown
}

const tooLong = (): ValidationError => new ValidationError(`A secret value is at most ${MAX_SECRET_VALUE_BYTES} bytes. Fix: store large data elsewhere and keep its key here.`)

/**
 * Reads one secret value. From a pipe: everything until the end. From a terminal: one line, in raw mode so that nothing
 * is echoed. No error repeats any of the input.
 */
export function readSecretInput(stdin: SecretInputStream, prompt: (text: string) => void, name: string, signal: AbortSignal): Promise<Uint8Array> {
  const terminal = stdin.isTTY === true
  if (terminal && stdin.setRawMode === undefined) return Promise.reject(new ValidationError("This terminal cannot turn echo off, so no value is read from it. Fix: pipe the value into the command."))
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let length = 0
    let typed: string[] = []
    const finish = (settle: () => void): void => {
      stdin.off("data", onData); stdin.off("end", onEnd); stdin.off("error", onError)
      signal.removeEventListener("abort", onAbort)
      if (terminal) { stdin.setRawMode!(false); prompt("\n") }
      stdin.pause()
      for (const chunk of chunks) chunk.fill(0)
      typed = []
      settle()
    }
    const done = (): void => {
      const value = terminal ? Buffer.from(typed.join(""), "utf8") : Buffer.concat(chunks)
      finish(() => resolve(value))
    }
    const fail = (error: Error): void => finish(() => reject(error))
    const onAbort = (): void => fail(new CancelledError("Reading the secret value was cancelled, so nothing was written."))
    const onEnd = (): void => done()
    const onError = (): void => fail(new ValidationError("The secret value could not be read from standard input. Fix: pipe it in again."))
    const onData = (data?: unknown): void => {
      const chunk = Buffer.from(data as Uint8Array)
      if (!terminal) {
        chunks.push(chunk)
        length += chunk.length
        // Two more bytes than the limit leave room for the line end that is removed.
        if (length > MAX_SECRET_VALUE_BYTES + 2) fail(tooLong())
        return
      }
      const characters = [...chunk.toString("utf8")]
      chunk.fill(0)
      // Arrow and function keys send escape sequences, which are not part of a value.
      if (characters[0] === "\u001b") return
      for (let index = 0; index < characters.length; index++) {
        const character = characters[index]!
        if (character === "\u0003") return onAbort()
        if (character === "\r" || character === "\n" || character === "\u0004") {
          const rest = characters.slice(index + 1).join("")
          // A pasted value of several lines would be cut, and its rest would reach the shell.
          if (rest !== "" && rest !== "\n") return fail(new ValidationError("A value typed at the terminal is one line. Fix: pipe a value of several lines into the command."))
          return done()
        }
        if (character === "\u007f" || character === "\b") typed.pop()
        else typed.push(character)
        if (typed.length > MAX_SECRET_VALUE_BYTES) return fail(tooLong())
      }
    }
    if (signal.aborted) return reject(new CancelledError("Reading the secret value was cancelled, so nothing was written."))
    signal.addEventListener("abort", onAbort, { once: true })
    if (terminal) { prompt(`Value of ${name} (not shown): `); stdin.setRawMode!(true) }
    stdin.on("data", onData); stdin.on("end", onEnd); stdin.on("error", onError)
    stdin.resume()
  })
}
