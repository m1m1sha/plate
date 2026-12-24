import type { Point, Segment, Picked, LineHit, Path, Change } from "./geometry"
type Parsed = { n: number; click: number; u: Point; a: Point; mid: boolean; end: number; edge: Segment }
// 以毫米为参数。只返回新端点，不原地修改原始路径。
export const PlateLineEdit = (function (root) {
  "use strict"
  const eps = 1e-6,
    maxMove = 10000
  const fail = (reason: string): Change => ({ ok: false, reason })
  const point = (p: unknown): p is Point =>
    Array.isArray(p) && p.length === 2 && p.every((x) => Number.isFinite(x) && Math.abs(x) <= 1e7)
  const sub = ([x, y]: Point, [a, b]: Point): Point => [x - a, y - b]
  const cross = ([x, y]: Point, [a, b]: Point) => x * b - y * a
  function read(s?: Picked | null): Parsed | null {
    if (!point(s?.point) || !Array.isArray(s.edge) || s.edge.length !== 2 || !s.edge.every(point)) return null
    const [a, b] = s.edge,
      d = sub(b, a),
      n = Math.hypot(...d)
    if (n < 0.001) return null
    const u: Point = [d[0] / n, d[1] / n],
      r = sub(s.point, a),
      click = r[0] * u[0] + r[1] * u[1]
    return {
      n,
      click,
      u,
      a,
      mid: Math.abs(click - n / 2) < eps,
      end: Number(click > n / 2),
      edge: [[...a], [...b]],
    }
  }
  const at = (s: Parsed, t: number): Point => [s.a[0] + t * s.u[0], s.a[1] + t * s.u[1]]
  function plan(mode: string, first: Picked, second?: Picked | null, mm = 0): Change {
    const a = read(first)
    if (!a) return fail("第一条线无效或过短")
    if (mode === "extend") {
      if (!Number.isFinite(mm) || mm < 0.001 || mm > maxMove) return fail("延长量应为 0.001 至 10000 mm")
      if (a.mid) return fail("请靠近要延长的一端点击")
      const p = at(a, a.end ? a.n + mm : -mm)
      if (!point(p)) return fail("超出坐标范围")
      a.edge[a.end] = p
      return { ok: true, edges: [a.edge] }
    }
    const b = read(second)
    if (!b) return fail("第二条线无效或过短")
    const den = cross(a.u, b.u)
    if (Math.abs(den) < 1e-8) return fail("平行或共线，无法确定唯一交点")
    const d = sub(b.a, a.a),
      t = cross(d, b.u) / den,
      v = cross(d, a.u) / den,
      p = at(a, t)
    if (!point(p)) return fail("交点过远")
    if (mode !== "meet" && (t < -eps || t > a.n + eps)) return fail("交点超出边界线段，请改用两线交接")
    if (mode === "trim") {
      if (v < 0.001 || v > b.n - 0.001) return fail("边界必须穿过被修剪线段内部")
      if (Math.abs(v - b.click) < eps) return fail("请点击交点一侧的多余段")
      b.end = Number(b.click > v)
    } else if (mode === "meet" || mode === "reach") {
      if (b.mid || (mode === "meet" && a.mid)) return fail("请靠近要移动的一端点击")
      if (mode === "reach" && (b.end ? v - b.n : -v) < eps) return fail("该端不能延伸至此，请换端或修剪")
      if (mode === "meet") {
        if ((a.end ? t : a.n - t) < 0.001 || (b.end ? v : b.n - v) < 0.001)
          return fail("端点会翻转或重合，请换端")
        const da = Math.abs(t - a.end * a.n)
        if (da > maxMove) return fail("交点过远")
        if (da < eps && Math.abs(v - b.end * b.n) < eps) return fail("两端已相接")
        a.edge[a.end] = [...p]
      }
    } else return fail("未知操作")
    if (Math.abs(v - b.end * b.n) > maxMove) return fail("变更超过 10000 mm，请检查方向")
    b.edge[b.end] = [...p]
    return { ok: true, edges: [a.edge, b.edge], intersection: p }
  }
  // 在共享端拆开折线，避免移动任何未选边。若改动后仍首尾连续，保持原路径。
  function apply(hits: LineHit[], edges: Segment[]) {
    const groups = new Map<Path, { path: LineHit["path"] & { auto: false }; changes: Map<number, Segment> }>()
    hits.forEach(({ path, i, edge }, j) => {
      if (edge.every((p, k) => Math.hypot(...sub(p, edges[j][k])) < eps)) return
      if (path.auto) {
        path.list[path.index] = edges[j]
        return
      }
      const key = path.list[path.index]
      if (!groups.has(key)) groups.set(key, { path, changes: new Map() })
      groups.get(key)!.changes.set(i, edges[j])
    })
    for (const [key, { path, changes }] of groups) {
      const { pts, n, list, closed } = path,
        parts: Point[][] = []
      const same = (p: Point, q: Point) => Math.hypot(...sub(p, q)) < eps
      for (let i = 0; i < n; i++) {
        const [a, b] = changes.get(i) || [pts[i], pts[(i + 1) % pts.length]],
          prev = parts.at(-1)
        if (prev && same(prev.at(-1)!, a)) prev.push(b)
        else parts.push([a, b])
      }
      if (closed && parts.length > 1 && same(parts.at(-1)!.at(-1)!, parts[0][0])) {
        const last = parts.pop()!
        parts[0] = last.concat(parts[0].slice(1))
      }
      list.splice(
        list.indexOf(key),
        1,
        ...parts.map((points) => {
          const loop = points.length > 3 && same(points[0], points.at(-1)!)
          if (loop) points.pop()
          return { points, closed: loop }
        }),
      )
    }
  }
  return Object.freeze({ plan, apply })
})(globalThis)
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateLineEdit })
