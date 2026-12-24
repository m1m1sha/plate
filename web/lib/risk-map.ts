import type { Drawing, XY } from "./uncertainty.ts"
type View = Drawing & {
  hull?: XY[]
  imgW?: number
  imgH?: number
  exporting?: boolean
  compare?: boolean
  cropOnly?: boolean
  crop?: [number, number, number, number] | null
}
interface Run {
  x: number
  y: number
  right: number
  bottom: number
  level: number
}
type Cell = { p: XY; level: number; score: number; reason: string }
interface RiskMap {
  key: string
  poly: XY[]
  runs: Run[]
  assess: (p: XY) => Cell
  worst: Cell
  left: number
  top: number
  width: number
  height: number
}
// 平面覆盖与投影采样的相对风险，不是尺寸误差或达标判据。
export const PlateRiskMap = (function () {
  "use strict"
  const cache = new WeakMap<View, RiskMap>()
  const colors = [
    "rgba(13,148,136,.15)",
    "rgba(234,159,12,.26)",
    "rgba(220,38,38,.32)",
    "rgba(71,85,105,.34)",
  ]
  const valid = (p: unknown): p is XY => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
  const dist = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1])
  function area(p: XY[]) {
    return (
      p.reduce((sum, a, i) => {
        const b = p[(i + 1) % p.length]
        return sum + a[0] * b[1] - a[1] * b[0]
      }, 0) / 2
    )
  }
  function boundary(wb: View) {
    // 最近闭合的手绘外框优先。断开的边数组不能补成一个假的闭合区。
    const manual = wb.segments?.outer || []
    for (let i = manual.length - 1; i >= 0; i--) {
      const { closed, points } = manual[i]
      if (closed && points?.length >= 3 && points.every(valid) && Math.abs(area(points)) > 1e-6) return points
    }
    const edges = wb.auto?.outer || []
    if (edges.length < 3 || !edges.every((e) => e?.length === 2 && e.every(valid))) return null
    if (edges.some((e, i) => dist(e[1], edges[(i + 1) % edges.length][0]) > 0.001)) return null
    const poly = edges.map((e) => e[0])
    return Math.abs(area(poly)) > 1e-6 ? poly : null
  }
  // 返回点到多边形的外部距离，内部及边界为零。
  function outside(p: XY, poly: XY[]) {
    let inside = false,
      min = Infinity
    const [x, y] = p
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [ax, ay] = poly[j],
        [bx, by] = poly[i],
        dx = bx - ax,
        dy = by - ay
      if (ay > y !== by > y && x < ax + (dx * (y - ay)) / dy) inside = !inside
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
      min = Math.min(min, Math.hypot(x - ax - t * dx, y - ay - t * dy))
    }
    return inside || min < 1e-6 ? 0 : min
  }
  function project(wb: View, x: number, y: number): XY | null {
    if (!wb.H) return null
    const [a, b, c] = wb.H,
      z = c[0] * x + c[1] * y + c[2]
    if (!(z > 1e-9)) return null
    let u = (a[0] * x + a[1] * y + a[2]) / z,
      v = (b[0] * x + b[1] * y + b[2]) / z
    if (wb.cam && wb.dist) {
      const { fx, fy, cx, cy } = wb.cam,
        { k1 = 0, k2 = 0, p1 = 0, p2 = 0 } = wb.dist
      const X = (u - cx) / fx,
        Y = (v - cy) / fy,
        r = X * X + Y * Y,
        s = 1 + k1 * r + k2 * r * r
      u = cx + fx * (X * s + 2 * p1 * X * Y + p2 * (r + 2 * X * X))
      v = cy + fy * (Y * s + p1 * (r + 2 * Y * Y) + 2 * p2 * X * Y)
    }
    return Number.isFinite(u) && Number.isFinite(v) ? [u, v] : null
  }
  // 以 1 mm 对称差分估计投影雅可比，取采样最弱方向的 px/mm。
  function density(wb: View, [x, y]: XY) {
    const center = project(wb, x, y)
    if (
      !center ||
      (wb.imgW && (center[0] < 0 || center[0] >= wb.imgW)) ||
      (wb.imgH && (center[1] < 0 || center[1] >= wb.imgH))
    )
      return 0
    const l = project(wb, x - 0.5, y),
      r = project(wb, x + 0.5, y),
      t = project(wb, x, y - 0.5),
      b = project(wb, x, y + 0.5)
    if (!l || !r || !t || !b) return 0
    const a = r[0] - l[0],
      c = r[1] - l[1],
      d = b[0] - t[0],
      e = b[1] - t[1]
    const max = (Math.hypot(a + e, c - d) + Math.hypot(a - e, c + d)) / 2
    const min = Math.abs(a * e - c * d) / max
    return Number.isFinite(min) && min > 1e-8 ? min : 0
  }
  function analyze(wb: View): RiskMap | { error: string } {
    const poly = boundary(wb),
      hull = wb.hull
    if (!poly) return { error: "请先识别或绘制闭合模板外框。" }
    if (!Array.isArray(hull) || hull.length < 3 || !hull.every(valid) || !(Math.abs(area(hull)) > 1e-6))
      return { error: "标靶覆盖未知，请补拍清晰完整的标靶。" }
    if (
      !Array.isArray(wb.H) ||
      wb.H.length !== 3 ||
      !wb.H.every((a) => a?.length === 3 && a.every(Number.isFinite))
    )
      return { error: "投影无效，请重新定标。" }
    const key = JSON.stringify([poly, hull, wb.H, wb.cam, wb.dist, wb.imgW, wb.imgH])
    const previous = cache.get(wb)
    if (previous?.key === key) return previous
    const base = Math.sqrt(Math.abs(area(hull)))
    const centers = hull
      .map((p) => density(wb, p))
      .filter(Boolean)
      .sort((a, b) => a - b)
    if (!centers.length) return { error: "无法计算标靶采样尺度，请核对投影。" }
    const ref = centers[Math.floor(centers.length / 2)]
    const assess = (p: XY): Cell => {
      const scale = density(wb, p)
      if (!scale) return { p, level: 3, score: Infinity, reason: "投影无效或在原图之外" }
      const gap = outside(p, hull),
        ratio = scale / ref
      // 以等面积标靶凸包边长归一化；仅为采集优先级，不外推毫米误差。
      const score = gap / base + Math.max(0, 1 / ratio - 1)
      const level = score >= 1 ? 2 : gap > 0 || ratio < 0.8 ? 1 : 0
      const reason =
        (gap ? "标靶覆盖外，外推距离约 " + Math.round(gap) + " mm" : "标靶覆盖内") +
        "；弱向采样 " +
        scale.toFixed(2) +
        " px/mm" +
        (ratio < 0.8 ? "，低于标靶参考值的 80%" : "")
      return { p, score, level, reason }
    }
    const xs = poly.map((p) => p[0]),
      ys = poly.map((p) => p[1])
    const left = Math.min(...xs),
      top = Math.min(...ys),
      width = Math.max(...xs) - left,
      height = Math.max(...ys) - top
    const nx = Math.max(1, Math.ceil((64 * width) / Math.max(width, height)))
    const ny = Math.max(1, Math.ceil((64 * height) / Math.max(width, height)))
    const runs: Run[] = []
    let worst = assess(poly[0])
    const sample = (p: XY) => {
      const v = assess(p)
      if (v.score > worst.score && !outside(p, poly)) worst = v
      return v.level
    }
    poly.forEach(sample)
    for (let j = 0; j < ny; j++) {
      const y = top + (j * height) / ny
      let run: Run | undefined
      for (let i = 0; i < nx; i++) {
        const x = left + (i * width) / nx
        const level = sample([x + width / nx / 2, y + height / ny / 2])
        if (!run || run.level !== level) {
          run = { x, y, right: x, level, bottom: top + ((j + 1) * height) / ny }
          runs.push(run)
        }
        run.right = left + ((i + 1) * width) / nx
      }
    }
    const result = { key, poly, assess, runs, worst, left, top, width, height }
    cache.set(wb, result)
    return result
  }
  function describe(wb: View, point?: XY | null) {
    const m = analyze(wb)
    if ("error" in m) return m.error
    if (point != null && (!valid(point) || outside(point, m.poly))) return "光标位于模板外。"
    const v = point ? m.assess(point) : m.worst
    const label = ["相对风险低", "需复核", "相对风险高", "无法评估"][v.level]
    if (point) return label + " · " + v.reason + "。仅反映采样与外推风险。"
    if (!v.level) return "模板采样区未见明显外推风险，请用独立实测尺寸复核。"
    const x = (v.p[0] - m.left) / m.width,
      y = (v.p[1] - m.top) / m.height
    const where = (x < 0.33 ? "左" : x > 0.67 ? "右" : "中") + (y < 0.33 ? "上" : y > 0.67 ? "下" : "部")
    return label + " · " + v.reason + "。优先补拍模板" + where + "（未旋转视图），保留共面标靶和重叠区。"
  }
  function draw(ctx: CanvasRenderingContext2D, wb: View, toScreen: (point: XY) => XY) {
    if (wb.exporting || wb.compare) return
    const m = analyze(wb)
    if ("error" in m) return
    function path(poly: XY[]) {
      ctx.beginPath()
      poly.forEach((p, i) => {
        const [x, y] = toScreen(p)
        if (i) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
      })
      ctx.closePath()
    }
    const box = (x: number, y: number, r: number, b: number): XY[] => [
      [x, y],
      [r, y],
      [r, b],
      [x, b],
    ]
    ctx.save()
    try {
      path(m.poly)
      ctx.clip("evenodd")
      if (wb.cropOnly && wb.crop) {
        path(box(...wb.crop))
        ctx.clip()
      }
      for (const { x, y, right, bottom, level } of m.runs) {
        ctx.fillStyle = colors[level]
        path(box(x, y, right, bottom))
        ctx.fill()
      }
    } finally {
      ctx.beginPath()
      ctx.restore()
    }
  }
  return Object.freeze({ draw, describe })
})()
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateRiskMap })
