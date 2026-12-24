import type { Point, Segment } from "./geometry.ts"
import { EPS, contour, distance, edge, fail, fit, readSheets, type View } from "./registration-core.ts"
type RegisteredView = View & { auto: { outer: Segment[]; inner?: Segment[] } }
// 仅作相对一致性复核，不作为绝对精度结论。
const LIMIT = 1
function outerError(a: Point[], b: Point[]) {
  // 对所有循环起点、顺逆序求最小的最大角点偏差，不再对板形二次对齐。
  const n = a.length
  let best = Infinity
  for (let j = 0; j < n; j++)
    for (const dir of [1, -1]) {
      let max = 0
      for (let i = 0; i < n && max < best; i++) max = Math.max(max, distance(a[i], b[(n + j + i * dir) % n]))
      best = Math.min(max, best)
    }
  return best
}
function innerError(a: Segment[], b: Segment[]) {
  // 每条内线都必须有独立对应；有多个近邻时宁可报歧义，不重复使用同一条线。
  const used = new Set<number>()
  let max = 0
  for (const [x, y] of a) {
    let d = Infinity,
      index = -1,
      near = 0
    for (let i = 0; i < b.length; i++) {
      const [u, v] = b[i]
      const err = Math.min(Math.max(distance(x, u), distance(y, v)), Math.max(distance(x, v), distance(y, u)))
      if (err <= LIMIT + EPS && ++near > 1) return null
      if (err < d) {
        d = err
        index = i
      }
    }
    if (used.has(index)) return null
    used.add(index)
    max = Math.max(max, d)
  }
  return max
}
function compare(reference: RegisteredView, other: RegisteredView) {
  const a = readSheets(reference)
  if (!a.ok) return a
  const b = readSheets(other)
  if (!b.ok) return b
  if (a.format !== b.format) return fail("两图纸张规格不一致")
  const sharedRoles = [...a.map.keys()].filter((k) => b.map.has(k))
  if (!sharedRoles.length) return fail("无共享标定纸角色")
  const dst: Point[] = [],
    src: Point[] = []
  for (const role of sharedRoles) {
    const ref = a.map.get(role)!,
      obs = b.map.get(role)!
    if (ref.ids.filter((id) => obs.ids.includes(id)).length < 2)
      return fail("共享纸缺少两个共同有效角标：" + role)
    dst.push(...ref.q)
    src.push(...obs.q)
  }
  const result = fit(src, dst)
  if (!result) return fail("纸张约束退化")
  const { project, ...metrics } = result
  const detail: typeof metrics & {
    sharedRoles: string[]
    limitMm: number
    identityConfirmed: false
    outerMaxMm?: number
    innerMaxMm?: number | null
    maxMm?: number
  } = { sharedRoles, ...metrics, limitMm: LIMIT, identityConfirmed: false }
  if (!(metrics.sheetMaxMm <= LIMIT + EPS)) return fail("共享纸相对位置冲突，检查标靶是否移动", detail)
  const p = contour(reference.auto?.outer),
    q = contour(other.auto?.outer)
  if (!p || !q) return fail("需两幅完整且闭合的外框独立复核；仅标靶相同不足以确认样板", detail)
  if (p.length !== q.length) return fail("外框边数不同，需人工复核", detail)
  detail.outerMaxMm = outerError(p, q.map(project))
  if (!(detail.outerMaxMm <= LIMIT + EPS)) return fail("外框角点偏差超限，核对样板或标靶位置", detail)
  const x = reference.auto.inner ?? [],
    y = other.auto.inner ?? []
  if (
    !Array.isArray(x) ||
    !Array.isArray(y) ||
    x.length !== y.length ||
    x.length > 512 ||
    !x.every(edge) ||
    !y.every(edge)
  )
    return fail("内线数量、格式不一致或过于复杂", detail)
  detail.innerMaxMm = x.length
    ? innerError(
        x,
        y.map(([a, b]) => [project(a), project(b)]),
      )
    : null
  if (x.length && (detail.innerMaxMm === null || !(detail.innerMaxMm <= LIMIT + EPS)))
    return fail("内线对应有歧义或端点超限", detail)
  detail.maxMm = Math.max(detail.outerMaxMm, detail.innerMaxMm ?? 0, detail.sheetMaxMm)
  return {
    ...detail,
    ok: true as const,
    reason:
      (sharedRoles.length === 1 ? "单纸约束，纸角残差不独立；" : "") +
      "配准一致，仍需确认同一实物且标靶未移动；非绝对精度结论",
  }
}
export const PlateRegistration = Object.freeze({ compare })
;(function (root: typeof globalThis) {
  Object.assign(root, { PlateRegistration })
})(typeof window !== "undefined" ? window : globalThis)
