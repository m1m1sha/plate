import type { PeakRoute } from "./peak-types.ts"
import { deadline, type CancelDeadline } from "./task-timing.ts"
import { workerRetry } from "./worker-retry.ts"
import TemplateWorker from "./template.worker.ts?worker&inline"
import type { PlateTemplateExtract } from "./template-extract.ts"
type Input = Parameters<typeof PlateTemplateExtract.fromPixels>[0]
export type Packet = ReturnType<typeof PlateTemplateExtract.fromPixels> & { uploadPixels?: Uint8ClampedArray }
export type Request = {
  id: number
  input: Input
  timing: boolean
  returnPixels: boolean
  module?: WebAssembly.Module
}
export type Response = { id: number } & (
  { packet: Packet; raster: number; peakRoute: PeakRoute } | { error: string }
)
let lastModule: WebAssembly.Module | undefined,
  peakRoute: PeakRoute = "ts"
let thread: Worker | undefined,
  serial = 0
const retry = workerRetry()

let running: { id: number; timer: CancelDeadline; finish: (p: Packet | undefined) => void } | undefined
const stats = { completed: 0, cancelled: 0, fallbacks: 0, lastMs: 0, raster: 0 }
export const templateStats = () => ({ peakRoute, ...stats, ...retry.status(), pending: !!running })
// 复用 Worker 而不保留上一张图的任务闭包。
function detach(w: Worker) {
  w.onmessage = w.onerror = w.onmessageerror = null
}
function stop(error?: string) {
  const job = running
  running = undefined
  if (thread) {
    detach(thread)
    thread.terminate()
  }
  thread = undefined
  lastModule = undefined
  if (error !== undefined) {
    retry.fail(error)
    stats.fallbacks++
  } else if (job) stats.cancelled++
  if (job) {
    job.timer()
    job.finish(undefined)
  }
}
export function cancelTemplate() {
  if (running) stop()
}
export async function extractTemplate(
  input: Input,
  timing: boolean,
  returnPixels = false,
  module?: WebAssembly.Module,
) {
  if (
    retry.unavailable ||
    typeof Worker === "undefined" ||
    !(input.rgba.buffer instanceof ArrayBuffer) ||
    input.rgba.byteLength !== input.rgba.buffer.byteLength
  ) {
    stats.fallbacks++
    return undefined
  }
  cancelTemplate()
  if (thread && lastModule !== module) stop()
  const id = ++serial,
    start = performance.now()
  return new Promise<Packet | undefined>((finish) => {
    running = {
      id,
      finish,
      timer: deadline(() => {
        if (running?.id === id) stop("轮廓提取超时")
      }, 60000),
    }
    try {
      const fresh = !thread
      const worker = (thread ??= new TemplateWorker())
      lastModule = module
      worker.onmessage = ({ data }: MessageEvent<Response>) => {
        if (worker !== thread || running?.id !== id || data.id !== id) return
        if ("error" in data) {
          stop(data.error)
          return
        }
        running.timer()
        detach(worker)
        running = undefined
        retry.success()
        stats.completed++
        stats.lastMs = performance.now() - start
        peakRoute = data.peakRoute
        stats.raster = data.raster
        finish(data.packet)
      }
      worker.onerror = (e) => {
        e.preventDefault()
        if (worker === thread && running?.id === id) stop(e.message || "轮廓线程不可用")
      }
      worker.onmessageerror = () => {
        if (worker === thread && running?.id === id) stop("轮廓响应无法读取")
      }
      const msg: Request = { id, input, timing, returnPixels }
      const buffer = input.rgba.buffer
      try {
        worker.postMessage(fresh && module ? { ...msg, module } : msg, [buffer])
      } catch (e) {
        if (
          !fresh ||
          !module ||
          !(e instanceof DOMException) ||
          e.name !== "DataCloneError" ||
          !buffer.byteLength
        )
          throw e
        worker.postMessage(msg, [buffer])
      }
    } catch (e) {
      stop(String(e))
    }
  })
}
