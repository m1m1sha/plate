import type { RidgePoint } from "./stroke-votes.ts"
export type Peak = { c: number; s: number; d: number; n: number }
export type PeakRoute = "ts" | "peaks" | "fallback"
export type PeakFinder = (points: RidgePoint[], diag: number, min: number) => Peak[] | null
export interface PeakBackend {
  attach(module?: WebAssembly.Module): void
  route(): PeakRoute
  find?: PeakFinder
}
