import type { PeakBackend, PeakRoute } from "./peak-types.ts"
import engine from "virtual:plate-glue"
import { peakGuard, validatePeaks } from "./peak-guard.ts"
import type { RidgePoint } from "./stroke-votes.ts"
type Compute = (points: Float64Array, angles: Float64Array, diag: number, min: number) => Uint16Array
const guard = peakGuard(),
  angles = new Float64Array(360)
for (let i = 0; i < 180; i++) {
  angles[2 * i] = Math.cos((i * Math.PI) / 180)
  angles[2 * i + 1] = Math.sin((i * Math.PI) / 180)
}
let compute: Compute | undefined,
  status: PeakRoute = "ts"
const route = () => status
function attach(module?: WebAssembly.Module) {
  status = "ts"
  if (module && !compute) {
    try {
      const glue = engine as typeof engine & { peaks_lab?: Compute }
      if (glue.peaks_lab && WebAssembly.Module.exports(module).some((e) => e.name === "peaks_lab")) {
        glue.initSync({ module })
        compute = glue.peaks_lab
      }
    } catch {
      compute = undefined
    }
  }
}
function run(pts: RidgePoint[], diag: number, min: number) {
  const fn = compute
  if (!fn) return null
  const result = guard.attempt(() => {
    const flat = new Float64Array(pts.length * 3)
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]
      flat[3 * i] = p[0]
      flat[3 * i + 1] = p[1]
      flat[3 * i + 2] = p[2]
    }
    const a = validatePeaks(fn(flat, angles, diag, min), diag, min, pts.length),
      peaks = []
    for (let k = 0; k < a.length; k += 3) {
      const i = a[k]
      peaks.push({ c: angles[2 * i], s: angles[2 * i + 1], d: a[k + 1] - diag, n: a[k + 2] })
    }
    return peaks
  })
  status = result ? "peaks" : "fallback"
  return result
}
export const backend: PeakBackend = { attach, route, find: run }
