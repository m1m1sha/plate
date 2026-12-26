import { deadline, type CancelDeadline } from "./task-timing.ts"
import { workerRetry } from "./worker-retry.ts"
import ScanWorker from "./scan.worker.ts?worker&inline"
import type { Frame, ScanRequest, ScanResponse } from "./scan-protocol"

import { idlePixels, idleDelay } from "./task-timing.ts"
import { scanIdlePolicy } from "./scan-idle.ts"
let worker: Worker | undefined,
  compiled: WebAssembly.Module | undefined,
  seq = 0
const retry = workerRetry()
let sent = false
const pending = new Map<
  number,
  { resolve: (f: Frame) => void; reject: (e: Error) => void; timer: CancelDeadline }
>()
const stats = { completed: 0, fallbacks: 0, cancelled: 0, lastMs: 0 }
export function templateModule() {
  return __PLATE_PEAKS__ ? compiled : undefined
}
let released = 0,
  started = 0,
  lastRelease = 0,
  lastDone = 0
export const policy =
  idlePixels > 0
    ? scanIdlePolicy<Worker>(idlePixels, idleDelay, (w) => {
        if (worker === w && !pending.size) {
          released++
          lastRelease = performance.now()
          stop("idle")
        }
      })
    : undefined
export function scanStats() {
  return {
    ...stats,
    ...retry.status(),
    pending: pending.size,
    ...(policy ? { released, started, lastRelease, lastDone, idle: policy.status() } : {}),
  }
}
function stop(reason: string) {
  if (worker) policy?.drop(worker)
  worker?.terminate()
  worker = undefined
  sent = false
  for (const entry of pending.values()) {
    entry.timer()
    entry.reject(Error(reason))
  }
  pending.clear()
}
export async function initScan(
  init: (o: { module_or_path: WebAssembly.Module }) => Promise<unknown>,
  bytes: ArrayBuffer | Uint8Array<ArrayBuffer>,
) {
  const mod = await WebAssembly.compile(bytes)
  await init({ module_or_path: mod })
  stop("识别引擎已更新")
  compiled = mod
  retry.success()
}
function fail(reason: string) {
  retry.fail(reason)
  stop(reason)
}
function start() {
  const w = new ScanWorker({ name: "plate-scan" })
  if (policy) started++
  w.onmessage = ({ data }: MessageEvent<ScanResponse>) => {
    const job = pending.get(data.id)
    if (!job || w !== worker) return
    job.timer()
    pending.delete(data.id)
    if (data.ok) {
      retry.success()
      job.resolve({ json: data.json, rgba: new Uint8ClampedArray(data.pixels) })
    } else {
      job.reject(Error(data.error))
      fail(data.error)
    }
  }
  w.onerror = (e) => {
    e.preventDefault()
    if (w === worker) fail(e.message || "Worker 不可用")
  }
  w.onmessageerror = () => {
    if (w === worker) fail("无法读取识别结果")
  }
  return w
}
export async function scanFrame(
  pixels: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  focal: number | null,
  fallback: (data: Uint8ClampedArray<ArrayBuffer>) => string,
  restore: () => Uint8ClampedArray<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<Frame> {
  signal?.throwIfAborted()
  const t = performance.now()
  if (
    compiled &&
    !retry.unavailable &&
    typeof Worker !== "undefined" &&
    pixels.byteOffset === 0 &&
    pixels.byteLength === pixels.buffer.byteLength
  ) {
    let owner: Worker | undefined
    try {
      const w = (worker ??= start()),
        id = ++seq
      owner = w
      const finish = policy?.start(w, width, height)
      const request: ScanRequest = {
        id,
        pixels: pixels.buffer,
        width,
        height,
        focal,
        module: sent ? undefined : compiled,
      }
      const frame = await new Promise<Frame>((resolve, reject) => {
        const timer = deadline(() => {
          if (worker === w && pending.has(id)) fail("识别线程超时")
        }, 60000)
        const clear = () => signal?.removeEventListener("abort", abort)
        const abort = () => {
          if (!pending.delete(id)) return
          timer()
          clear()
          finish?.(false)
          stats.cancelled++
          if (!pending.size && worker === w) stop("已取消识别")
          reject(signal?.reason)
        }
        pending.set(id, {
          resolve(frame) {
            if (finish) {
              lastDone = performance.now()
              finish(true)
            }
            clear()
            resolve(frame)
          },
          reject(error) {
            finish?.(false)
            clear()
            reject(error)
          },
          timer,
        })
        signal?.addEventListener("abort", abort, { once: true })
        try {
          w.postMessage(request, [request.pixels])
        } catch (e) {
          fail(String(e))
          return
        }
        sent = true
      })
      signal?.throwIfAborted()
      stats.completed++
      stats.lastMs = performance.now() - t
      return frame
    } catch (e) {
      signal?.throwIfAborted()
      // 同一故障已经在事件回调结算全部请求，不能重复计数或停止新线程。
      if (!owner || owner === worker) fail(String(e))
    }
  }
  stats.fallbacks++
  const rgba = pixels.byteLength ? pixels : restore()
  return { rgba, json: fallback(rgba) }
}
