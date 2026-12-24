import { loadConfigModule } from "./loadConfig"
import { runCli, type LoadedOperations } from "./run"
import { readSecretInput, type SecretInputStream } from "./secretInput"

/** The slice of `process` the command needs, so the wrapper is testable without a real process. */
export interface CliProcess {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly stdout: { write(text: string): unknown }
  readonly stderr: { write(text: string): unknown }
  readonly stdin?: SecretInputStream
  on(event: "SIGINT", listener: () => void): unknown
  exit(code: number): never
}

/**
 * The process wrapper of the `xonava` bin: wires SIGINT to cancellation (the first Ctrl-C cancels the running action cleanly, a
 * second one gives up waiting for it and exits 130) and returns the exit code. The bin exits with it explicitly because the
 * config's connections may keep the event loop alive after the action has finished.
 */
export async function main(proc: CliProcess, loadConfig: (path: string) => Promise<LoadedOperations> = loadConfigModule): Promise<number> {
  const controller = new AbortController()
  let interrupts = 0
  proc.on("SIGINT", () => {
    interrupts += 1
    if (interrupts === 1) controller.abort()
    else proc.exit(130)
  })
  const { stdin } = proc
  return runCli(proc.argv.slice(2), {
    stdout: (text) => { proc.stdout.write(text) },
    stderr: (text) => { proc.stderr.write(text) },
    loadConfig,
    signal: controller.signal,
    env: proc.env,
    ...(stdin === undefined ? {} : { readSecret: (name: string, signal: AbortSignal) => readSecretInput(stdin, (text) => { proc.stderr.write(text) }, name, signal) }),
  })
}
