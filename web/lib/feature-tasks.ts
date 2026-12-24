import FeatureWorker from "./features.worker.ts?worker&inline"
import type { Job, Answer } from "./feature-protocol.ts"
import { extract, match, type Features, type FeatureRow, type FeatureMatch } from "./features.ts"

// 每组只运行一个任务；并发的第二个调用走本地实现，避免复用同一条消息通道。
let worker: Worker | undefined,
  busy = false,
  unavailable = false
let completed = 0
export const featureStats = () => ({ completed, busy, unavailable })
function stop() {
  worker?.terminate()
  worker = undefined
}
async function run(job: Job, signal?: AbortSignal): Promise<Answer | null> {
  signal?.throwIfAborted()
  if (unavailable || busy || typeof Worker === "undefined") return null
  busy = true
  try {
    const w = (worker ??= new FeatureWorker({ name: "plate-features" }))
    const answer = await new Promise<Answer>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", cancel)
        w.onmessage = w.onerror = w.onmessageerror = null
      }
      const cancel = () => {
        finish()
        reject(Error("特征任务中断"))
      }
      const timer = setTimeout(cancel, 30000)
      signal?.addEventListener("abort", cancel, { once: true })
      w.onmessage = ({ data }: MessageEvent<Answer>) => {
        finish()
        resolve(data)
      }
      w.onerror = (e) => {
        e.preventDefault()
        cancel()
      }
      w.onmessageerror = cancel
      try {
        w.postMessage(job, job.type === "describe" ? [job.data.buffer] : [])
      } catch {
        cancel()
      }
    })
    if (answer.type === "error") throw Error(answer.error)
    completed++
    return answer
  } catch {
    stop()
    signal?.throwIfAborted()
    unavailable = true
    return null
  } finally {
    busy = false
  }
}
type View = { canvas: HTMLCanvasElement; bounds: { minX: number; minY: number }; mmPerPx: number }
export async function describeAsync(m: View, row: FeatureRow, signal?: AbortSignal): Promise<Features> {
  const { canvas, bounds, mmPerPx } = m,
    { width, height } = canvas
  const context = canvas.getContext("2d")
  if (!context) throw Error("无法读取特征画布")
  if (!unavailable && !busy && typeof Worker !== "undefined") {
    const data = context.getImageData(0, 0, width, height).data
    const result = await run({ type: "describe", width, height, data, bounds, mmPerPx, row }, signal)
    if (result?.type === "describe") return result.value
  }
  return extract(m, row)
}
export async function matchAsync(
  a: Features,
  b: Features,
  tolerance: number,
  signal?: AbortSignal,
): Promise<FeatureMatch> {
  const result = await run({ type: "match", a, b, tolerance }, signal)
  return result?.type === "match" ? result.value : match(a, b, { tolerance })
}
