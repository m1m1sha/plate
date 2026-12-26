import type { Point, Segment } from "./geometry.ts"
import { distance } from "./registration-core.ts"
import { matchEndpoints } from "./endpoint-match.ts"
type Mark = { kind: string; at: number; offset: number; angle: number }
// 以目标线为局部坐标轴。刚体变换保持沿线距离及左右关系。
function marks(lines: Segment[], index: number, reverse: boolean, tol: number) {
  const ends = lines[index],
    a = ends[reverse ? 1 : 0],
    b = ends[reverse ? 0 : 1],
    L = distance(a, b),
    u = (b[0] - a[0]) / L,
    v = (b[1] - a[1]) / L
  const local = ([x, y]: Point): Point => [(x - a[0]) * u + (y - a[1]) * v, (y - a[1]) * u - (x - a[0]) * v]
  const result: Mark[] = []
  lines.forEach((segment, j) => {
    if (index === j) return
    const [x, y] = local(segment[0]),
      [X, Y] = local(segment[1]),
      dx = X - x,
      dy = Y - y,
      len = Math.hypot(dx, dy)
    if (len <= 2 * tol) return
    const angle = Math.atan2(dy, dx)
    if (Math.abs(dy) <= 0.035 * len) {
      const left = Math.max(0, Math.min(x, X)),
        right = Math.min(L, Math.max(x, X)),
        offset = (y + Y) / 2
      if (right - left >= 0.5 * L && Math.abs(offset) <= 20 && y * Y > 0)
        result.push({ kind: offset > 0 ? "parallel+" : "parallel-", at: (left + right) / 2, offset, angle })
      return
    }
    const t = -y / dy,
      at = x + t * dx
    if (at < -tol || at > L + tol || t * len < -tol || (1 - t) * len < -tol) return
    const end = at <= tol ? "start" : at >= L - tol ? "end" : "inside",
      tip = Math.min(t, 1 - t) * len <= tol
    const kind = end === "inside" ? (tip ? "T" : "X") : tip ? "L" : "T"
    const side = tip ? ((Math.abs(y) > Math.abs(Y) ? y : Y) > 0 ? "+" : "-") : ""
    result.push({ kind: `${end}:${kind}${side}`, at, angle, offset: 0 })
  })
  return result
}
function compare(a: Mark[], b: Mark[], tol: number) {
  if (!a.length || !b.length || a.length !== b.length) return "insufficient"
  const used = new Set<number>()
  let ambiguous = false
  for (const x of a) {
    const eligible = b.flatMap((y, i) =>
      x.kind === y.kind &&
      Math.abs(x.at - y.at) <= tol &&
      Math.abs(x.offset - y.offset) <= tol &&
      Math.abs(Math.sin(x.angle - y.angle)) <= 0.05234
        ? [i]
        : [],
    )
    if (!eligible.length) return "conflict"
    if (eligible.length !== 1 || used.has(eligible[0])) ambiguous = true
    used.add(eligible[0])
  }
  if (ambiguous) return "ambiguous"
  // 仅平行排列或同一位置的多个重复交点不提供足够的身份信息。
  const separated = (marks: Mark[]) => {
    const joints = marks.filter((x) => !x.kind.startsWith("parallel"))
    return joints.some((x) => joints.some((y) => Math.abs(x.at - y.at) > 2 * tol))
  }
  return separated(a) && separated(b) ? "compatible" : "insufficient"
}
export function reviewContext(...args: Parameters<typeof matchEndpoints>) {
  const [main, other, , tol] = args
  return matchEndpoints(...args).map((m, i) => {
    if (m.status !== "candidate") return m
    const a = marks(main.lines, i, false, tol),
      b = marks(other.lines, m.source, m.reversed, tol)
    const context = compare(a, b, tol)
    return {
      ...m,
      context,
      connections: [a.length, b.length],
      action: context === "compatible" ? "inspect" : "hold",
    } as const
  })
}
