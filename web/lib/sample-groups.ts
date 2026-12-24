import type { Point, Drawing } from "./geometry.ts"
import { distance, point as valid } from "./registration-core.ts"
type Fingerprint = ReturnType<typeof fingerprint>
type Candidate = {
  index: number
  group: number
  primary?: boolean
  excluded?: boolean
  fp?: Fingerprint
  res?: unknown
  assessment?: { estimate: number | null } | null
}
type Operation = "create" | "merge" | "split" | "primary" | "exclude"
// 结构相似仅供人工复核；不能因标靶编号相同而自动合并。
function fingerprint({ auto, segments }: Required<Drawing>) {
  const outer = auto.outer
  const loops = segments.outer.filter((s) => s.closed && s.points.length >= 3)
  if ((outer.length && loops.length) || loops.length > 1) return null
  const points = loops.length ? loops[0].points : outer.map((e) => e[0])
  const n = points.length
  if (n < 3 || n > 64 || !points.every(valid)) return null
  if (
    !loops.length &&
    outer.some((edge, i) => !valid(edge[1]) || distance(edge[1], points[(i + 1) % n]) > 0.1)
  )
    return null
  const lines = auto.inner.slice()
  for (const s of segments.inner) {
    for (let i = 1; i < s.points.length; i++) lines.push([s.points[i - 1], s.points[i]])
    if (s.closed && s.points.length > 2) lines.push([s.points.at(-1)!, s.points[0]])
  }
  if (lines.length > 128 || lines.some((e) => !valid(e[0]) || !valid(e[1]))) return null
  const sides = points.map((p, i) => distance(p, points[(i + 1) % n]))
  const perimeter = sides.reduce((a, b) => a + b, 0)
  const area =
    Math.abs(
      points.reduce((s, [x, y], i) => {
        const [u, v] = points[(i + 1) % n]
        return s + x * v - y * u
      }, 0),
    ) / 2
  if (Math.min(...sides) < 0.1 || !Number.isFinite(perimeter) || !(area > 0)) return null
  // 不给空白矩形批量生成容易误导的匹配建议。
  if (n <= 4 && lines.length < 2) return null
  const spans = points.map((p, i) => distance(p, points[(i + 2) % n]))
  const strokes = lines
    .map(([a, b]) => {
      const mid: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
      const radii = points.map((p) => distance(p, mid))
      return [distance(a, b), Math.min(...radii), Math.max(...radii)]
    })
    .sort((a, b) => b[0] - a[0] || b[1] - a[1])
  return { perimeter, area, sides, spans, strokes }
}
// 启发式候选门限，不是测量公差，也不输出概率。
function similar(a?: Fingerprint, b?: Fingerprint) {
  if (!a || !b || a.sides.length !== b.sides.length) return false
  const close = (x: number, y: number, t: number) => Math.abs(x - y) <= Math.max(1, Math.max(x, y) * t)
  if (!close(a.perimeter, b.perimeter, 0.014) || !close(a.area, b.area, 0.028)) return false
  const n = a.sides.length,
    common = Math.min(a.strokes.length, b.strokes.length, 8)
  if (Math.abs(a.strokes.length - b.strokes.length) > Math.floor(common / 5)) return false
  for (let i = 0; i < common; i++) {
    if (a.strokes[i].some((v, j) => !close(v, b.strokes[i][j], 0.05))) return false
  }
  for (const dir of [1, -1])
    for (let start = 0; start < n; start++) {
      if (
        a.sides.every((v, i) => {
          const j = (start + n + dir * i) % n
          return (
            close(v, b.sides[j], 0.035) && close(a.spans[i], b.spans[(j + n + (dir < 0 ? -1 : 0)) % n], 0.035)
          )
        })
      )
        return true
    }
  return false
}
function candidates(row: Candidate, rows: Candidate[]) {
  if (!row.fp || row.excluded) return []
  const result = []
  for (const other of rows) {
    if (!other.excluded && row.group !== other.group && similar(row.fp, other.fp)) result.push(other.index)
    if (result.length >= 3) break
  }
  return result
}
function create(initial = 0) {
  let serial = initial
  function assign<T extends { index: number }>(row: T, group = ++serial) {
    return Object.assign(row, { group, primary: false, excluded: false })
  }
  function normalize(rows: Candidate[]) {
    const leaders = new Map<number, Candidate>()
    for (const row of rows) {
      if (row.excluded || !row.res) continue
      if (!leaders.has(row.group) || row.primary) leaders.set(row.group, row)
    }
    for (const row of rows) row.primary = leaders.get(row.group) === row
  }
  function change(rows: Candidate[], selected: ReadonlySet<number>, operation: Operation) {
    const chosen = rows.filter((r) => selected.has(r.index))
    if (!chosen.length) return
    const first = chosen[0]
    switch (operation) {
      case "create": {
        const group = ++serial
        for (const r of chosen) {
          r.group = group
          r.primary = false
        }
        break
      }
      case "merge": {
        const ids = new Set(chosen.map((r) => r.group))
        for (const r of rows)
          if (ids.has(r.group) && r.group !== first.group) {
            r.group = first.group
            r.primary = false
          }
        break
      }
      case "split":
        for (const r of chosen) r.group = ++serial
        break
      case "primary":
        if (first.excluded || !first.res) return
        for (const r of rows) if (r.group === first.group) r.primary = r === first
        break
      case "exclude":
        first.excluded = !first.excluded
        break
      default:
        throw Error("未知分组操作")
    }
    normalize(rows)
  }
  return { assign, normalize, change }
}
function byEstimate(a: Candidate, b: Candidate) {
  const x = a.assessment?.estimate,
    y = b.assessment?.estimate
  if (Number.isFinite(x) !== Number.isFinite(y)) return Number.isFinite(x) ? -1 : 1
  return (Number.isFinite(x) ? y! - x! : 0) || a.index - b.index
}
export const PlateSampleGroups = { create, fingerprint, similar, candidates, byEstimate }
;(function (root) {
  root.PlateSampleGroups = PlateSampleGroups
})(globalThis)
