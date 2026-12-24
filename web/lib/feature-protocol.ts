import type { Features, FeatureMatch, FeatureRow } from "./features.ts"
export type Job =
  | {
      type: "describe"
      width: number
      height: number
      data: Uint8ClampedArray<ArrayBuffer>
      bounds: { minX: number; minY: number }
      mmPerPx: number
      row: FeatureRow
    }
  | { type: "match"; a: Features; b: Features; tolerance: number }
export type Answer =
  | { type: "describe"; value: Features }
  | { type: "match"; value: FeatureMatch }
  | { type: "error"; error: string }
