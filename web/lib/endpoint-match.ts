import type { Point, Segment } from "./geometry.ts"
import { distance, edge, point, type Rigid } from "./registration-core.ts"
type Frame = { group: number; revision: number; digest: string; lines: Segment[] }
type Registration = {
  group: number
  revision: number
  from: string
  to: string
  pose: Rigid & { scale?: number }
  pivot: Point
  translationMm: number
  rotationRad: number
}
type Decision =
  | { status: "missing" | "ambiguous" | "uncertain" }
  | {
      status: "candidate"
      manual: false
      source: number
      reversed: boolean
      points: Segment
      worstMm: number
    }
// registration 的误差上界由调用者提供，不可把控制点 RMS 当作上界。pivot 在主图毫米系。
export function matchEndpoints(main: Frame, other: Frame, reg: Registration, limit: number): Decision[] {
  const id = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/i.test(s)
  if (
    !id(main.digest) ||
    !id(other.digest) ||
    main.digest.toLowerCase() === other.digest.toLowerCase() ||
    !Number.isSafeInteger(main.group) ||
    !Number.isSafeInteger(main.revision) ||
    main.revision < 0 ||
    [main, other].some((r) => r.group !== reg.group || r.revision !== reg.revision) ||
    reg.from !== other.digest ||
    reg.to !== main.digest
  )
    throw Error("stale or mismatched registration")
  const { cos: c, sin: s, tx, ty, scale } = reg.pose
  if (
    ![c, s, tx, ty, reg.translationMm, reg.rotationRad, limit].every(Number.isFinite) ||
    Math.abs(Math.hypot(c, s) - 1) > 1e-10 ||
    (scale !== undefined && scale !== 1) ||
    !point(reg.pivot) ||
    reg.translationMm < 0 ||
    reg.rotationRad < 0 ||
    reg.rotationRad > Math.PI ||
    limit <= 0
  )
    throw Error("invalid rigid registration")
  if (!main.lines.every(edge) || !other.lines.every(edge)) throw Error("invalid segment")
  const project = ([x, y]: Point): Point => [c * x - s * y + tx, s * x + c * y + ty]
  const chord = 2 * Math.sin(reg.rotationRad / 2)
  const bound = (p: Point) => reg.translationMm + distance(p, reg.pivot) * chord
  const mapped = other.lines.map(([a, b]): Segment => [project(a), project(b)])
  if (!mapped.every(edge)) throw Error("invalid projection")
  const count = new Uint32Array(main.lines.length),
    owners = new Uint32Array(mapped.length)
  const decisions: Decision[] = main.lines.map(() => ({ status: "missing" }))
  for (const [j, points] of mapped.entries()) {
    const errors = points.map(bound)
    if (!errors.every(Number.isFinite)) throw Error("invalid bound")
    for (const [i, target] of main.lines.entries())
      for (const reversed of [false, true]) {
        const a = distance(points[0], target[reversed ? 1 : 0]),
          b = distance(points[1], target[reversed ? 0 : 1])
        if (a > limit + errors[0] || b > limit + errors[1]) continue
        owners[j]++
        count[i]++
        const worstMm = Math.max(a + errors[0], b + errors[1])
        decisions[i] =
          worstMm <= limit
            ? { status: "candidate", manual: false, source: j, reversed, points, worstMm }
            : { status: "uncertain" }
      }
  }
  return decisions.map((d, i) =>
    count[i] > 1 || (d.status === "candidate" && owners[d.source] > 1) ? { status: "ambiguous" } : d,
  )
}
