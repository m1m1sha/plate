import ScanWorker from "./scan.worker.ts?worker&inline"
import type { Frame, ScanRequest, ScanResponse } from "./scan-protocol"

let worker: Worker | undefined,
  compiled: WebAssembly.Module | undefined,
  seq = 0
let disabled = false,
  sent = false
const pending = new Map<number, { resolve: (f: Frame) => void; reject: (e: Error) => void; timer: number }>()
const stats = { completed: 0, fallbacks: 0, lastMs: 0, reason: "" }
export function scanStats() {
  return { ...stats, pending: pending.size }
}
function stop(reason: string) {
  worker?.terminate()
  worker = undefined
  sent = false
  for (const entry of pending.values()) {
    window.clearTimeout(entry.timer)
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
  disabled = false
}
function fail(reason: string) {
  disabled = true
  stats.reason = reason
  stop(reason)
}
function start() {
  const w = new ScanWorker({ name: "plate-scan" })
  w.onmessage = ({ data }: MessageEvent<ScanResponse>) => {
    const job = pending.get(data.id)
    if (!job || w !== worker) return
    window.clearTimeout(job.timer)
    pending.delete(data.id)
    if (data.ok) job.resolve({ json: data.json, rgba: new Uint8ClampedArray(data.pixels) })
    else job.reject(Error(data.error))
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
): Promise<Frame> {
  const t = performance.now()
  if (
    compiled &&
    !disabled &&
    typeof Worker !== "undefined" &&
    pixels.byteOffset === 0 &&
    pixels.byteLength === pixels.buffer.byteLength
  ) {
    try {
      const w = (worker ??= start()),
        id = ++seq
      const request: ScanRequest = {
        id,
        pixels: pixels.buffer,
        width,
        height,
        focal,
        module: sent ? undefined : compiled,
      }
      const frame = await new Promise<Frame>((resolve, reject) => {
        const timer = window.setTimeout(() => fail("识别线程超时"), 60000)
        pending.set(id, { resolve, reject, timer })
        w.postMessage(request, [request.pixels])
        sent = true
      })
      stats.completed++
      stats.lastMs = performance.now() - t
      return frame
    } catch (e) {
      fail(String(e))
    }
  }
  stats.fallbacks++
  const rgba = pixels.byteLength ? pixels : restore()
  return { rgba, json: fallback(rgba) }
}
