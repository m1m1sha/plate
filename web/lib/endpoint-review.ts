import type { Point, Segment } from "./geometry.ts"
export type Visibility = "visible" | "unknown" | "occluded"
type Scope = { group: number; line: string; revision: number }
export type EndpointView = Scope & {
  // 由 digestPhoto 提供；不同字节不等于独立视角。坐标须预先变换到同一毫米系。
  digest: string | null
  registered: boolean
  excluded?: boolean
  manual: boolean
  reversed: boolean
  points: Segment
  visibility: [Visibility, Visibility]
}
type Status = "unknown" | "occluded" | "unverified" | "conflict" | "single" | "consistent"
const finite = (p: Point) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
const distance = (p: Point, q: Point) => Math.hypot(p[0] - q[0], p[1] - q[1])
// 只返回审阅状态。即使两图一致，也不返回可替换的几何或计量合格结论。
export function reviewEndpoints(
  scope: Scope,
  proposal: Segment,
  primary: EndpointView,
  others: EndpointView[],
  limit: number,
) {
  if (
    !Number.isFinite(limit) ||
    limit <= 0 ||
    !Number.isSafeInteger(scope.group) ||
    !scope.line ||
    !Number.isSafeInteger(scope.revision) ||
    scope.revision < 0
  )
    throw Error("invalid review scope")
  const current = (r: EndpointView) =>
    r.group === scope.group &&
    r.line === scope.line &&
    r.revision === scope.revision &&
    !r.excluded &&
    r.registered === true &&
    typeof r.reversed === "boolean"
  const evaluate = (index: 0 | 1) => {
    const target = proposal[index],
      ids = new Set<string>(),
      points: Point[] = []
    let ignored = 0,
      duplicates = 0,
      maxMm = 0,
      conflict = false
    const finish = (status: Status) => ({
      status,
      distinct: ids.size,
      ignored,
      duplicates,
      maxMm: points.length ? maxMm : null,
    })
    if (!current(primary) || !finite(target)) return finish("unverified")
    const key = (v: EndpointView) => (v.reversed ? 1 - index : index)
    if (primary.visibility[key(primary)] === "occluded") return finish("occluded")
    if (primary.manual !== true || primary.visibility[key(primary)] !== "visible") return finish("unknown")
    for (const view of [primary, ...others]) {
      const k = key(view),
        p = view.points[k],
        hash = view.digest
      if (
        !current(view) ||
        view.manual !== true ||
        view.visibility[k] !== "visible" ||
        !finite(p) ||
        !hash ||
        !/^[0-9a-f]{64}$/i.test(hash)
      ) {
        if (view === primary) return finish("unverified")
        ignored++
        continue
      }
      const id = hash.toLowerCase()
      if (ids.has(id)) duplicates++
      ids.add(id)
      // 重复标注不能投第二票，但不能掩盖相互矛盾的坐标。
      maxMm = Math.max(maxMm, distance(p, target))
      for (const other of points) maxMm = Math.max(maxMm, distance(p, other))
      points.push(p)
      if (maxMm > limit) conflict = true
    }
    return finish(conflict ? "conflict" : ids.size < 2 ? "single" : "consistent")
  }
  const start = evaluate(0),
    end = evaluate(1)
  return {
    start,
    end,
    action: start.status === "consistent" && end.status === "consistent" ? "manual-review" : "hold",
    absoluteAccuracy: "not-assessed",
  } as const
}
