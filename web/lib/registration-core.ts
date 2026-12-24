// 统一毫米几何约束，供固定靶比较、局部融合与位姿图复用。
import type { Point, Segment } from "./geometry.ts"
export type Rigid = { cos: number; sin: number; tx: number; ty: number }
type Role = string | { Extra: number }
type Paper = {
  markers_used: number[]
  role_code?: string
  role?: Role
  rotation_ambiguous?: boolean
  translation_mm?: Point
  rotation_rad?: number
}
export interface View {
  sheets?: Point[][]
  res?: {
    ok?: boolean
    layout_error?: unknown
    multitarget_error?: unknown
    multitarget?: { sheets: Paper[]; paper_format?: string; excluded_markers?: number[] } | null
    paper?: { format?: string; ambiguous?: boolean }
    printScale?: { factor?: number; approximate?: boolean }
    selfcal?: { mismatch_suspected?: boolean } | null
    mismatch_assessment?: { block_mm_output?: boolean }
    markers?: { id: number }[]
  }
}
export const EPS = 1e-7
const roles = ["TL", "TR", "BL", "BR", "C"]
const names = ["TopLeft", "TopRight", "BottomLeft", "BottomRight", "Center"]
export const point = (a: unknown): a is Point =>
  Array.isArray(a) && a.length === 2 && a.every(Number.isFinite)
export const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])
export const cross = (a: Point, b: Point, c: Point) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
export const fail = (reason: string, detail: object = {}) => ({ ...detail, ok: false as const, reason })
function code(role?: Role) {
  if (typeof role !== "string") return Number.isInteger(role?.Extra) ? "X" + role!.Extra : undefined
  const i = names.indexOf(role)
  if (i >= 0) return roles[i]
  return role
}
export function readSheets(view: View) {
  const r = view?.res,
    m = r?.multitarget,
    quads = view?.sheets
  if (
    !r ||
    r.ok === false ||
    r.layout_error ||
    r.multitarget_error ||
    !Array.isArray(m?.sheets) ||
    !Array.isArray(quads) ||
    !quads.length ||
    quads.length !== m.sheets.length
  )
    return fail("缺少有效标定纸位姿或四角")
  const format = m.paper_format || r.paper?.format
  if (
    r.paper?.ambiguous ||
    !format ||
    !["A3", "A4"].includes(format) ||
    (r.paper?.format && r.paper.format !== format)
  )
    return fail("标定纸规格未知或存在冲突")
  if (r.selfcal?.mismatch_suspected || r.mismatch_assessment?.block_mm_output)
    return fail("标定模型失配，需先复核")
  const k = r.printScale?.factor ?? 1
  if (!Number.isFinite(k) || k <= 0) return fail("比例无效")
  if (r.printScale?.approximate) return fail("纸边比例为估算，请先实测中心距并重新标定")
  const [w, h] = (format === "A3" ? [297, 420] : [210, 297]).map((x) => x * k),
    map = new Map<string, { q: Point[]; ids: number[] }>()
  const detected = Array.isArray(r.markers) ? r.markers.map((v) => v?.id) : null
  for (let i = 0; i < quads.length; i++) {
    const s = m.sheets[i],
      q = quads[i],
      ids = s?.markers_used
    if (
      !Array.isArray(ids) ||
      ids.length < 2 ||
      s.rotation_ambiguous ||
      ids.some((id) => !Number.isInteger(id) || id < 0 || id > 49)
    )
      return fail("角标不足、编号无效或纸张方向有歧义")
    const slot = Math.floor(ids[0] / 4),
      role = roles[slot] || "X" + slot
    if (
      map.has(role) ||
      new Set(ids).size !== ids.length ||
      ids.some(
        (id) =>
          Math.floor(id / 4) !== slot ||
          m.excluded_markers?.includes(id) ||
          (detected && detected.filter((a) => a === id).length !== 1),
      ) ||
      (s.role_code ?? code(s.role)) !== role ||
      (s.role != null && code(s.role) !== role)
    )
      return fail("标定纸角色重复或与实际角标不符")
    if (
      !Array.isArray(q) ||
      q.length !== 4 ||
      !q.every(point) ||
      q.some((p, j) => {
        const next = q[(j + 1) % 4],
          opposite = q[(j + 2) % 4]
        return (
          cross(p, next, opposite) <= 0 ||
          Math.abs(distance(p, next) - (j % 2 ? h : w)) > 0.01 ||
          Math.abs(distance(p, opposite) - Math.hypot(w, h)) > 0.01
        )
      })
    )
      return fail("标定纸尺寸或四角顺序错误")
    // 避免把按另一顺序排列的毫米多边形误配到当前角色。
    if (
      s.translation_mm != null &&
      (!point(s.translation_mm) || distance([s.translation_mm[0] * k, s.translation_mm[1] * k], q[0]) > 0.01)
    )
      return fail("纸张原点和角色不对应")
    if (s.rotation_rad != null) {
      const t = s.rotation_rad
      if (
        !Number.isFinite(t) ||
        distance(q[1], [q[0][0] + w * Math.cos(t), q[0][1] + w * Math.sin(t)]) > 0.01
      )
        return fail("纸张朝向与解算结果不一致")
    }
    map.set(role, { q, ids })
  }
  return { ok: true as const, map, format }
}
// 二维正交 Procrustes 闭式解，仅 SO(2) 旋转和平移，绝不估算缩放或镜像。
export function fit(src: Point[], dst: Point[]) {
  const center = (ps: Point[]) => [0, 1].map((i) => ps.reduce((sum, p) => sum + p[i], 0) / ps.length)
  const u = center(src),
    v = center(dst)
  let dot = 0,
    det = 0
  src.forEach(([x, y], i) => {
    const a = dst[i][0] - v[0],
      b = dst[i][1] - v[1]
    dot += (x - u[0]) * a + (y - u[1]) * b
    det += (x - u[0]) * b - (y - u[1]) * a
  })
  const norm = Math.hypot(dot, det)
  if (!Number.isFinite(norm) || norm < EPS) return null
  const c = dot / norm,
    s = det / norm,
    tx = v[0] - c * u[0] + s * u[1],
    ty = v[1] - s * u[0] - c * u[1]
  const project = ([x, y]: Point): Point => [c * x - s * y + tx, s * x + c * y + ty]
  const ds = src.map((p, i) => distance(project(p), dst[i]))
  return {
    project,
    transform: { cos: c, sin: s, tx, ty, rotationRad: Math.atan2(s, c), scale: 1 },
    sheetMaxMm: Math.max(...ds),
    sheetRmsMm: Math.sqrt(ds.reduce((sum, d) => sum + d * d, 0) / ds.length),
  }
}
export const edge = (e: unknown): e is Segment =>
  Array.isArray(e) && e.length === 2 && e.every(point) && distance(e[0], e[1]) > EPS
export function contour(es?: Segment[]) {
  if (!Array.isArray(es) || es.length < 3 || es.length > 512 || !es.every(edge)) return null
  const p = es.map((e) => e[0]),
    n = p.length
  if (es.some((e, i) => distance(e[1], p[(i + 1) % n]) > 0.001)) return null
  const area = p.reduce((sum, a, i) => sum + cross(p[0], a, p[(i + 1) % n]), 0)
  if (!Number.isFinite(area) || Math.abs(area) < EPS) return null
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const [a, b] = es[i],
        [c, d] = es[j]
      if (
        distance(a, c) < EPS ||
        (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0)
      )
        return null
    }
  return p
}
