/* 自然特征只作同名点建议；毫米坐标的二维刚性匹配，不估计缩放、镜像或透视。 */
import type { Point, Segment as Edge } from "./geometry.ts"
type Polygon = Point[]
type Drawing = { segments?: { outer?: { closed?: boolean; points: Polygon }[] }; auto?: { outer?: Edge[] } }
export type FeatureRow = Drawing & { snapshot?: Drawing; index?: number; sheets?: Polygon[] }
export interface FeatureImage {
  canvas: {
    width: number
    height: number
    getContext(
      type: "2d",
    ): { getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray } } | null
  }
  bounds: { minX: number; minY: number }
  mmPerPx: number
}
interface KeyPoint {
  p: Point
  vec: Int8Array
  angle: number
}
export interface Features {
  points: KeyPoint[]
  mmPerPx: number
  index?: number
  maskedBoard: boolean
}
interface Rank {
  i: number
  d: number
  next: number
}
interface Candidate {
  a: Point
  b: Point
  d: number
  cos: number
  sin: number
  sep?: number
}
interface Transform {
  cos: number
  sin: number
  tx: number
  ty: number
}
export type FeatureMatch =
  | { ok: false; reason: string; pairs: [] }
  | {
      ok: true
      reason: string
      pairs: Edge[]
      transform: Transform
      maxMm: number
      rmsMm: number
      inliers: number
    }

const LIMIT = 720,
  R = 13,
  MIN = 6
const point = (p: unknown): p is Point => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
const dist = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])
const valid = (p: unknown): p is Polygon => Array.isArray(p) && p.length >= 3 && p.every(point)
const fail = (reason: string): FeatureMatch => ({ ok: false, pairs: [], reason })
function board(row: FeatureRow): Polygon | null {
  const snap = row.snapshot || row
  const loops = (snap.segments?.outer || []).filter((s) => s.closed && valid(s.points))
  if (loops.length) return loops[loops.length - 1].points
  const lines = snap.auto?.outer || []
  if (
    lines.length >= 3 &&
    lines.every(
      (e, i) =>
        point(e?.[0]) &&
        point(e[1]) &&
        point(lines[(i + 1) % lines.length]?.[0]) &&
        dist(e[1], lines[(i + 1) % lines.length][0]) < 0.01,
    )
  )
    return lines.map((e) => e[0])
  return null
}
// 扫描线填充，像素中心是 (i+.5,j+.5)。后续用积分图排除跨越遮挡的整个描述窗口。
function fill(mask: Uint8Array, w: number, h: number, poly: Polygon, value: number) {
  const xs: number[] = []
  for (let y = 0; y < h; y++) {
    xs.length = 0
    const t = y + 0.5
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [x1, y1] = poly[j],
        [x2, y2] = poly[i]
      if (y1 > t !== y2 > t) xs.push(x1 + ((t - y1) * (x2 - x1)) / (y2 - y1))
    }
    xs.sort((a, b) => a - b)
    for (let i = 1; i < xs.length; i += 2) {
      const lo = Math.max(0, Math.ceil(xs[i - 1] - 0.5)),
        hi = Math.min(w, Math.ceil(xs[i] - 0.5))
      if (hi > lo) mask.fill(value, y * w + lo, y * w + hi)
    }
  }
}
const ring = Array.from({ length: 80 }, (_, i) => {
  const r = 2 + 2 * Math.floor(i / 16),
    angle = ((i % 16) * Math.PI) / 8
  return [r * Math.cos(angle), r * Math.sin(angle)]
})
function descriptor(g: Uint8Array, w: number, x: number, y: number, angle: number) {
  const c = Math.cos(angle),
    s = Math.sin(angle),
    raw = new Float32Array(ring.length)
  let sum = 0,
    sq = 0
  for (let j = 0; j < ring.length; j++) {
    const [u, v] = ring[j],
      px = x + c * u - s * v,
      py = y + s * u + c * v
    const i = Math.floor(px),
      k = Math.floor(py),
      a = px - i,
      b = py - k,
      t = k * w + i
    const z = (1 - b) * ((1 - a) * g[t] + a * g[t + 1]) + b * ((1 - a) * g[t + w] + a * g[t + w + 1])
    raw[j] = z
    sum += z
    sq += z * z
  }
  const mean = sum / raw.length,
    sd = Math.sqrt(Math.max(0, sq / raw.length - mean * mean))
  if (!(sd >= 5)) return null
  const vec = new Int8Array(raw.length)
  for (let i = 0; i < vec.length; i++)
    vec[i] = Math.max(-127, Math.min(127, Math.round(((raw[i] - mean) * 32) / sd)))
  return vec
}
export function extract(m: FeatureImage, row: FeatureRow = {}): Features {
  const { canvas, bounds, mmPerPx: k } = m || {},
    w = canvas?.width,
    h = canvas?.height
  if (
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    !Number.isFinite(k) ||
    k <= 0 ||
    !Number.isFinite(bounds?.minX) ||
    !Number.isFinite(bounds.minY) ||
    w * h > 8500000
  )
    throw Error("无效摊平图或像素数超限")
  const points: KeyPoint[] = [],
    poly = board(row),
    out = { points, mmPerPx: k, index: row.index, maskedBoard: !!poly }
  if (w < 2 * R + 1 || h < 2 * R + 1) return out
  const pixel = ([x, y]: Point): Point => [(x - bounds.minX) / k, (y - bounds.minY) / k]
  const n = w * h,
    mask = new Uint8Array(n)
  if (poly) fill(mask, w, h, poly.map(pixel), 1)
  else mask.fill(1)
  for (const sheet of row.sheets || []) {
    if (!valid(sheet)) throw Error("标靶屏蔽坐标无效")
    fill(mask, w, h, sheet.map(pixel), 0)
  }
  const ctx = canvas.getContext("2d")
  if (!ctx) throw Error("正射图无法读取像素")
  const rgba = ctx.getImageData(0, 0, w, h).data
  const src = new Uint8Array(n),
    gray = new Uint8Array(n),
    score = new Float32Array(n),
    stride = w + 1
  const sums = new Uint32Array(stride * (h + 1))
  for (let y = 0; y < h; y++) {
    let count = 0
    for (let x = 0; x < w; x++) {
      const t = y * w + x,
        a = 4 * t,
        j = (y + 1) * stride + x + 1
      src[t] = (77 * rgba[a] + 150 * rgba[a + 1] + 29 * rgba[a + 2]) >> 8
      if (!mask[t] || rgba[a + 3] < 250) count++
      sums[j] = count + sums[j - stride]
    }
  }
  for (let i = w + 1; i < n - w - 1; i++)
    gray[i] =
      (src[i] * 4 +
        2 * (src[i - 1] + src[i + 1] + src[i - w] + src[i + w]) +
        src[i - w - 1] +
        src[i - w + 1] +
        src[i + w - 1] +
        src[i + w + 1] +
        8) >>
      4
  const size = 2 * R + 1,
    dy = size * stride
  for (let y = R; y < h - R; y++)
    for (let x = R; x < w - R; x++) {
      const j = (y - R) * stride + x - R
      if (sums[j + dy + size] + sums[j] !== sums[j + size] + sums[j + dy]) continue
      const t = y * w + x
      let a = 0,
        b = 0,
        c = 0
      for (let u = -1; u <= 1; u++)
        for (let v = t + u * w - 1; v <= t + u * w + 1; v++) {
          const gx = gray[v + 1] - gray[v - 1],
            gy = gray[v + w] - gray[v - w]
          a += gx * gx
          b += gx * gy
          c += gy * gy
        }
      score[t] = (a + c - Math.sqrt((a - c) ** 2 + 4 * b * b)) / 2
    }
  const pool = []
  for (let y = R; y < h - R; y++)
    for (let x = R; x < w - R; x++) {
      const i = y * w + x,
        v = score[i]
      if (v < 700) continue
      let peak = true
      for (let r = -2; r <= 2 && peak; r++)
        for (let t = i + r * w - 2; t <= i + r * w + 2; t++) {
          if (score[t] > v || (score[t] === v && t < i)) {
            peak = false
            break
          }
        }
      if (peak) pool.push(i)
    }
  pool.sort((i, j) => score[j] - score[i])
  // 分区限额，防止单一高纹理小块垄断候选。
  const bins = new Uint8Array(16 * 16)
  mask.fill(0)
  for (const i of pool) {
    if (mask[i]) continue
    const x = i % w,
      y = (i - x) / w,
      cell = Math.floor((x * 16) / w) + 16 * Math.floor((y * 16) / h)
    if (bins[cell] >= 12) continue
    let mx = 0,
      my = 0
    for (let a = -8; a <= 8; a++)
      for (let b = -8; b <= 8; b++)
        if (a * a + b * b <= 64) {
          const z = gray[i + a * w + b]
          mx += b * z
          my += a * z
        }
    const angle = Math.atan2(my, mx),
      vec = descriptor(gray, w, x, y, angle)
    if (!vec) continue
    points.push({ p: [bounds.minX + (x + 0.5) * k, bounds.minY + (y + 0.5) * k], vec, angle })
    bins[cell]++
    for (let a = -5; a <= 5; a++) mask.fill(1, i + a * w - 5, i + a * w + 6)
    if (points.length >= LIMIT) break
  }
  return out
}
function mutual(a: KeyPoint[], b: KeyPoint[]) {
  const ranks = (pts: KeyPoint[]) => pts.map(() => ({ i: -1, d: Infinity, next: Infinity }))
  const ra = ranks(a),
    rb = ranks(b)
  function update(r: Rank, i: number, d: number) {
    if (d < r.d) {
      r.next = r.d
      r.d = d
      r.i = i
    } else if (d < r.next) r.next = d
  }
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < b.length; j++) {
      const x = a[i].vec,
        y = b[j].vec,
        cap = Math.max(ra[i].next, rb[j].next)
      let d = 0
      for (let k = 0; k < 80; k++) {
        d += (x[k] - y[k]) ** 2
        if (d >= cap) break
      }
      if (d < cap) {
        update(ra[i], j, d)
        update(rb[j], i, d)
      }
    }
  const unique = (r: Rank) => r.d < 0.62 * r.next && r.d < 68000
  const pairs: Candidate[] = []
  ra.forEach((r, i) => {
    if (unique(r) && rb[r.i].i === i && unique(rb[r.i]))
      pairs.push({
        a: a[i].p,
        b: b[r.i].p,
        d: r.d,
        cos: Math.cos(b[r.i].angle - a[i].angle),
        sin: Math.sin(b[r.i].angle - a[i].angle),
      })
  })
  return pairs.sort((x, y) => x.d - y.d)
}
function fit(rows: Candidate[]): Transform | null {
  let x = 0,
    y = 0,
    u = 0,
    v = 0
  for (const { a, b } of rows) {
    x += a[0]
    y += a[1]
    u += b[0]
    v += b[1]
  }
  x /= rows.length
  y /= rows.length
  u /= rows.length
  v /= rows.length
  let dot = 0,
    cross = 0
  for (const { a, b } of rows) {
    dot += (a[0] - x) * (b[0] - u) + (a[1] - y) * (b[1] - v)
    cross += (a[0] - x) * (b[1] - v) - (a[1] - y) * (b[0] - u)
  }
  const norm = Math.hypot(dot, cross)
  if (!(norm > 1e-10)) return null
  const cos = dot / norm,
    sin = cross / norm
  return { cos, sin, tx: u - cos * x + sin * y, ty: v - sin * x - cos * y }
}
function err(t: Transform, { a: [x, y], b: [u, v] }: Candidate) {
  return (t.cos * x - t.sin * y + t.tx - u) ** 2 + (t.sin * x + t.cos * y + t.ty - v) ** 2
}
export function match(
  A: Features,
  B: Features,
  { tolerance = 1 }: { tolerance?: number } = {},
): FeatureMatch {
  if (!(Number.isFinite(tolerance) && tolerance > 0)) return fail("无效匹配容差")
  if (
    ![A, B].every(
      (f) => Array.isArray(f?.points) && f.points.length >= MIN && f.points.length <= LIMIT && f.mmPerPx > 0,
    )
  )
    return fail("有效角点不足，建议增加重叠或手动配准")
  const pairs = mutual(A.points, B.points),
    pixel = Math.max(A.mmPerPx, B.mmPerPx)
  if (pairs.length < MIN) return fail("纹理重复或双向唯一匹配不足")
  const limit = Math.min(tolerance, 3 * pixel),
    limit2 = limit * limit
  let best: Candidate[] = [],
    error = Infinity
  function inliers(t: Transform) {
    return pairs.filter((q) => err(t, q) <= limit2 && q.cos * t.cos + q.sin * t.sin > 0.85)
  }
  const count = Math.min(90, pairs.length)
  for (let i = 0; i < count; i++)
    for (let j = i + 1; j < count; j++) {
      const p = pairs[i],
        q = pairs[j],
        L = dist(p.a, q.a)
      if (L < 16 * pixel || Math.abs(L - dist(p.b, q.b)) > 2 * limit) continue
      const t = fit([p, q])
      if (!t) continue
      const set = inliers(t)
      if (set.length < best.length) continue
      const cost = set.reduce((s, z) => s + err(t, z), 0)
      if (set.length > best.length || cost < error) {
        best = set
        error = cost
      }
    }
  const need = Math.max(MIN, Math.ceil(0.55 * pairs.length))
  for (let iter = 0; iter < 5 && best.length >= need; iter++) {
    const t = fit(best)
    if (!t) return fail("配准退化")
    const next = best.filter((q) => err(t, q) <= limit2)
    if (next.length === best.length) break
    best = next
  }
  if (best.length < need) return fail("跨图刚性一致性不足，检查比例或重复图案")
  // 选取覆盖面大的控制点，避免挤在一条线或同一角落；限制下游点对数量。
  const chosen = [best[0]],
    remaining = best.slice(1)
  while (remaining.length && chosen.length < 64) {
    let k = 0,
      d = -1
    remaining.forEach((p, i) => {
      const last = chosen[chosen.length - 1]
      p.sep = Math.min(p.sep ?? Infinity, dist(last.a, p.a))
      if (p.sep > d) {
        k = i
        d = p.sep
      }
    })
    chosen.push(remaining.splice(k, 1)[0])
  }
  const [p, q] = chosen.map((v) => v.a),
    length = dist(p, q)
  const width = Math.max(
    ...chosen.map(
      ({ a }) => Math.abs((q[0] - p[0]) * (a[1] - p[1]) - (q[1] - p[1]) * (a[0] - p[0])) / length,
    ),
  )
  if (!(length >= 24 * pixel && width >= 10 * pixel)) return fail("匹配点过于集中或近共线")
  const transform = fit(chosen)
  if (!transform) return fail("匹配退化")
  const errors = chosen.map((q) => err(transform, q)),
    maxMm = Math.sqrt(Math.max(...errors))
  if (maxMm > limit + 1e-8) return fail("控制点最大偏差超限")
  return {
    ok: true,
    pairs: chosen.map((q): Edge => [[...q.a], [...q.b]]),
    transform,
    maxMm,
    rmsMm: Math.sqrt(errors.reduce((s, n) => s + n, 0) / errors.length),
    inliers: best.length,
    reason: `自然特征 ${chosen.length} 对 · 最大配准偏差 ${maxMm.toFixed(3)} mm，需核对同一样板`,
  }
}
export const PlateFeatures = Object.freeze({ extract, match })
;(function (root) {
  root.PlateFeatures = PlateFeatures
})(globalThis)
