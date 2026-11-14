import { temporaryD1Fixture } from "../integration/d1/database.js"
import { describeOperationBoundaryCrashes } from "./operationBoundarySuite.js"

describeOperationBoundaryCrashes("D1 operation boundary crashes", {
  worker: "operationBoundaryD1Worker.mjs",
  open: async () => {
    const fixture = await temporaryD1Fixture()
    const path = fixture.persistPath
    await fixture.close()
    if (!path) throw new Error("persistent D1 fixture path missing")
    return { target: path, prefix: "bx", cleanup: () => fixture.cleanup() }
  },
})
