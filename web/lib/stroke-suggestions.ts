import type { Point, Segment } from "./geometry.ts"
export type Fine = {
  gray: Uint8Array
  valid: Uint8Array
  skip: Uint8Array
  w: number
  h: number
  origin: Point
  mmPerPx: number
}
type Status = "review" | "broken" | "weak" | "masked"
type Hint = { edge: Segment; status: Status; support: number; contrast: number; gaps: number }
const length = ([[x, y], [u, v]]: Segment) => Math.hypot(x - u, y - v)
// 以长线为投影轴；只覆盖一小部分长线的旧片段不应吞掉长线建议。
export function overlapsStroke(a: Segment, b: Segment) {
  const la = length(a),
    lb = length(b)
  if (!la || !lb) return false
  const [[x, y], [u, v]] = la >= lb ? a : b,
    short = la >= lb ? b : a,
    L = Math.max(la, lb),
    dx = (u - x) / L,
    dy = (v - y) / L
  const [p, q] = short.map(([X, Y]) => [(X - x) * dx + (Y - y) * dy, (Y - y) * dx - (X - x) * dy])
  if (Math.max(Math.abs(p[1]), Math.abs(q[1])) > 1.25 || Math.abs(p[1] - q[1]) > 0.06 * Math.min(la, lb))
    return false
  const overlap = Math.min(L, Math.max(p[0], q[0])) - Math.max(0, Math.min(p[0], q[0]))
  return overlap >= 0.8 * la
}
function evidence(edge: Segment, r: Fine): Hint {
  const [[x, y], [X, Y]] = edge,
    scale = r.mmPerPx,
    L = length(edge),
    dx = (X - x) / L,
    dy = (Y - y) / L,
    n = Math.max(24, Math.min(2048, Math.ceil(L / scale)))
  const values: number[] = [],
    profile: number[] = []
  let gaps = 0,
    run = 0,
    usable = 0,
    strong = 0
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n,
      u = (x + (X - x) * t - r.origin[0]) / scale - 0.5,
      v = (y + (Y - y) * t - r.origin[1]) / scale - 0.5
    const sample = (d: number) => {
      const a = Math.round(u - d * dy),
        b = Math.round(v + d * dx),
        k = b * r.w + a
      return a >= 0 && b >= 0 && a < r.w && b < r.h && r.valid[k] && !r.skip[k] ? r.gray[k] : NaN
    }
    const contrast = Math.min(sample(-9), sample(9)) - Math.min(sample(-1), sample(0), sample(1))
    profile.push(contrast)
    if (Number.isFinite(contrast)) {
      usable++
      values.push(contrast)
    }
  }
  const contrast = values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0,
    floor = Math.max(24, contrast * 0.45)
  for (const value of profile) {
    if (!Number.isFinite(value)) {
      run = 0
      continue
    }
    if (value >= floor) {
      strong++
      run = 0
    } else if (++run === 3) gaps++
  }
  const support = strong / n
  const status =
    usable < n * 0.9 ? "masked" : contrast < 48 ? "weak" : gaps >= 2 || support < 0.92 ? "broken" : "review"
  return { edge: structuredClone(edge), status, support, contrast, gaps }
}
// 只返回独立建议，不修改或拼接输入图层。
export function suggestStrokes(existing: Segment[], sources: Segment[][], fine: Fine) {
  const hints: Hint[] = []
  let duplicates = 0
  const rank = { review: 0, broken: 1, weak: 2, masked: 3 }
  const scored = sources
    .flat()
    .filter((e) => Number.isFinite(length(e)) && length(e) > 0)
    .map((e) => evidence(e, fine))
    .sort((a, b) => rank[a.status] - rank[b.status] || length(b.edge) - length(a.edge))
  for (const item of scored) {
    if (
      existing.some((b) => overlapsStroke(item.edge, b)) ||
      hints.some((h) => overlapsStroke(item.edge, h.edge))
    ) {
      duplicates++
      continue
    }
    hints.push(item)
  }
  return { hints, duplicates }
}
