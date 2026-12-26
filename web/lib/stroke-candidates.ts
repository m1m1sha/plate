import type { RidgePoint } from "./stroke-votes.ts"
type Point = [number, number]
type Image = { gray: Uint8Array; skip: Uint8Array; w: number; h: number }
// 与原射线判定使用相同的端点顺序。整数中心位于 [左交点,右交点)。
export function strokeCandidates({ gray: g, skip, w, h }: Image, poly: Point[], margin: number) {
  const pts: RidgePoint[] = [],
    map = new Uint8Array(w * h),
    cuts: number[] = []
  const sides = poly.map(([x, y], i) => {
    const [X, Y] = poly[(i + 1) % poly.length],
      L = Math.hypot(x - X, y - Y)
    return { x, y, L, u: (X - x) / L, v: (Y - y) / L }
  })
  const offsets = [1, w, w + 1, w - 1].flatMap((d) => [2 * d, 4 * d, 6 * d])
  const ys = poly.map((p) => p[1]),
    end = Math.min(h - 7, Math.max(...ys))
  for (let y = Math.max(7, Math.floor(Math.min(...ys))); y < end; y++) {
    cuts.length = 0
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [a, b] = poly[i],
        [c, d] = poly[j]
      if (b > y !== d > y) cuts.push(((c - a) * (y - b)) / (d - b) + a)
    }
    cuts.sort((a, b) => a - b)
    for (let i = 0; i + 1 < cuts.length; i += 2) {
      const right = Math.min(w - 7, Math.ceil(cuts[i + 1]))
      pixel: for (let x = Math.max(7, Math.ceil(cuts[i])); x < right; x++) {
        const k = y * w + x
        if (skip[k]) continue
        let score = 0
        for (let p = 0; p < offsets.length; p++) {
          const d = offsets[p]
          score = Math.max(score, Math.min(g[k - d], g[k + d]) - g[k])
        }
        if (score < 10) continue
        for (let j = 0; j < sides.length; j++) {
          const e = sides[j],
            t = Math.max(0, Math.min(e.L, (x - e.x) * e.u + (y - e.y) * e.v))
          if (Math.hypot(x - (e.x + e.u * t), y - (e.y + e.v * t)) < margin) continue pixel
        }
        const a = g[k + 2] + g[k - 2] - 2 * g[k],
          b = g[k + 2 * w] + g[k - 2 * w] - 2 * g[k],
          z = (g[k + 2 * w + 2] + g[k - 2 * w - 2] - g[k - 2 * w + 2] - g[k + 2 * w - 2]) / 2
        pts.push([x, y, (Math.atan2(z, a - b) * 90) / Math.PI])
        map[k] = score
      }
    }
  }
  return { pts, map }
}
