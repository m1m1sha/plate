import type { Point } from "./geometry.ts"
import { distance, point } from "./registration-core.ts"
import { reviewContext } from "./endpoint-context.ts"
type Inputs = Parameters<typeof reviewContext>
export type RegionAnchor = {
  id: string
  main: Point
  other: Point
  heldOut: boolean
  verified: boolean
  mainError: number
  otherError: number
}
type Evidence = {
  group: number
  revision: number
  from: string
  to: string
  anchors: RegionAnchor[]
  mainEndpointError: number
  otherEndpointError: number
}
const valid = (n: number) => Number.isFinite(n) && n >= 0
// 端点到参照物的距离不随刚体变换而变；在各自原始毫米系计算，不重复计入位姿误差。
function spread(p: Point, anchors: Point[]) {
  // 使用全局最长基线，同长时按坐标排序打破平局。
  const ordered = anchors.slice().sort(([a, b], [c, d]) => a - c || b - d)
  let span = 0,
    a = ordered[0],
    b = ordered[0]
  for (let i = 0; i < ordered.length; i++)
    for (let j = i + 1; j < ordered.length; j++) {
      const len = distance(ordered[i], ordered[j])
      if (len > span) {
        span = len
        a = ordered[i]
        b = ordered[j]
      }
    }
  if (
    span <= 1e-7 ||
    !ordered.some(
      (q) => Math.abs((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0])) > span * span * 0.05,
    )
  )
    return false
  const vectors = anchors.map((a) => {
    const l = distance(p, a)
    return l > 0 ? [(a[0] - p[0]) / l, (a[1] - p[1]) / l] : [0, 0]
  })
  return vectors.some(([x, y]) => vectors.some(([u, v]) => Math.abs(x * v - y * u) >= 0.5))
}
export function reviewAnchors(e: Evidence, ...args: Inputs) {
  const [main, other, reg, limit] = args
  if (
    e.group !== reg.group ||
    e.revision !== reg.revision ||
    e.from !== reg.from ||
    e.to !== reg.to ||
    !valid(e.mainEndpointError) ||
    !valid(e.otherEndpointError)
  )
    throw Error("invalid anchor scope")
  const ids = new Set<string>()
  const anchors = e.anchors.filter((a) => a.heldOut === true && a.verified === true)
  for (const a of anchors) {
    if (
      !a.id ||
      ids.has(a.id) ||
      !point(a.main) ||
      !point(a.other) ||
      !valid(a.mainError) ||
      !valid(a.otherError)
    )
      throw Error("invalid anchor")
    ids.add(a.id)
  }
  return reviewContext(...args).map((m, i) => {
    if (m.status !== "candidate") return m
    const check = (k: 0 | 1) => {
      const p = main.lines[i][k],
        q = other.lines[m.source][m.reversed ? 1 - k : k]
      let excess = 0,
        upper = 0
      for (const a of anchors) {
        const delta = Math.abs(distance(p, a.main) - distance(q, a.other)),
          budget = e.mainEndpointError + e.otherEndpointError + a.mainError + a.otherError
        if (!Number.isFinite(delta + budget)) throw Error("invalid error budget")
        excess = Math.max(excess, delta - budget)
        upper = Math.max(upper, delta + budget)
      }
      if (excess > 1e-7) return "conflict"
      if (
        anchors.length < 3 ||
        !spread(
          p,
          anchors.map((a) => a.main),
        ) ||
        !spread(
          q,
          anchors.map((a) => a.other),
        )
      )
        return "insufficient"
      return upper > limit ? "uncertain" : "compatible"
    }
    const start = check(0),
      end = check(1)
    return {
      ...m,
      anchors: { start, end, count: anchors.length },
      action: m.action === "inspect" && start === "compatible" && end === "compatible" ? "inspect" : "hold",
      manual: false,
      absoluteAccuracy: "not-assessed",
    } as const
  })
}
