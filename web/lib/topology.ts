import type { Point, Segment } from "./geometry.ts"

const eps = 1e-7 // 毫米，严格连接的数值误差。不能用用户的修复容差替代。
type Vertex = { p: Point; exits: number[]; bad: boolean }
type Result = { rings: number[][]; gaps: Segment[]; issues: string[]; loose: Point[]; repairs: Segment[] }
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])
function cross(a: Point, b: Point, p: Point) {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}
function side(a: Point, b: Point, p: Point) {
  const d = cross(a, b, p)
  return Math.abs(d) <= eps * distance(a, b) ? 0 : Math.sign(d)
}

// 只读分析。正负边号分别代表正向和反向；候选修复保留源端点引用。
export function topology(edges: Segment[], tolerance = 0.1): Result {
  const rings: number[][] = [],
    gaps: Segment[] = [],
    repairs: Segment[] = [],
    issues = new Set<string>()
  const nodes: Vertex[] = [],
    cells = new Map<string, Vertex[]>()
  function vertex(p: Point) {
    const x = Math.floor(p[0] / eps),
      y = Math.floor(p[1] / eps)
    let found: Vertex | undefined
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        for (const v of cells.get(`${x + i}:${y + j}`) ?? []) {
          if (distance(v.p, p) > eps) continue
          if (found && found !== v) {
            found.bad = v.bad = true
            issues.add("端点匹配有歧义")
          }
          found = v
        }
      }
    if (found) return found
    const v: Vertex = { p, exits: [], bad: false }
    nodes.push(v)
    const key = `${x}:${y}`
    if (!cells.has(key)) cells.set(key, [])
    cells.get(key)!.push(v)
    return v
  }
  const ends = new Map<number, Vertex>()
  const boxes = []
  for (const [i, [a, b]] of edges.entries()) {
    if (![a[0], a[1], b[0], b[1]].every(Number.isFinite)) {
      issues.add("线段坐标无效")
      continue
    }
    const u = vertex(a),
      v = vertex(b),
      id = i + 1
    if (u === v || distance(a, b) <= eps) {
      issues.add("存在零长度线段")
      u.bad = v.bad = true
      continue
    }
    u.exits.push(id)
    v.exits.push(-id)
    ends.set(id, v)
    ends.set(-id, u)
    boxes.push({
      u,
      v,
      left: Math.min(a[0], b[0]),
      right: Math.max(a[0], b[0]),
      bottom: Math.min(a[1], b[1]),
      top: Math.max(a[1], b[1]),
    })
  }
  // 排除自交、T 形分支和沿原边折返。普通共线分段不影响合法轮廓。
  boxes.sort((a, b) => a.left - b.left)
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i]
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j]
      if (b.left > a.right + eps) break
      if (b.bottom > a.top + eps || b.top < a.bottom - eps) continue
      const common = a.u === b.u || a.u === b.v ? a.u : a.v === b.u || a.v === b.v ? a.v : null
      if (common) {
        const x = a.u === common ? a.v : a.u,
          y = b.u === common ? b.v : b.u
        if (x === y) {
          common.bad = true
          issues.add("存在重复线段")
          continue
        }
        const [cx, cy] = common.p
        if (
          side(common.p, x.p, y.p) === 0 &&
          (x.p[0] - cx) * (y.p[0] - cx) + (x.p[1] - cy) * (y.p[1] - cy) > 0
        ) {
          common.bad = true
          issues.add("共线折返或重叠，轮廓退化")
        }
        continue
      }
      const p = a.u.p,
        q = a.v.p,
        r = b.u.p,
        s = b.v.p
      if (side(p, q, r) * side(p, q, s) <= 0 && side(r, s, p) * side(r, s, q) <= 0) {
        a.u.bad = b.u.bad = true
        issues.add("外框自交、重叠或存在未拆分的分支")
      }
    }
  }
  const visited = new Set<Vertex>()
  for (const start of nodes) {
    if (visited.has(start)) continue
    const stack = [start],
      component: Vertex[] = []
    visited.add(start)
    while (stack.length) {
      const v = stack.pop()!
      component.push(v)
      if (v.exits.length > 2) {
        v.bad = true
        issues.add("外框存在分支")
      }
      for (const id of v.exits) {
        const to = ends.get(id)!
        if (!visited.has(to)) {
          stack.push(to)
          visited.add(to)
        }
      }
    }
    if (component.some((v) => v.bad)) {
      for (const v of component) v.bad = true
      continue
    }
    if (component.length < 3 || component.some((v) => v.exits.length !== 2)) continue
    const ring: number[] = []
    let from = start,
      id = start.exits[0],
      area = 0,
      perimeter = 0
    do {
      ring.push(id)
      const next = ends.get(id)!
      area += cross(start.p, from.p, next.p)
      perimeter += distance(from.p, next.p)
      id = next.exits[0] === -id ? next.exits[1] : next.exits[0]
      from = next
    } while (from !== start)
    if (Math.abs(area) <= eps * perimeter) issues.add("外框共线或面积退化")
    else rings.push(ring)
  }
  const looseNodes = nodes.filter((v) => v.exits.length === 1),
    loose = looseNodes.map((v) => v.p)
  if (loose.length) issues.add(`外框未闭合，存在 ${loose.length} 个未连接端点`)
  const tol = Number.isFinite(tolerance) ? Math.max(0, tolerance) : 0
  const partner = new Map<Vertex, Vertex>(),
    seen = new Map<Vertex, Vertex>()
  // 最近端点用于定位；容差内存在多个候选时，即使有最近者也不推荐自动接合。
  const sorted = nodes.slice().sort((a, b) => a.p[0] - b.p[0])
  for (const [i, v] of sorted.entries()) {
    if (v.exits.length !== 1) continue
    let best: Vertex | undefined,
      dist = Infinity,
      candidate: Vertex | undefined,
      count = 0
    for (const step of [-1, 1])
      for (let j = i + step; j >= 0 && j < sorted.length; j += step) {
        const w = sorted[j]
        if (Math.abs(w.p[0] - v.p[0]) > Math.max(dist, tol)) break
        const d = distance(v.p, w.p)
        if (d <= tol) {
          count++
          candidate = w
        }
        if (w.exits.length !== 1 || w.exits[0] === -v.exits[0]) continue
        if (d < dist) {
          best = w
          dist = d
        }
      }
    if (best && seen.get(best) !== v) {
      gaps.push([v.p, best.p])
      seen.set(v, best)
    }
    if (count === 1 && candidate === best && best && !v.bad && !best.bad) partner.set(v, best)
    if (count > 1) issues.add("修复范围内有多个端点，需手动确认")
  }
  for (const v of looseNodes) {
    const w = partner.get(v)
    if (w && partner.get(w) === v) {
      repairs.push([v.p, w.p])
      partner.delete(w)
    }
  }
  gaps.sort(([a, b], [c, d]) => distance(a, b) - distance(c, d))
  return { rings, gaps, loose, repairs, issues: [...issues] }
}
