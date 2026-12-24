import { extract, match } from "./features.ts"
import type { Job, Answer } from "./feature-protocol.ts"
const send = (answer: Answer) => self.postMessage(answer)
self.onmessage = ({ data: job }: MessageEvent<Job>) => {
  try {
    if (job.type === "match") {
      send({ type: "match", value: match(job.a, job.b, { tolerance: job.tolerance }) })
      return
    }
    const { width, height, data, bounds, mmPerPx, row } = job
    const canvas = { width, height, getContext: () => ({ getImageData: () => ({ data }) }) }
    send({ type: "describe", value: extract({ canvas, bounds, mmPerPx }, row) })
  } catch (e) {
    send({ type: "error", error: String(e) })
  }
}
