import type { Point, Segment as Edge, Path } from "./geometry.ts"

type Kind = "outer" | "inner"
export type Shape = {
  auto: Record<Kind, Edge[]>
  segments: Record<Kind, Path[]>
}
type Line = { edge: Edge; kind: Kind; manual: boolean }
type Mode = "length" | "parallel" | "perpendicular" | "equal"
const minimum = 0.001
const same = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-7
const valid = (p: Point) =>
  Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n) && Math.abs(n) <= 1e7)
const count = (path: Path) => (path.points.length < 2 ? 0 : path.points.length - Number(!path.closed))

// 画布和表格共用同一顺序；组装手绘边时仅新建边对，不复制顶点。
export function listLines(shape: Shape): Line[] {
  const out: Line[] = []
  for (const kind of ["outer", "inner"] as const) {
    for (const edge of shape.auto[kind]) out.push({ edge, kind, manual: false })
    for (const path of shape.segments[kind]) {
      const p = path.points
      for (let i = 0; i < count(path); i++)
        out.push({ edge: [p[i], p[(i + 1) % p.length]], kind, manual: true })
    }
  }
  return out
}

function vector(edge: Edge) {
  const [a, b] = edge
  if (!valid(a) || !valid(b)) throw Error("端点坐标无效或超出范围")
  const x = b[0] - a[0],
    y = b[1] - a[1],
    length = Math.hypot(x, y)
  if (length < minimum - 1e-9) throw Error("线段过短或端点重合，请检查连接关系")
  return { x: x / length, y: y / length, length }
}

// 只在移动造成断点的地方拆开路径，保持线段次序及未选边的原始坐标。
function detach(path: Path, index: number, edge: Edge): Path[] {
  const parts: Path[] = []
  for (let i = 0; i < count(path); i++) {
    const [a, b] = i === index ? edge : [path.points[i], path.points[(i + 1) % path.points.length]]
    const last = parts.at(-1)
    if (last && same(last.points.at(-1)!, a)) last.points.push(b)
    else parts.push({ ...path, points: [a, b], closed: false })
  }
  return parts
}

export function changeLength(
  shape: Shape,
  index: number,
  target: number,
  anchor: "start" | "end" | "center",
  linked: boolean,
  mode: Mode,
  ref: number,
): Shape {
  const lines = listLines(shape)
  if (!Number.isInteger(index) || !lines[index]) throw Error("请先选择有效线段")
  if (!["start", "end", "center"].includes(anchor)) throw Error("请选择固定端或中心")
  if (!["length", "parallel", "perpendicular", "equal"].includes(mode)) throw Error("请选择有效的编辑方式")
  const { edge, kind, manual } = lines[index],
    [a, b] = edge
  const original = vector(edge)
  let { x, y, length } = original
  if (mode === "length") {
    if (!Number.isFinite(target) || target < minimum || target > 1e7)
      throw Error("目标长度无效，请输入至少 0.001 mm 的有限长度")
    length = target
  } else {
    if (!Number.isInteger(ref) || !lines[ref]) throw Error("请选择有效参照线段")
    if (ref === index) throw Error("不能选择自身作为参照线段")
    const r = vector(lines[ref].edge)
    if (mode === "equal") length = r.length
    else {
      x = mode === "parallel" ? r.x : -r.y
      y = mode === "parallel" ? r.y : r.x
      // 两种朝向中优先取转动较小的一种。
      if (x * original.x + y * original.y < 0) {
        x = -x
        y = -y
      }
    }
  }
  const dx = x * length,
    dy = y * length
  const mid: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
  const start: Point =
    anchor === "start"
      ? [...a]
      : anchor === "end"
        ? [b[0] - dx, b[1] - dy]
        : [mid[0] - dx / 2, mid[1] - dy / 2]
  const end: Point =
    anchor === "end"
      ? [...b]
      : anchor === "start"
        ? [a[0] + dx, a[1] + dy]
        : [mid[0] + dx / 2, mid[1] + dy / 2]
  const replacement: Edge = [start, end]
  vector(replacement)
  // 传入对象也可能是整个工作台，不能复制画布、文件或 WebGL 上下文。
  const out: Shape = structuredClone({ auto: shape.auto, segments: shape.segments })
  if (same(a, start) && same(b, end) && Math.abs(length - original.length) < 1e-12) return out
  const offset =
    index -
    (kind === "inner" ? shape.auto.outer.length + shape.segments.outer.reduce((n, p) => n + count(p), 0) : 0)
  const paths = out.segments[kind]
  if (linked) {
    // 映射基于原坐标同时计算；避免原始输入跨图层复用同一顶点时误改内线。
    const move = (p: Point): Point => (same(p, a) ? start : same(p, b) ? end : p)
    out.auto[kind] = out.auto[kind].map(([u, v]) => [move(u), move(v)])
    out.segments[kind] = paths.map((p) => ({ ...p, points: p.points.map(move) }))
    const after = listLines(out)
    for (let i = 0; i < after.length; i++) {
      const row = after[i]
      if (row.kind !== kind || !row.edge.some((p, j) => !same(p, lines[i].edge[j]))) continue
      if (mode !== "length" && ref === i) throw Error("联动会移动参照线，请固定公共端点或关闭联动")
      vector(row.edge)
    }
  } else if (!manual) {
    out.auto[kind][offset] = replacement
  } else {
    let i = offset - shape.auto[kind].length
    for (let j = 0; j < paths.length; j++) {
      const path = paths[j]
      if (i < count(path)) {
        paths.splice(j, 1, ...detach(path, i, replacement))
        break
      }
      i -= count(path)
    }
  }
  return out
}
