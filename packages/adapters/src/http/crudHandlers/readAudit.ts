import { emitTelemetry, explicitlySafeTelemetryAttributes, type TelemetryPort } from "@xonava/core/telemetry"
import { waitForBestEffort } from "@xonava/core/resilience"

/**
 * Writes a read-audit record. The read is done, so a sink that fails or hangs neither fails it nor holds it back; the lost
 * record is reported.
 */
export async function writeReadAudit(telemetry: TelemetryPort | undefined, write: () => Promise<unknown>): Promise<void> {
  try {
    await waitForBestEffort(write())
  } catch (error) {
    if (telemetry) emitTelemetry(telemetry, { name: "audit.read.failure", severity: "warn", timestamp: new Date(), attributes: explicitlySafeTelemetryAttributes({ phase: "read-audit", errorType: error instanceof Error ? error.name : "unknown" }) })
  }
}
