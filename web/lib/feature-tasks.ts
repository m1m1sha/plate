import { deadline } from "./task-timing.ts"
import { workerRetry } from "./worker-retry.ts"
import FeatureWorker from "./features.worker.ts?worker&inline"
import type { Job, Answer } from "./feature-protocol.ts"
import { extract, match, type Features, type FeatureRow, type FeatureMatch } from "./features.ts"

// 每组只运行一个任务；并发的第二个调用走本地实现，避免复用同一条消息通道。
let worker: Worker | undefined,
  busy = false
const retry = workerRetry()
let completed = 0,
  cancelled = 0,
  fallbacks = 0
export const featureStats = () => ({ completed, busy, cancelled, fallbacks, ...retry.status() })
function stop() {
  worker?.terminate()
  worker = undefined
}
async function run(job: Job, signal?: AbortSignal): Promise<Answer | null> {
  signal?.throwIfAborted()
  if (retry.unavailable || busy || typeof Worker === "undefined") return null
  busy = true
  try {
    const w = (worker ??= new FeatureWorker({ name: "plate-features" }))
    const answer = await new Promise<Answer>((resolve, reject) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        timer()
        signal?.removeEventListener("abort", cancel)
        w.onmessage = w.onerror = w.onmessageerror = null
      }
      const cancel = () => {
        finish()
        reject(Error("特征任务中断"))
      }
      const timer = deadline(() => {
        finish()
        reject(Error("特征线程超时"))
      }, 30000)
      signal?.addEventListener("abort", cancel, { once: true })
      w.onmessage = ({ data }: MessageEvent<Answer>) => {
        finish()
        resolve(data)
      }
      w.onerror = (e) => {
        e.preventDefault()
        finish()
        reject(Error(e.message || "特征线程异常"))
      }
      w.onmessageerror = () => {
        finish()
        reject(Error("特征响应不可读"))
      }
      try {
        w.postMessage(job, job.type === "describe" ? [job.data.buffer] : [])
      } catch (error) {
        finish()
        reject(error)
      }
    })
    if (answer.type === "error") throw Error(answer.error)
    if (answer.type !== job.type) throw Error("特征响应类型错误")
    retry.success()
    completed++
    return answer
  } catch (error) {
    stop()
    if (signal?.aborted) {
      cancelled++
      signal.throwIfAborted()
    }
    retry.fail(error)
    return null
  } finally {
    busy = false
  }
}
type View = { canvas: HTMLCanvasElement; bounds: { minX: number; minY: number }; mmPerPx: number }
export async function describeAsync(m: View, row: FeatureRow, signal?: AbortSignal): Promise<Features> {
  signal?.throwIfAborted()
  const { canvas, bounds, mmPerPx } = m,
    { width, height } = canvas
  const context = canvas.getContext("2d")
  if (!context) throw Error("无法读取特征画布")
  if (!retry.unavailable && !busy && typeof Worker !== "undefined") {
    const data = context.getImageData(0, 0, width, height).data
    const result = await run({ type: "describe", width, height, data, bounds, mmPerPx, row }, signal)
    signal?.throwIfAborted()
    if (result?.type === "describe") return result.value
  }
  signal?.throwIfAborted()
  fallbacks++
  return extract(m, row)
}
export async function matchAsync(
  a: Features,
  b: Features,
  tolerance: number,
  signal?: AbortSignal,
): Promise<FeatureMatch> {
  const result = await run({ type: "match", a, b, tolerance }, signal)
  signal?.throwIfAborted()
  if (result?.type === "match") return result.value
  fallbacks++
  return match(a, b, { tolerance })
}
