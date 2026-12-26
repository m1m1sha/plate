import { scanDeadlines } from "./scan-deadline.ts"
declare const __PLATE_ACTIVE_CLOCK__: boolean
declare const __PLATE_IDLE_PIXELS__: number
declare const __PLATE_IDLE_MS__: number
export const idlePixels = typeof __PLATE_IDLE_PIXELS__ === "number" ? __PLATE_IDLE_PIXELS__ : 0
export const idleDelay = typeof __PLATE_IDLE_MS__ === "number" ? __PLATE_IDLE_MS__ : 30000
export type CancelDeadline = () => void
const active = typeof __PLATE_ACTIVE_CLOCK__ !== "undefined" && __PLATE_ACTIVE_CLOCK__
// 同一页面共享一组监听。无 DOM 环境和关闭时只用普通定时器。
const shared = active && typeof document !== "undefined" ? scanDeadlines(document) : undefined
export function deadline(expire: () => void, ms: number): CancelDeadline {
  if (shared) return shared(expire, ms)
  const id = globalThis.setTimeout(expire, ms)
  return () => globalThis.clearTimeout(id)
}
