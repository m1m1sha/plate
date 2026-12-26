import type { Point, Segment } from "./geometry.ts"
import type { Fine } from "./stroke-suggestions.ts"
const median = (a: number[]) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)]
// 候选专用：只在两侧与两端都有清晰边界时返回新的毫米坐标。
export function refineStroke(edge: Segment, r: Fine, capGuard: boolean | "local" = true) {
  const original = structuredClone(edge),
    reject = (reason: string) => ({ original, edge: structuredClone(original), reason })
  const [[x, y], [X, Y]] = edge,
    m = r.mmPerPx,
    L = Math.hypot(X - x, Y - y) / m
  if (!(m > 0 && Number.isFinite(L) && L >= 32)) return reject("short")
  const u = (X - x) / (L * m),
    v = (Y - y) / (L * m),
    ox = (x - r.origin[0]) / m - 0.5,
    oy = (y - r.origin[1]) / m - 0.5
  const at = (t: number, d: number): Point => [ox + u * t - v * d, oy + v * t + u * d]
  const gray = (t: number, d: number) => {
    const [a, b] = at(t, d),
      i = Math.floor(a),
      j = Math.floor(b)
    if (i < 0 || j < 0 || i + 1 >= r.w || j + 1 >= r.h) return NaN
    const k = j * r.w + i,
      fx = a - i,
      fy = b - j
    for (const n of [k, k + 1, k + r.w, k + r.w + 1]) if (!r.valid[n] || r.skip[n]) return NaN
    const g = r.gray
    return (1 - fy) * (g[k] * (1 - fx) + g[k + 1] * fx) + fy * (g[k + r.w] * (1 - fx) + g[k + r.w + 1] * fx)
  }
  const sections: { t: number; d: number; width: number; cut: number }[] = []
  for (let j = 0; j < 41; j++) {
    const t = L * (0.1 + (0.8 * j) / 40),
      a = gray(t, -9),
      b = gray(t, 9),
      ink = Math.min(gray(t, -1), gray(t, 0), gray(t, 1))
    if (!(Math.min(a, b) - ink >= 48 && Math.abs(a - b) < 32)) continue
    const cut = (ink + (a + b) / 2) / 2
    const cross = (sign: number) => {
      let prev = gray(t, 0)
      if (!(prev < cut)) return NaN
      for (let s = 1; s <= 9; s++) {
        const next = gray(t, sign * s)
        if (next >= cut) return sign * (s - 1 + (cut - prev) / (next - prev))
        prev = next
      }
      return NaN
    }
    const left = cross(-1),
      right = cross(1),
      width = right - left
    if (width >= 2 && width <= 14) sections.push({ t, d: (right + left) / 2, width, cut })
  }
  if (sections.length < 32) return reject("contrast")
  const width = median(sections.map((s) => s.width)),
    cut = median(sections.map((s) => s.cut))
  const valid = sections.filter((s) => Math.abs(s.width - width) < 1.25)
  if (valid.length < 30) return reject("width")
  const mean = (fn: (s: (typeof valid)[number]) => number) =>
    valid.reduce((sum, s) => sum + fn(s), 0) / valid.length
  const mt = mean((s) => s.t),
    md = mean((s) => s.d)
  const slope = mean((s) => (s.t - mt) * (s.d - md)) / mean((s) => (s.t - mt) ** 2)
  const center = (t: number) => md + (t - mt) * slope
  if (Math.abs(slope) > 0.04 || mean((s) => (s.d - center(s.t)) ** 2) > 0.16) return reject("fit")
  let curved = false
  const end = (base: number, sign: number): Point | null => {
    const hits: number[] = [],
      local: number[] = [],
      spread: number[] = []
    for (const offset of [-0.36, -0.18, 0, 0.18, 0.36]) {
      const sample = (s: number) => {
        const t = base + sign * s
        return gray(t, center(t) + offset * width)
      }
      let prev = sample(-8),
        hit = NaN
      if (!(prev < cut)) return null
      for (let s = -7.5; s <= 8; s += 0.5) {
        const z = sample(s)
        if (!Number.isFinite(z)) return null
        if (prev < cut && z >= cut) {
          if (Number.isFinite(hit) || z - prev < 6) return null
          hit = s - 0.5 + (0.5 * (cut - prev)) / (z - prev)
        }
        prev = z
      }
      // 穿越半灰度还不够：两像素范围内必须有足够的局部阶跃。
      if (
        !Number.isFinite(hit) ||
        prev <= cut ||
        Math.abs(hit) > 7 ||
        !(sample(hit + 1) - sample(hit - 1) >= 48)
      )
        return null
      hits.push(hit)
      if (capGuard === "local") {
        const dark = median([-6, -5, -4].map(sample)),
          light = median([4, 5, 6].map(sample)),
          range = light - dark
        const crossing = (ratio: number) => {
          const threshold = dark + ratio * range
          let prev = sample(-5)
          for (let j = -4.75; j <= 5; j += 0.25) {
            const next = sample(j)
            if (prev < threshold && next >= threshold)
              return j - 0.25 + (0.25 * (threshold - prev)) / (next - prev)
            prev = next
          }
          return NaN
        }
        local.push(range >= 60 ? crossing(0.5) : NaN)
        spread.push(crossing(0.8) - crossing(0.2))
      }
    }
    if (Math.max(...hits) - Math.min(...hits) > 0.85) return null
    // 五条截线均朝外为正；对称平均抵消端面斜率。圆头中心比 ±0.36 宽处突出约 0.153 倍线宽。
    const bulge = (hits[1] + 2 * hits[2] + hits[3]) / 4 - (hits[0] + hits[4]) / 2
    // 单侧缺口不等于弧形：中央还需同时领先左右两肩。
    const shoulders = hits[2] - Math.max(hits[0], hits[4])
    if (capGuard && shoulders > 0.2 && bulge > Math.max(0.3, 0.055 * width)) {
      // 只为模糊且局部半高等齐的平头复核；原始采样质量门槛不变。
      const flatBlur =
        capGuard === "local" &&
        spread.every((d) => d >= 1.6 && d <= 3.6) &&
        Math.max(...local) - Math.min(...local) < 0.24
      if (!flatBlur) {
        curved = true
        return null
      }
    }
    const t = base + sign * median(hits)
    if (Math.hypot(t - base, center(t)) * m > 2) return null
    const [px, py] = at(t, center(t))
    return [r.origin[0] + (px + 0.5) * m, r.origin[1] + (py + 0.5) * m]
  }
  const a = end(0, -1),
    b = end(L, 1)
  if (!a || !b) return reject(curved ? "cap" : "end")
  return { original, edge: [a, b] as Segment, reason: null }
}
