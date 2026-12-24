/* 对未叠加矢量的单图正射栅格做质量比较。分数仅用于排序，不是测量精度或置信概率。 */
import type { Point, Segment } from "./geometry.ts"
import type { FeatureImage } from "./features.ts"
export interface EdgeRow {
  index: number
  group?: number
  primary?: boolean
  excluded?: boolean
  sheets?: Point[][]
  snapshot?: { auto?: { outer?: Segment[]; modified?: boolean }; segments?: { outer?: unknown[] } }
  res?: {
    ok?: boolean
    mismatch_assessment?: { block_mm_output?: boolean }
    selfcal?: { mismatch_suspected?: boolean }
    paper?: { ambiguous?: boolean }
    printScale?: { approximate?: boolean }
  }
}
type Pose = { cos: number; sin: number; tx: number; ty: number; scale?: number }
export interface EdgeEvidence {
  edge: number
  score: number
  samples: number
  lengthMm: number
  support: number
  occlusion: number
  contrast: number
  gradientPx: number
  transitionMm: number
  sharpness: number
  clippedFraction: number
  points: Segment
}
export interface Measurement {
  index: number
  mmPerPx: number
  edges: (EdgeEvidence | null)[]
}
interface Hit {
  coverage: number
  maxMm: number
}
export interface Recommendation extends Hit {
  edge: number
  source: number
  sourceEdge: number
  gain: number
  before: EdgeEvidence
  after: EdgeEvidence
  reason: string
}

const point = (p: unknown): p is Point => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
const length = ([a, b]: Segment) => Math.hypot(b[0] - a[0], b[1] - a[1])
const edge = (e: unknown): e is Segment =>
  Array.isArray(e) && e.length === 2 && e.every(point) && length([e[0], e[1]]) > 1e-6
const outer = (r: EdgeRow): Segment[] => r?.snapshot?.auto?.outer || []
const reliable = (r: EdgeRow) =>
  !r.excluded &&
  r.res?.ok !== false &&
  !r.res?.mismatch_assessment?.block_mm_output &&
  !r.res?.selfcal?.mismatch_suspected &&
  !r.res?.paper?.ambiguous &&
  !r.res?.printScale?.approximate
function inside(x: number, y: number, poly: Point[]) {
  let hit = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [a, b] = poly[i],
      [c, d] = poly[j]
    if (b > y !== d > y && x < a + ((y - b) * (c - a)) / (d - b)) hit = !hit
  }
  return hit
}
function median(values: number[]) {
  if (!values.length) return 0
  values.sort((a, b) => a - b)
  const n = values.length
  return (values[(n - 1) >> 1] + values[n >> 1]) / 2
}
export function measure(m: FeatureImage, row: EdgeRow): Measurement {
  const { canvas, bounds, mmPerPx: k } = m || {}
  if (
    !canvas ||
    !Number.isFinite(k) ||
    k <= 0 ||
    !Number.isFinite(bounds?.minX) ||
    !Number.isFinite(bounds?.minY)
  )
    throw Error("缺少正射图或采样比例")
  const ctx = canvas.getContext("2d")
  if (!ctx) throw Error("正射图无法读取像素")
  const { width: w, height: h } = canvas,
    rgba = ctx.getImageData(0, 0, w, h).data
  const masks = (row.sheets || []).filter((p) => Array.isArray(p) && p.length >= 3 && p.every(point))
  // PlateMosaic 的 (0,0) 像素中心位于 bounds 起点 + 半个像素。不可见区不允许钳制到图边。
  function gray(x: number, y: number) {
    if (masks.some((p) => inside(x, y, p))) return NaN
    const u = (x - bounds.minX) / k - 0.5,
      v = (y - bounds.minY) / k - 0.5
    if (u < 0 || v < 0 || u >= w - 1 || v >= h - 1) return NaN
    const X = Math.floor(u),
      Y = Math.floor(v),
      i = (Y * w + X) * 4,
      fx = u - X,
      fy = v - Y
    const lum = (j: number) =>
      rgba[j + 3] < 248 ? NaN : 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]
    return (
      (1 - fy) * ((1 - fx) * lum(i) + fx * lum(i + 4)) +
      fy * ((1 - fx) * lum(i + 4 * w) + fx * lum(i + 4 * w + 4))
    )
  }
  // 单侧最少覆盖 5 mm，避免细采样在过渡坡面内部截断；同时限定最大读取开销。
  const radius = Math.min(48, Math.max(5, Math.ceil(5 / k)))
  // 每条法线共用同一个剖面缓冲，避免重复申请与回收短数组。
  const profile = new Float64Array(2 * radius + 1)
  const edges = outer(row).map((e, index): EdgeEvidence | null => {
    if (!edge(e)) return null
    const [a, b] = e,
      L = length(e),
      u = (b[0] - a[0]) / L,
      v = (b[1] - a[1]) / L
    const n = Math.min(512, Math.floor((L / k) * 0.8)),
      widths = [],
      gains = [],
      contrast = []
    let invalid = 0,
      pos = 0,
      neg = 0,
      clipped = 0
    for (let i = 0; i < n; i++) {
      const t = L * (0.05 + (0.9 * (i + 0.5)) / n),
        x = a[0] + u * t,
        y = a[1] + v * t
      for (let j = -radius; j <= radius; j++) profile[j + radius] = gray(x - v * j * k, y + u * j * k)
      if (!profile.every(Number.isFinite)) {
        invalid++
        continue
      }
      const left = (profile[0] + profile[1]) / 2,
        right = (profile[2 * radius - 1] + profile[2 * radius]) / 2
      if (left >= 251 || right >= 251 || left < 4 || right < 4) clipped++
      const delta = right - left,
        amp = Math.abs(delta)
      if (amp < 14) continue
      let peak = 0,
        tv = 0
      for (let j = 1; j < profile.length; j++) {
        const d = profile[j] - profile[j - 1]
        tv += Math.abs(d)
        if (j >= radius - 1 && j <= radius + 2) peak = Math.max(peak, d * Math.sign(delta))
      }
      // 同一法向存在多个相反梯度时，很可能是文字、阴影或纹理。
      if (tv > amp * 1.65 || peak < Math.min(4, 6 * k) || peak < amp / (radius * 2.4)) continue
      if (delta > 0) pos++
      else neg++
      contrast.push(amp)
      gains.push(peak)
      widths.push(k * Math.max(1, amp / peak))
    }
    const support = Math.max(pos, neg) / (n || 1),
      occlusion = n ? invalid / n : 1,
      transitionMm = median(widths)
    const sharpness = transitionMm ? 1 / transitionMm : 0,
      contrastLevel = median(contrast)
    const score =
      100 *
      support *
      ((0.6 * sharpness) / (sharpness + 0.45) + 0.25 * Math.min(1, contrastLevel / 80) + 0.15) *
      (1 - (0.12 * clipped) / (n || 1))
    return {
      edge: index,
      score,
      samples: n,
      lengthMm: L,
      support,
      occlusion,
      contrast: contrastLevel,
      gradientPx: median(gains),
      transitionMm,
      sharpness,
      clippedFraction: clipped / (n || 1),
      points: [[...a], [...b]],
    }
  })
  return { index: row.index, mmPerPx: k, edges }
}
function match(target: Segment, source: Segment, limit: number): Hit | null {
  const [a, b] = target,
    L = length(target),
    u = (b[0] - a[0]) / L,
    v = (b[1] - a[1]) / L
  const coords = source
    .map(([x, y]) => [(x - a[0]) * u + (y - a[1]) * v, (y - a[1]) * u - (x - a[0]) * v])
    .sort((a, b) => a[0] - b[0])
  const [[x, y], [X, Y]] = coords,
    coverage = (Math.min(X, L) - Math.max(0, x)) / L
  if (coverage < 0.5 || X - x < 1e-6 || Math.abs(Y - y) > 0.035 * (X - x)) return null
  const slope = (Y - y) / (X - x)
  const maxMm = Math.max(Math.abs(y), Math.abs(Y), Math.abs(y - x * slope), Math.abs(y + (L - x) * slope))
  return maxMm <= limit ? { coverage, maxMm } : null
}
function evidence(row: EdgeRow, i: number, record: Measurement | undefined) {
  const item = record?.edges?.[i],
    e = outer(row)[i]
  if (record?.index !== row.index || !item || item.samples < 16 || !edge(e) || !edge(item.points)) return null
  if (!e.every((p, j) => p.every((x, k) => x === item.points[j][k]))) return null
  return item
}
export function recommend(
  rows: EdgeRow[],
  measurements: Record<number, Measurement>,
  transforms: Record<number, Pose>,
  { tolerance = 2 }: { tolerance?: number } = {},
): Recommendation[] {
  if (!Array.isArray(rows) || !Number.isFinite(tolerance) || tolerance <= 0) return []
  const active = rows.filter((r) => r && !r.excluded),
    main = active.find((r) => r.primary)
  if (
    !main ||
    !reliable(main) ||
    active.filter((r) => r.primary).length !== 1 ||
    new Set(active.map((r) => r.index)).size !== active.length
  )
    return []
  const lines = outer(main),
    best = new Map<number, Recommendation>(),
    limit = Math.min(1, tolerance)
  if (
    main.snapshot?.auto?.modified ||
    main.snapshot?.segments?.outer?.length ||
    lines.length < 3 ||
    !lines.every(edge)
  )
    return []
  if (lines.some((e, i) => length([e[1], lines[(i + 1) % lines.length][0]]) > 0.001)) return []
  for (const row of active) {
    const T = transforms?.[row.index]
    if (row === main || !reliable(row) || row.group !== main.group || !T || row.snapshot?.auto?.modified)
      continue
    const { cos: c, sin: s, tx, ty } = T
    if (
      ![c, s, tx, ty].every(Number.isFinite) ||
      Math.abs(Math.hypot(c, s) - 1) > 1e-6 ||
      (T.scale ?? 1) !== 1
    )
      continue
    const options = new Map<number, Recommendation | null>()
    outer(row).forEach((e, sourceEdge) => {
      const candidate = evidence(row, sourceEdge, measurements?.[row.index])
      if (!candidate || candidate.support < 0.78 || candidate.occlusion > 0.16 || candidate.score < 42) return
      const move = ([x, y]: Point): Point => [c * x - s * y + tx, s * x + c * y + ty]
      const aligned: Segment = [move(e[0]), move(e[1])]
      const possible = lines
        .map((target, i) => ({ i, hit: match(target, aligned, limit) }))
        .filter((o): o is { i: number; hit: Hit } => o.hit !== null)
      if (possible.length !== 1) return
      const { i, hit } = possible[0],
        base = evidence(main, i, measurements?.[main.index])
      if (!base || candidate.score - base.score < 10 || candidate.score < base.score * 1.17) return
      if (candidate.sharpness < base.sharpness * 1.18 && candidate.support < base.support + 0.2) return
      if (options.has(i)) {
        options.set(i, null)
        return
      }
      const gain = candidate.score - base.score,
        percent = (n: number) => Math.round(100 * n) + "%"
      options.set(i, {
        edge: i,
        source: row.index,
        sourceEdge,
        gain,
        ...hit,
        before: base,
        after: candidate,
        reason: `边缘评分 ${base.score.toFixed(1)} → ${candidate.score.toFixed(1)}；支撑 ${percent(base.support)} → ${percent(candidate.support)}；覆盖 ${percent(hit.coverage)}；最大法向差 ${hit.maxMm.toFixed(2)} mm`,
      })
    })
    for (const [i, pick] of options)
      if (pick && pick.gain > (best.get(i)?.gain ?? -Infinity)) best.set(i, pick)
  }
  return [...best.values()].sort((a, b) => a.edge - b.edge)
}
export const PlateEdges = Object.freeze({ measure, recommend })
;(function (root) {
  root.PlateEdges = PlateEdges
})(globalThis)
